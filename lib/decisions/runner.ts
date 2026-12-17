import { prisma } from '@/lib/db';
import { listChecking, listOnDiscover, recheckListing } from '@/lib/discover';
import { decisionEngine, discoverGate } from '@/lib/decisions';
import { pendingCollections, recheckCollections } from './collections';
import { listingFingerprint } from './content';
import { BACKOFF_BASE_MS, GATE_TIMEOUT_MS, withDeadline, type DecisionEngine } from './engine';
import { failSubject } from './receipt';
import type { SubjectGate } from './subject-gate';
import { DECISION_SLOTS, isDecisionSlot } from './types';

// Match runDue's default page. The keyset cursors advance even over a refused item or a full queue, so e.g. a
// pageful of images waiting for a Picture route cannot indefinitely hide a newer text-only version.
const PAGE = 25;
const automatic = { automatic: true };
const missingCoverage = new Set(['missing_image', 'invalid_image', 'no_image_support', 'partial_coverage', 'coverage_incomplete']);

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
          if (row?.state === 'cant_verify' && row.reasonCode === 'coverage_missing'
              && listingFingerprint(row.id, row.epoch, row.versionNumber, row.shownTitle) === job.fingerprint) return row;
        }
      });
      if (changed) await recheckListing(changed.id, undefined, { epoch: changed.epoch, reason: 'coverage_missing' });
    });
  }
  return jobs.length === PAGE ? jobs[PAGE - 1].id : undefined;
}

/** Each process walks the queues independently. The engine's per-slot lock, unique dedupe key and conditional
 * claim, not process-local memory, give one route invocation across overlapping workers. */
export function createDecisionPass(engine: DecisionEngine = decisionEngine, gate: SubjectGate = discoverGate) {
  let checking: { queuedAt: Date; listingId: string } | undefined;
  let listed: { listedAt: Date; listingId: string } | undefined;
  let collections: string | undefined;
  let publicCollections: string | undefined;
  let failures: string | undefined;
  let retry: string | undefined;

  return async function run(): Promise<void> {
    const slots = await prisma.decisionSlot.findMany({ where: { slot: { in: [...DECISION_SLOTS] } } });
    const live = slots.some((s) => s.liveRevisionId);
    const shadow = slots.some((s) => s.candidateRevisionId);
    if (!live && !shadow) return; // Nothing to ask. Leave the queue in Checking, without reading content.

    async function queue(ref: string, watchingOnly: boolean, known?: string) {
      await attempt('enqueue', async () => {
        // listChecking already gives us a text job's complete identity. The remaining reads get an ID and
        // fingerprint only. No object storage call is made here unless there is a Picture route to serve.
        const purpose = watchingOnly || !live ? 'shadow' : 'live';
        const current = known ? { eligible: true, held: false, fingerprint: known } : await gate.recheck(ref, purpose);
        if (!current.eligible || current.held) return;
        for (const slot of DECISION_SLOTS) {
          const route = slots.find((s) => s.slot === slot);
          if (!route || (!route.candidateRevisionId && (watchingOnly || !route.liveRevisionId))) continue;
          if (slot === 'picture-check') {
            const loaded = await withDeadline(() => gate.load(ref, purpose), GATE_TIMEOUT_MS);
            if (!loaded.ok || loaded.subject.held || loaded.subject.fingerprint !== current.fingerprint || !loaded.subject.contains.includes('image')) continue;
          }
          if (!watchingOnly && route.liveRevisionId) await engine.enqueue(slot, ref, current.fingerprint, 'live', automatic);
          if (route.candidateRevisionId) await engine.enqueue(slot, ref, current.fingerprint, 'shadow', automatic);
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
        for (const row of rows) await attempt('retry_listing', () => recheckListing(row.id, undefined, { epoch: row.epoch, reason: 'check_unavailable' }));
      });
      await attempt('retry_collections', () => recheckCollections(PAGE));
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
    for (const slot of DECISION_SLOTS) await attempt(slot, () => engine.runDue(slot, PAGE));
  };
}

const KEY = Symbol.for('universe.decisions.runner');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** A single timer per process, including when Next loads a second copy of the module. Never overlap passes. */
export function startDecisionRunner(run: () => Promise<unknown> = createDecisionPass()): void {
  if (timers[KEY]) return;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void attempt('pass', run).finally(() => { busy = false; });
  }, BACKOFF_BASE_MS);
  timer.unref?.();
  timers[KEY] = timer;
}

/** Test teardown. */
export function stopDecisionRunner(): void {
  const timer = timers[KEY];
  if (timer) clearInterval(timer);
  delete timers[KEY];
}
