import { prisma } from '@/lib/db';
import { isUndecidedReason, type CantVerifyReason } from '@/lib/discover-reasons';
import { listChecking, listOnDiscover, recheckListing } from '@/lib/discover';
import { decisionEngine, discoverGate, selfTest } from '@/lib/decisions';
import { pendingShowcaseWords, recheckShowcaseWords } from '@/lib/showcase-words';
import { pendingCollections, recheckCollections, type RecheckCursor } from './collections';
import { listingFingerprint } from './content';
import { BACKOFF_BASE_MS, GATE_TIMEOUT_MS, LEASE_MS, withDeadline, type DecisionEngine } from './engine';
import { failSubject } from './receipt';
import { BAD_ANSWER_LIMIT, type DecisionStore } from './store';
import { prismaDecisionStore } from './store-prisma';
import type { SubjectGate } from './subject-gate';
import { JOB_SLOTS, isDecisionSlot } from './types';
import { PAID_RETRIES } from '@/lib/decisions/types';

// Match runDue's default page. The keyset cursors advance even over a refused item or a full queue, so e.g. a
// pageful of images waiting for a Picture route cannot indefinitely hide a newer text-only version.
const PAGE = 25;
const automatic = { automatic: true };
const missingCoverage = new Set(['missing_image', 'invalid_image', 'no_image_support', 'partial_coverage', 'coverage_incomplete']);

/** The listing-side reads for ONE pass (picture preflights) share this much time. Each read keeps its own, shorter, deadline. */
export const PRODUCER_BUDGET_MS = 2 * GATE_TIMEOUT_MS;

export interface PassOptions {
  store?: DecisionStore;
  /** Time for the picture preflights of one pass. */
  producerBudgetMs?: number;
  now?: () => number;
  /** The daily test of the models in use (health.ts). Absent: none. */
  selfTest?: () => Promise<void>;
}

async function attempt(stage: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch {
    // Never include the exception. Even the message could contain provider output or a storage address.
    console.warn('[Decisions] runner_failed', { stage });
  }
}

/**
 * Failed checks have two distinct meanings. A settled answer whose acknowledgment was lost is retried by
 * enqueue, even if that answer already made the version public. Only a terminal failure without a verdict
 * can mark cant_verify. Check the job and Live revision again, holding both locks until that write commits.
 */
export async function consumeFailures(after?: string, engine: DecisionEngine = decisionEngine, gate: SubjectGate = discoverGate) {
  const jobs = await prisma.decisionJob.findMany({
    where: { status: 'failed', mode: 'live', ...(after ? { id: { gt: after } } : {}) },
    orderBy: { id: 'asc' }, take: PAGE,
    select: { id: true, subjectRef: true, fingerprint: true, slot: true, verdict: true, claim: true },
  });
  for (const job of jobs) {
    await attempt('failed_job', async () => {
      if (job.verdict) {
        const current = await gate.recheck(job.subjectRef, 'live');
        if (isDecisionSlot(job.slot) && current.eligible && !current.held && current.fingerprint === job.fingerprint) {
          await engine.enqueue(job.slot, job.subjectRef, job.fingerprint, 'live', automatic);
        }
        return;
      }
      const changed = await prisma.$transaction(async (tx) => {
        const [locked] = await tx.$queryRaw<{ revision: string; active: string }[]>`
          SELECT j.revision_id AS revision, s.live_revision_id AS active
          FROM decision_jobs j JOIN decision_slots s ON s.slot = j.slot
          WHERE j.id = ${job.id} AND j.claim = ${job.claim} AND j.mode = 'live' AND j.status = 'failed'
            AND s.live_revision_id IS NOT NULL AND j.revision_id IS NOT NULL
            AND (j.verdict IS NULL OR j.verdict = 'null'::jsonb)
          FOR SHARE OF j, s`;
        if (!locked) return;
        const log = await tx.decisionLog.findFirst({
          where: { jobId: job.id, revisionId: locked.revision },
          orderBy: { createdAt: 'desc' }, select: { errorCode: true, reasonCode: true },
        });
        const unsupported = missingCoverage.has(log?.errorCode ?? '') || missingCoverage.has(log?.reasonCode ?? '');
        if (locked.revision === locked.active) {
          await failSubject(tx, job.subjectRef, job.fingerprint, unsupported ? 'coverage_missing' : 'check_unavailable');
        } else if (unsupported && job.subjectRef.startsWith('l:')) {
          // A route that cannot see the evidence must not be paid repeatedly for it. Re-ask only when
          // a replacement is Live for this very slot and the same immutable question still waits.
          const row = await tx.discoverListing.findUnique({
            where: { id: job.subjectRef.slice(2) },
            select: { id: true, state: true, reasonCode: true, epoch: true, versionNumber: true, shownTitle: true },
          });
          if (row?.state === 'cant_verify' && isUndecidedReason(row.reasonCode)
              && listingFingerprint(row.id, row.epoch, row.versionNumber, row.shownTitle) === job.fingerprint) return row;
        }
      });
      if (changed) await recheckListing(changed.id, undefined, { epoch: changed.epoch, reason: changed.reasonCode as CantVerifyReason });
    });
  }
  return jobs.length === PAGE ? jobs[PAGE - 1].id : undefined;
}

/** Each process walks the queues independently. The engine's per-slot lock, unique dedupe key and conditional
 * claim, not process-local memory, give one route invocation across overlapping workers. */
export function createDecisionPass(engine: DecisionEngine = decisionEngine, gate: SubjectGate = discoverGate, options: PassOptions = {}) {
  const store = options.store ?? prismaDecisionStore;
  const clock = options.now ?? Date.now;
  const budgetMs = options.producerBudgetMs ?? PRODUCER_BUDGET_MS;

  /**
   * A paid answer that was rejected is asked for again only as often as the number of retries (typed, or the standard one). A subject that used that
   * up stays as it is (it is not asked for again by the retry loops below). A number or a log that cannot be read counts as used up.
   */
  async function paidOut(ref: string): Promise<boolean> {
    try {
      for (const slot of JOB_SLOTS) {
        const { paidRejectRetries } = await store.getSpend(slot);
        const retries = paidRejectRetries ?? PAID_RETRIES;
        if ((await store.countPaidRejects(slot, ref)) > retries) return true;
        const { liveRevisionId } = await store.getSlot(slot);
        if (liveRevisionId && (await store.countBadAnswers(slot, ref, liveRevisionId)) >= Math.max(BAD_ANSWER_LIMIT, retries + 1)) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  let checking: { queuedAt: Date; listingId: string } | undefined;
  let listed: { listedAt: Date; listingId: string } | undefined;
  let collections: string | undefined;
  let publicCollections: string | undefined;
  let showcaseWords: string | undefined;
  let recheckedWords: string | undefined;
  let rechecked: RecheckCursor | undefined;
  let failures: string | undefined;
  let retry: string | undefined;

  let testing = false;
  return async function run(): Promise<void> {
    // Beside the pass, never in its way: a test takes minutes, and voice has a model even when no page check does
    if (options.selfTest && !testing) {
      testing = true;
      void attempt('self_test', options.selfTest).finally(() => { testing = false; });
    }
    const slots = await prisma.decisionSlot.findMany({ where: { slot: { in: [...JOB_SLOTS] } } });
    const live = slots.some((s) => s.liveRevisionId);
    // A model being tried sees published items only after a super admin said so for it
    const watched = (s: (typeof slots)[number]) => !!s.candidateRevisionId && s.watchRevisionId === s.candidateRevisionId;
    const shadow = slots.some(watched);
    if (!live && !shadow) return; // Nothing to ask. Leave the queue in Checking, without reading content.

    const started = clock();
    async function queue(ref: string, watchingOnly: boolean, known?: string) {
      await attempt('enqueue', async () => {
        // listChecking already gives us a text job's complete identity. The remaining reads get an ID and
        // fingerprint only. No object storage call is made here unless there is a Picture route to serve.
        const purpose = watchingOnly || !live ? 'shadow' : 'live';
        const current = known ? { eligible: true, held: false, fingerprint: known } : await gate.recheck(ref, purpose);
        if (!current.eligible || current.held) return;
        for (const slot of JOB_SLOTS) {
          const route = slots.find((s) => s.slot === slot);
          if (!route || (!watched(route) && (watchingOnly || !route.liveRevisionId))) continue;
          if (slot === 'picture-check') {
            // One time budget for all the preflights of this pass: past it, a picture preflight waits for the next pass and the text jobs go on
            const left = budgetMs - (clock() - started);
            if (left <= 0) continue;
            const loaded = await withDeadline(() => gate.load(ref, purpose), Math.min(GATE_TIMEOUT_MS, left));
            if (!loaded.ok || loaded.subject.held || loaded.subject.fingerprint !== current.fingerprint || !loaded.subject.contains.includes('image')) continue;
          }
          if (!watchingOnly && route.liveRevisionId) await engine.enqueue(slot, ref, current.fingerprint, 'live', automatic);
          if (watched(route)) await engine.enqueue(slot, ref, current.fingerprint, 'shadow', automatic);
        }
      });
    }

    if (live) {
      // Retry prior outages under a fresh epoch, with the listing core's own growing wait. Never retry an
      // oversized version here. Drain *new* terminal failures afterwards so the same tick cannot reset them.
      await attempt('retry_listings', async () => {
        const rows = await prisma.discoverListing.findMany({
          where: { state: 'cant_verify', reasonCode: 'check_unavailable', ...(retry ? { id: { gt: retry } } : {}) },
          select: { id: true, epoch: true }, orderBy: { id: 'asc' }, take: PAGE,
        });
        retry = rows.length === PAGE ? rows[PAGE - 1].id : undefined;
        for (const row of rows) {
          if (await paidOut('l:' + row.id)) continue;
          await attempt('retry_listing', () => recheckListing(row.id, undefined, { epoch: row.epoch, reason: 'check_unavailable' }));
        }
      });
      await attempt('retry_collections', async () => {
        rechecked = await recheckCollections(PAGE, (id) => paidOut('c:' + id).then((out) => !out), rechecked);
      });
      await attempt('retry_showcase_words', async () => {
        recheckedWords = await recheckShowcaseWords(PAGE, (ref) => paidOut(ref).then((out) => !out), recheckedWords);
      });
      await attempt('failure_scan', async () => { failures = await consumeFailures(failures, engine, gate); });
    }
    await attempt('checking', async () => {
      const rows = await listChecking(PAGE, new Date(), checking);
      const last = rows[PAGE - 1];
      checking = last?.queuedAt ? { queuedAt: last.queuedAt, listingId: last.listingId } : undefined;
      for (const row of rows) await queue('l:' + row.listingId, false, listingFingerprint(row.listingId, row.epoch, row.version, row.shownTitle));
    });
    await attempt('collections', async () => {
      const ids = await pendingCollections(PAGE, collections);
      collections = ids[PAGE - 1];
      for (const id of ids) await queue('c:' + id, false);
    });
    await attempt('showcase_words', async () => {
      const refs = await pendingShowcaseWords(PAGE, showcaseWords);
      showcaseWords = refs[PAGE - 1];
      for (const ref of refs) await queue(ref, false);
    });
    if (shadow) {
      await attempt('watch_listings', async () => {
        const page = await listOnDiscover({ shelf: 'new', after: listed, limit: PAGE });
        listed = page.next ?? undefined;
        for (const row of page.items) await queue('l:' + row.listingId, true);
      });
      await attempt('watch_collections', async () => {
        const ids = await pendingCollections(PAGE, publicCollections, 'public');
        publicCollections = ids[PAGE - 1];
        for (const id of ids) await queue('c:' + id, true);
      });
    }
    // Jobs keep their own leases and backoff. Service the two queues independently of a failed producer.
    for (const slot of JOB_SLOTS) await attempt(slot, () => engine.runDue(slot, PAGE));
  };
}

const KEY = Symbol.for('universe.decisions.runner');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** A single timer per process, including when Next loads a second copy of the module. Never overlap passes. */
export function startDecisionRunner(run: () => Promise<unknown> = createDecisionPass(decisionEngine, discoverGate, { selfTest }), timing: { intervalMs?: number; deadlineMs?: number } = {}): void {
  if (timers[KEY]) return;
  let busy = false;
  const deadlineMs = timing.deadlineMs ?? LEASE_MS;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    // A call that never answers (a database that hangs) must not hold the flag for good: past the deadline the pass is given up on, logged by
    // code, and the next tick starts again. Jobs are fenced by their own claims, so a late-finishing old pass cannot double-run one.
    void attempt('pass', () => withDeadline(run, deadlineMs)).finally(() => { busy = false; });
  }, timing.intervalMs ?? BACKOFF_BASE_MS);
  timer.unref?.();
  timers[KEY] = timer;
}

/** Test teardown. */
export function stopDecisionRunner(): void {
  const timer = timers[KEY];
  if (timer) clearInterval(timer);
  delete timers[KEY];
}
