import { createHash } from 'node:crypto';
import { AdapterError, CHECK_TIMEOUT_MS, buildAdapter, failureResult, runAdapter } from '@/lib/decisions/adapters';
import { decideVerdict, heldVerdict, StaleHandover } from '@/lib/decisions/outcome';
import type { CommittedVerdict, SubjectGate } from '@/lib/decisions/subject-gate';
import { isPaidReject, type DecisionStore } from '@/lib/decisions/store';
import { isBound, isFixture } from '@/lib/decisions/spending';
import type { AskStronger } from '@/lib/decisions/stronger';
import type { CheckCalibration, DecisionInput, DecisionSlotId, DecisionSubject, JobMode, JobRecord, Modality, NormalizedResult, ProviderRef, RevisionRecord, SpendRefusal, Usage, Verdict } from '@/lib/decisions/types';
import { PAID_RETRIES, STAND_IN_PROVIDER, watchedRevisionId } from '@/lib/decisions/types';

/**
 * The automatic check engine. A version waits as "Checking" until a verdict is committed; an outage never changes what is
 * already listed. There are no switches in here: with no live route nothing is approved and every job waits, a route that
 * fails is retried with backoff, and the way back to a known good setting is Roll back (config.ts).
 *
 * A job is taken by a claim (the attempt number its claim counted). Every change a worker makes to its job names that claim, so
 * a worker whose job was put back in line and taken by another can no longer change it. A job becomes `done` only after its
 * verdict was logged and handed on, so a failure on the way leaves it to be taken again, never skipped.
 */

export const MAX_OPEN_JOBS = 1000;
export const MAX_ATTEMPTS = 5;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 30 * 60_000;
/** A running job whose worker went away is taken again after this. It must stay longer than the longest one pass can take (GATE_TIMEOUT_MS ×3 + two route calls). */
export const LEASE_MS = 5 * 60_000;
/** The listing side (load, re-check, hand-over) is given this long for each call; a slower one is a failure that is retried. */
export const GATE_TIMEOUT_MS = 30_000;
/** What is read of a version at once. More text is cut and counts as partly read; more media is left out and counts as partly read. */
// The decision models document a context of 256,000 tokens (https://docs.perplexity.ai/docs/decisions/decisions) and 262,144 for Jev
// (https://openrouter.ai/docs/guides/community/jev), which slows down past about 32,000 bytes. 100,000 characters holds a one-file game
export const MAX_TEXT_CHARS = 100_000;
export const MAX_MEDIA_ITEMS = 10;
export const MAX_REF_CHARS = 120;

/** The log's word for one call to the other AI, written before it is made. */
export const STAND_IN_CALL = 'stand_in_call';
const STAND_IN_WINDOW_MS = 24 * 60 * 60_000;

/** Why the stronger AI decided in the model's place. */
export type StandInWhy = 'slow' | 'down' | 'wrong';

/** Why a paid call was not made. Such a job only waits: it is never failed, never counted as an attempt and never a pass. */
const SPEND_REFUSALS: ReadonlySet<string> = new Set<SpendRefusal>(['unknown_ceiling', 'spending_unavailable', 'overcharged']);
/** Failures that happen before anything leaves: nothing can be charged, so nothing stays reserved. */
const NEVER_SENT: ReadonlySet<string> = new Set(['route_changed', 'route_unavailable', 'provider_unavailable', 'no_image_support', 'missing_image', 'invalid_image', 'probe_not_reserved']);
const refusedForSpend = (result: NormalizedResult | null): boolean => !!result && result.status === 'failed' && SPEND_REFUSALS.has(result.error?.code ?? '');
/** A job that waits for budget is looked at again this often. It makes no call to a route, so it costs nothing but a read. */
const BUDGET_WAIT_MS = BACKOFF_BASE_MS;
/** The same refusal is said once a while, never once per job. */
const SPEND_WARN_EVERY_MS = 10 * 60_000;

type RouteOf = Pick<RevisionRecord, 'providerId' | 'protocol' | 'model' | 'validation' | 'calibration'>;

export interface EngineLogger {
  /** Codes and ids only: never content, never a provider's own message. */
  warn(code: string, meta?: Record<string, string | number | boolean | null>): void;
}

const defaultLogger: EngineLogger = {
  warn(code, meta) {
    console.warn(`[Decisions] ${code}`, meta ?? {});
  },
};

export interface EngineDeps {
  store: DecisionStore;
  gate: SubjectGate;
  now?: () => Date;
  timeoutMs?: number;
  gateTimeoutMs?: number;
  maxOpenJobs?: number;
  maxAttempts?: number;
  logger?: EngineLogger;
  /** Universe AI, for community pages: asked when the model is unsure, and in its place when it cannot answer. */
  stronger?: AskStronger;
}

export type EnqueueResult =
  | { status: 'queued' | 'waiting' | 'deduplicated'; job: JobRecord }
  | { status: 'refused'; reason: 'queue_full' | 'no_candidate' | 'bad_subject' };

export type RunOutcome =
  | { kind: 'committed'; jobId: string; verdict: Verdict }
  | { kind: 'retry'; jobId: string; verdict: Verdict }
  | { kind: 'failed'; jobId: string; verdict: Verdict }
  | { kind: 'stale'; jobId: string; reasonCode: string }
  | { kind: 'shadow'; jobId: string; verdict: Verdict }
  | { kind: 'waiting'; jobId: string; reasonCode: string }
  | { kind: 'dropped'; jobId: string };

/**
 * The identity of a job: one value per (slot, mode, version, fingerprint), and for a Candidate's watching job also the Candidate revision, so a
 * replacement Candidate checks the same version again. Encoded as a hash of a JSON tuple, so values that contain a delimiter can never collide
 * and the key has a fixed length whatever the references hold.
 */
export const dedupeKeyFor = (slot: DecisionSlotId, mode: JobMode, subjectRef: string, fingerprint: string, candidateRevisionId: string | null = null): string =>
  `${slot}:${mode}:${createHash('sha256').update(JSON.stringify([slot, mode, subjectRef, fingerprint, mode === 'shadow' ? candidateRevisionId : null])).digest('hex')}`;

export const backoffMs = (attempts: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));

/** What must be covered for an automatic pass: the Discover check reads the text (and any audio or video the version has); the Picture check reads the pictures. */
export function requiredFor(slot: DecisionSlotId, contains: Modality[]): Modality[] {
  if (slot === 'picture-check') return ['image'];
  return ['text', ...contains.filter((modality): modality is 'audio' | 'video' => modality === 'audio' || modality === 'video')];
}

const sumKnown = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);

/** Spend over every call of one check: a total is only known if every part of it is. */
export function addUsage(first: Usage, second: Usage | null): Usage {
  if (!second) return first;
  return {
    inputTokens: sumKnown(first.inputTokens, second.inputTokens),
    outputTokens: sumKnown(first.outputTokens, second.outputTokens),
    images: sumKnown(first.images, second.images),
    costMicros: sumKnown(first.costMicros, second.costMicros),
  };
}

/** A call to the listing side that gives up after a deadline, so one that hangs never outlasts the lease. */
export async function withDeadline<T>(call: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([call(), new Promise<never>((_, reject) => void (timer = setTimeout(() => reject(new AdapterError('gate_timeout', true)), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createEngine(deps: EngineDeps) {
  const { store, gate } = deps;
  const now = deps.now ?? (() => new Date());
  const logger = deps.logger ?? defaultLogger;
  const timeoutMs = deps.timeoutMs ?? CHECK_TIMEOUT_MS;
  const gateMs = deps.gateTimeoutMs ?? GATE_TIMEOUT_MS;
  /** When each refusal was last said, per engine. */
  const spendWarned = new Map<string, number>();
  const maxOpen = deps.maxOpenJobs ?? MAX_OPEN_JOBS;
  const maxAttempts = deps.maxAttempts ?? MAX_ATTEMPTS;

  /**
   * Puts a version in line. A repeat of the same version and mode is the same job (retries are deduplicated). Counting the open
   * jobs and adding one happen under the slot's job lock, so concurrent callers can never go past the bound, a revived job included.
   */
  async function enqueue(slot: DecisionSlotId, subjectRef: string, fingerprint: string, mode: JobMode = 'live', options?: { automatic: boolean }): Promise<EnqueueResult> {
    if (slot === 'voice-check' || !subjectRef || !fingerprint || subjectRef.length > MAX_REF_CHARS || fingerprint.length > MAX_REF_CHARS) return { status: 'refused', reason: 'bad_subject' };
    return store.transaction(async (tx): Promise<EnqueueResult> => {
      await tx.lockSlotJobs(slot);
      const slotRecord = await tx.getSlot(slot);
      const revisionId = mode === 'live' ? slotRecord.liveRevisionId : watchedRevisionId(slotRecord);
      // A Candidate only watches while there is one: asked before anything is looked up or revived, so a job can never be left pinned to nothing
      if (mode === 'shadow' && !revisionId) return { status: 'refused', reason: 'no_candidate' };
      const status = revisionId ? 'queued' : 'waiting';
      const dedupeKey = dedupeKeyFor(slot, mode, subjectRef, fingerprint, revisionId);
      const existing = await tx.findJobByKey(dedupeKey);
      if (existing) {
        if (existing.status !== 'failed' && existing.status !== 'stale') return { status: 'deduplicated', job: existing };
        // A background poll must not reset exhausted attempts while the failed-job consumer in another process is
        // about to record cant_verify. A new epoch, a different route and a settled hand-over can all make progress.
        if (options?.automatic && existing.status === 'failed' && !existing.verdict && existing.revisionId === revisionId) return { status: 'deduplicated', job: existing };
        // Asked for again after it ended without a verdict: it starts over under today's route, and holds room in the queue again
        if ((await tx.countOpenJobs(slot)) >= maxOpen) return { status: 'refused', reason: 'queue_full' };
        // A verdict already settled for this very route (a hand-over that gave up) is kept and handed over again: the route is not asked a second time
        const keepVerdict = existing.status === 'failed' && existing.verdict !== null && existing.revisionId === revisionId;
        if (await tx.updateJob(existing.id, { status, revisionId, runAfter: now(), resetAttempts: true, ...(keepVerdict ? {} : { verdict: null }) }, ['failed', 'stale'])) {
          // The row as stored (its claim counted up, its wait and time moved), not the old row with a new status
          return { status, job: (await tx.findJobByKey(dedupeKey)) ?? { ...existing, status, revisionId, attempts: 0, claim: existing.claim + 1, verdict: keepVerdict ? existing.verdict : null } };
        }
        return { status: 'deduplicated', job: (await tx.findJobByKey(dedupeKey)) ?? existing };
      }
      if ((await tx.countOpenJobs(slot)) >= maxOpen) return { status: 'refused', reason: 'queue_full' };
      const job = await tx.createJob({ slot, mode, subjectRef, fingerprint, dedupeKey, revisionId, status, runAfter: now() });
      return { status, job };
    });
  }

  /** Puts waiting live jobs behind the route that is live now (a route just went live, or came back by Roll back). */
  async function requeueWaiting(slot: DecisionSlotId): Promise<number> {
    const slotRecord = await store.getSlot(slot);
    if (!slotRecord.liveRevisionId) return 0;
    let moved = 0;
    for (const job of await store.listWaiting(slot, 'live')) {
      // A verdict settled under another route is never carried to this one: the new route is asked
      if (await store.updateJob(job.id, { status: 'queued', revisionId: slotRecord.liveRevisionId, runAfter: now(), verdict: null }, ['waiting'])) moved += 1;
    }
    return moved;
  }

  /**
   * A route stopped being the one jobs should use (promoted over, rolled back from). Live jobs pinned to it go back to waiting
   * and are put behind today's route; a worker still running one finds its claim gone and drops its answer. Watching jobs for a
   * replaced Candidate end.
   */
  async function repinAfterChange(slot: DecisionSlotId, change: { replacedLive?: string | null; replacedCandidate?: string | null }): Promise<void> {
    if (change.replacedLive) {
      for (const job of await store.listPinned(slot, change.replacedLive, ['queued', 'running', 'waiting'])) {
        // Only while the job is still pinned to the route that was replaced: a worker that already pinned it to today's route (and settled a verdict
        // there) is never undone by a repin that listed the job earlier
        if (job.mode === 'live') await store.updateJob(job.id, { status: 'waiting', revisionId: null, verdict: null }, ['queued', 'running', 'waiting'], undefined, change.replacedLive);
      }
    }
    await requeueWaiting(slot);
    if (change.replacedCandidate) {
      for (const job of await store.listPinned(slot, change.replacedCandidate, ['queued', 'running', 'waiting'])) {
        if (job.mode === 'shadow') await store.updateJob(job.id, { status: 'stale' }, ['queued', 'running', 'waiting'], undefined, change.replacedCandidate);
      }
    }
  }

  /**
   * One call to a route. A real route is paid for, so its provider's guaranteed maximum for one call is counted first and
   * replaced by the measured charge afterwards. A route that states no maximum or a count that cannot be written refuses the call before it is made (and the
   * job waits). Only a synthetic adapter, which no server registers, makes calls with no reservation.
   */
  async function callRoute(slot: DecisionSlotId, revision: RouteOf, input: DecisionInput, fallback = false, revisionId: string | null = null): Promise<NormalizedResult> {
    const provider: ProviderRef | null = await store.getConnection(revision.providerId);
    const route = { provider: provider?.name ?? 'unknown', model: revision.model };
    if (!provider) return failureResult(new AdapterError('provider_unavailable', true), route, 0);
    const adapter = buildAdapter({ provider, model: revision.model, protocol: revision.protocol, validation: revision.validation ?? null, calibration: revision.calibration ?? null, fallback });
    if (!adapter) return failureResult(new AdapterError('no_adapter', false), route, 0);
    if (isFixture(adapter)) return runAdapter(adapter, input, route, timeoutMs);
    const refuse = (code: SpendRefusal) => failureResult(new AdapterError(code, true), route, 0);
    try {
      if (await store.isOvercharged(revision.providerId)) return refuse('overcharged');
    } catch {
      return refuse('spending_unavailable');
    }
    let maximum: number | null = null;
    try {
      const { isProviderAdapter } = await import('@/lib/decisions/provider');
      if (isProviderAdapter(adapter)) maximum = (await adapter.prepare()).maxCostMicros(input);
    } catch (error) {
      return failureResult(error, route, 0);
    }
    if (!isBound(maximum)) return refuse('unknown_ceiling');
    let reserved: { period: string };
    try {
      reserved = await store.reserveSpend(slot, maximum);
    } catch {
      return refuse('spending_unavailable');
    }
    const result = await runAdapter(adapter, input, route, timeoutMs, maximum);
    try {
      await store.settleSpend(slot, reserved.period, maximum, result.error && NEVER_SENT.has(result.error.code) ? 0 : result.usage.costMicros);
    } catch {
      // The reservation stays counted at its maximum, which is the safe side
      logger.warn('spend_settle_failed', { slot });
    }
    // A company that charged more than its own price allows is not asked again under this setting: its count could no longer be trusted
    if (result.error?.code === 'charge_outside_ceiling' || (result.usage.costMicros !== null && result.usage.costMicros > maximum)) {
      try {
        await store.markOvercharged(revision.providerId);
        await store.addEvent({ slot, revisionId, action: 'overcharged', actorId: null, evidence: { reservedMicros: maximum, chargedMicros: result.usage.costMicros } });
      } catch {
        logger.warn('overcharge_not_recorded', { slot });
      }
    }
    return result;
  }

  /** The reason a real route cannot be called at all right now, before anything is read; null when it can (or when the route is a synthetic one). */
  async function spendBlock(slot: DecisionSlotId, revision: RouteOf): Promise<SpendRefusal | null> {
    const provider = await store.getConnection(revision.providerId);
    if (!provider) return null; // the call itself will say so
    const adapter = buildAdapter({ provider, model: revision.model, protocol: revision.protocol, validation: revision.validation ?? null, fallback: false });
    if (!adapter || isFixture(adapter)) return null;
    try {
      if (await store.isOvercharged(revision.providerId)) return 'overcharged';
      return null;
    } catch {
      return 'spending_unavailable';
    }
  }

  /**
   * The other AI is paid for too, on either path (an unsure answer, or in the model's place). Each call is written down BEFORE it is made,
   * and one page gets only so many in a day (the first and the retries), whatever came of them: an answer, an error, or no answer at all.
   * A call that cannot be counted or written down is not made. The day passing is what lets it be asked again after an outage.
   */
  async function bookStandIn(job: JobRecord, revisionId: string): Promise<boolean> {
    try {
      const { paidRejectRetries } = await store.getSpend(job.slot);
      const since = new Date(now().getTime() - STAND_IN_WINDOW_MS);
      if ((await store.countStandInCalls(job.slot, job.subjectRef, since)) > (paidRejectRetries ?? PAID_RETRIES)) return false;
      await store.addLog({
        jobId: job.id, slot: job.slot, revisionId, mode: job.mode, subjectRef: job.subjectRef, verdict: 'wait', reasonCode: STAND_IN_CALL,
        provider: STAND_IN_PROVIDER, model: null, usage: null, latencyMs: null, errorCode: null, usedFallback: false,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** A rejected answer was paid for. Another is asked for only while fewer were paid for and rejected than the number of retries (typed, or the standard one). */
  async function mayAskAgain(job: Pick<JobRecord, 'slot' | 'subjectRef'>): Promise<boolean> {
    try {
      const { paidRejectRetries } = await store.getSpend(job.slot);
      return (await store.countPaidRejects(job.slot, job.subjectRef)) < (paidRejectRetries ?? PAID_RETRIES);
    } catch {
      return false;
    }
  }

  const toInput = (job: JobRecord, revision: RevisionRecord, subject: DecisionSubject): DecisionInput => ({
    scope: 'on-discover',
    slot: job.slot,
    subjectRef: subject.subjectRef,
    fingerprint: subject.fingerprint,
    // A version is read up to a bound: what lies past it was not read, and says so
    text: subject.text.slice(0, MAX_TEXT_CHARS),
    textTruncated: subject.textTruncated || subject.text.length > MAX_TEXT_CHARS,
    media: subject.media.slice(0, MAX_MEDIA_ITEMS),
    mediaTruncated: subject.media.length > MAX_MEDIA_ITEMS,
    required: requiredFor(job.slot, subject.contains),
    policyVersion: revision.policyVersion,
    shelves: subject.shelves,
    ...(subject.shelfNames ? { shelfNames: subject.shelfNames.map(({ id, labelEn, labelAr }) => ({ id, labelEn, labelAr })) } : {}),
  });

  /** One row in the decision log. A failure to write it is logged by code and never stops the decision. */
  async function record(job: JobRecord, revisionId: string | null, entry: { verdict: Verdict['kind']; reasonCode: string; result?: NormalizedResult | null; usage?: Usage | null; usedFallback?: boolean }): Promise<void> {
    const result = entry.result ?? null;
    try {
      await store.addLog({
        jobId: job.id,
        slot: job.slot,
        revisionId,
        mode: job.mode,
        subjectRef: job.subjectRef,
        verdict: entry.verdict,
        reasonCode: entry.reasonCode,
        provider: result?.provider ?? null,
        model: result?.model ?? null,
        usage: entry.usage ?? result?.usage ?? null,
        latencyMs: result?.latencyMs ?? null,
        errorCode: result?.error?.code ?? null,
        usedFallback: entry.usedFallback ?? false,
      });
    } catch {
      logger.warn('log_failed', { jobId: job.id, slot: job.slot });
    }
  }

  /** Runs one claimed job to the end. Content lives only inside this function: it is never logged and never stored. */
  async function process(job: JobRecord): Promise<RunOutcome> {
    const claim = job.claim;
    const move = (patch: Parameters<DecisionStore['updateJob']>[1]) => store.updateJob(job.id, patch, ['running'], claim);
    const dropAsStale = async (revisionId: string | null, reasonCode: string, result?: NormalizedResult | null): Promise<RunOutcome> => {
      if (!(await move({ status: 'stale', verdict: null }))) return { kind: 'dropped', jobId: job.id };
      await record(job, revisionId, { verdict: 'stale', reasonCode, result });
      return { kind: 'stale', jobId: job.id, reasonCode };
    };
    /** The check could not be made now: tried again later with a growing wait, until it is given up on (the version stays Checking either way). */
    const retryLater = async (revisionId: string | null, reasonCode: string, retryable: boolean, result: NormalizedResult | null, usage: Usage | null, usedFallback: boolean, keep?: Verdict): Promise<RunOutcome> => {
      let retry = retryable && job.attempts < maxAttempts;
      // An answer that was paid for and then rejected is asked for again only as often as a super admin typed, and never when none was typed
      if (retry && isPaidReject(result?.error?.code)) retry = await mayAskAgain(job);
      const moved = await move(retry ? { status: 'queued', runAfter: new Date(now().getTime() + backoffMs(job.attempts)), ...(keep ? { verdict: keep } : {}) } : { status: 'failed', ...(keep ? { verdict: keep } : {}) });
      if (!moved) return { kind: 'dropped', jobId: job.id };
      const verdict: Verdict = { kind: 'wait', reasonCode, severity: null, shelf: null, retry };
      if (!keep) await record(job, revisionId, { verdict: 'wait', reasonCode, result, usage, usedFallback });
      if (!retry) logger.warn(keep ? 'commit_gave_up' : 'check_gave_up', { jobId: job.id, slot: job.slot, reason: reasonCode });
      return { kind: retry ? 'retry' : 'failed', jobId: job.id, verdict };
    };

    /** No paid call was made: the job waits for budget without using up an attempt, a log row or a verdict. */
    const waitForBudget = async (code: string): Promise<RunOutcome> => {
      // Only the attempt that claiming took is given back: attempts that were paid for earlier stay counted
      if (!(await move({ status: 'queued', runAfter: new Date(now().getTime() + BUDGET_WAIT_MS), undoAttempt: true }))) return { kind: 'dropped', jobId: job.id };
      const key = `${job.slot}:${code}`;
      const last = spendWarned.get(key) ?? 0;
      if (now().getTime() - last >= SPEND_WARN_EVERY_MS) {
        spendWarned.set(key, now().getTime());
        logger.warn('spend_blocked', { slot: job.slot, reason: code });
      }
      return { kind: 'retry', jobId: job.id, verdict: { kind: 'wait', reasonCode: code, severity: null, shelf: null, retry: true } };
    };

    const slotRecord = await store.getSlot(job.slot);
    const current = job.mode === 'live' ? slotRecord.liveRevisionId : watchedRevisionId(slotRecord);
    if (!current) {
      // No live route (or no Candidate): nothing is read, nothing is approved, the version waits as Checking
      const moved = await move(job.mode === 'live' ? { status: 'waiting', revisionId: null } : { status: 'stale' });
      if (!moved) return { kind: 'dropped', jobId: job.id };
      return job.mode === 'live' ? { kind: 'waiting', jobId: job.id, reasonCode: 'no_live_route' } : { kind: 'stale', jobId: job.id, reasonCode: 'no_candidate' };
    }
    // Pinned to a setting that is no longer the one to use, before anything ran: pin to today's. A verdict kept from another route is dropped with it
    const kept: Verdict | null = job.revisionId === current ? job.verdict : null;
    // A watching job belongs to the Candidate it was made for (its identity names that Candidate): when another Candidate came, it ends, and the same
    // version is asked again for the new one. A live job is pinned to today's route instead
    if (job.mode === 'shadow' && job.revisionId !== current) return dropAsStale(job.revisionId, 'revision_replaced');
    if (job.revisionId !== current && !(await move({ revisionId: current, verdict: null }))) return { kind: 'dropped', jobId: job.id };
    const revision = await store.getRevision(current);
    if (!revision) return dropAsStale(current, 'revision_missing');

    // A kept refusal that was about the hold ALONE (no finding with it): if the hold was released since, the check is made again from the start.
    // A refusal that carries a finding (flag or severe) is final for this version: a released hold never clears it, and this engine has no way to
    // dismiss one. Only a new version (a new fingerprint) is checked again; clearing a finding for the same version is a person's route, a later piece.
    if (kept?.kind === 'not_listed' && kept.reasonCode === 'held' && kept.severity === null) {
      let nowHeld = true;
      try {
        nowHeld = (await withDeadline(() => gate.recheck(job.subjectRef, job.mode), gateMs)).held;
      } catch {
        // Cannot tell: the refusal stands for now
      }
      if (!nowHeld && (await move({ status: 'queued', runAfter: now(), verdict: null, resetAttempts: true }))) return { kind: 'retry', jobId: job.id, verdict: { kind: 'wait', reasonCode: 'hold_released', severity: null, shelf: null, retry: true } };
    }

    let subject: DecisionSubject | null = null;
    let primary: NormalizedResult | null = null;
    let fallback: NormalizedResult | null = null;
    if (!kept) {
      // A real route with no budget (or none left) cannot be called, so the version is not even read: it would be loaded (up to megabytes) every wait for nothing
      const blocked = await spendBlock(job.slot, revision);
      if (blocked) return waitForBudget(blocked);
      let loaded;
      try {
        loaded = await withDeadline(() => gate.load(job.subjectRef, job.mode), gateMs);
      } catch (error) {
        return retryLater(revision.id, error instanceof AdapterError ? error.code : 'gate_unavailable', true, null, null, false);
      }
      if (!loaded.ok) return dropAsStale(revision.id, `gate_${loaded.reason}`);
      subject = loaded.subject;
      // Defence in depth: the type says on-discover, and this refuses anything else that got through a loose gate
      if (subject.scope !== 'on-discover') return dropAsStale(revision.id, 'gate_bad_scope');
      if (subject.subjectRef !== job.subjectRef || subject.fingerprint !== job.fingerprint) return dropAsStale(revision.id, 'subject_changed');
      if (job.slot === 'picture-check' && !subject.contains.includes('image')) return dropAsStale(revision.id, 'not_applicable');

      const input = toInput(job, revision, subject);
      // Content goes to a route only while the version is still On Discover, unchanged and not held. This is asked again before EACH call (the load
      // above may be a while ago, and the first route may take its time), never once for the whole job.
      const stillAllowed = async (paid: NormalizedResult | null): Promise<RunOutcome | { held: boolean }> => {
        let fresh;
        try {
          fresh = await withDeadline(() => gate.recheck(job.subjectRef, job.mode), gateMs);
        } catch (error) {
          return retryLater(revision.id, error instanceof AdapterError ? error.code : 'gate_unavailable', true, paid, paid ? addUsage(paid.usage, null) : null, false);
        }
        if (!fresh.eligible) return dropAsStale(revision.id, 'no_longer_on_discover', paid);
        if (fresh.fingerprint !== job.fingerprint) return dropAsStale(revision.id, 'subject_changed', paid);
        return { held: fresh.held };
      };
      const second: RouteOf | null = revision.fallback
        ? { providerId: revision.fallback.providerId, protocol: revision.fallback.protocol, model: revision.fallback.model, validation: revision.validation,
            // Its own tested threshold, never the first model's where it has one
            calibration: revision.calibration && 'passAt' in revision.calibration ? { ...revision.calibration, passAt: revision.calibration.secondPassAt ?? revision.calibration.passAt } : null }
        : null;
      // An unsure answer already paid for, under this same setting: only the second model is left to ask
      // (kept even when the second model was taken out since: what the first said still stands)
      const saved = job.firstAnswer?.revisionId === revision.id ? job.firstAnswer.result : null;
      const before = await stillAllowed(null);
      if ('kind' in before) return before;
      // A community page with no second model of its own has Universe AI: for an answer the model is unsure of, and in its place
      // when the model cannot answer, or got its made-up test pages wrong. A model only being watched never has it: its answers change
      // nothing, and the page was not sent to Universe AI for that
      const stronger = job.slot === 'discover-check' && job.mode === 'live' && !second ? deps.stronger : undefined;
      const askStronger = async (): Promise<NormalizedResult | null> => {
        if (!(await bookStandIn(job, revision.id))) return failureResult(new AdapterError('stand_in_capped', true), { provider: STAND_IN_PROVIDER, model: 'unknown' }, 0);
        return stronger!(input, (revision.calibration && 'passAt' in revision.calibration ? revision.calibration : null) as CheckCalibration | null);
      };
      const wrong = !!stronger && (await store.lastSelfTest(job.slot, revision.id))?.passed === false;
      let stoodIn = false;
      const standIn = async (why: StandInWhy): Promise<boolean> => {
        const answer = await askStronger();
        // Only a clear answer decides in the model's place: anything else leaves the check to be tried again
        if (!answer || (answer.status !== 'answered' && answer.status !== 'rejected')) {
          if (answer?.error) logger.warn('stand_in_missed', { jobId: job.id, slot: job.slot, reason: answer.error.code });
          return false;
        }
        primary = answer;
        stoodIn = true;
        await store.addEvent({ slot: job.slot, revisionId: revision.id, action: 'stood_in', actorId: null, evidence: { why } });
        return true;
      };
      // A model that got its made-up test pages wrong decides nothing until it passes again: with no clear answer from the other AI, the page waits
      if (wrong && !before.held && !subject.held && !(await standIn('wrong'))) return retryLater(revision.id, 'model_stopped', true, null, null, false);
      if (!stoodIn) {
        primary = saved ?? (await callRoute(job.slot, revision, input, false, revision.id));
        if (stronger && primary.status === 'failed' && primary.error?.code !== 'spending_unavailable' && !subject.held) {
          const allowed = await stillAllowed(primary);
          if ('kind' in allowed) return allowed;
          if (!allowed.held) await standIn(primary.error?.code === 'timeout' ? 'slow' : 'down');
        }
      }
      primary = primary as NormalizedResult;
      if (refusedForSpend(primary)) return waitForBudget(primary.error?.code ?? 'spending_unavailable');
      const unsureGoesOn = !stoodIn && primary.status === 'unsure' && (!!second || !!stronger);
      if (!saved && unsureGoesOn) {
        // Its cost is counted now, so it is zero when the answer is used again
        if (!(await move({ firstAnswer: { revisionId: revision.id, result: { ...primary, usage: { inputTokens: 0, outputTokens: 0, images: 0, costMicros: 0 } } } }))) return { kind: 'dropped', jobId: job.id };
      }
      const beforeFallback = unsureGoesOn ? await stillAllowed(primary) : null;
      if (beforeFallback && 'kind' in beforeFallback) return beforeFallback;
      if (unsureGoesOn && !subject.held && !before.held && !beforeFallback?.held) {
        fallback = second ? await callRoute(job.slot, second, input, true, revision.id) : await askStronger();
        if (fallback && refusedForSpend(fallback)) {
          // The first model was paid on this pass and its kept answer carries no cost: put it on record before waiting
          if (!saved) await record(job, revision.id, { verdict: 'wait', reasonCode: fallback?.error?.code ?? 'spending_unavailable', result: primary });
          return waitForBudget(fallback?.error?.code ?? 'spending_unavailable');
        }
      }
    }

    // The permission check before anything is committed: still On Discover, still the same version, hold status as of now
    let asOfNow;
    try {
      asOfNow = await withDeadline(() => gate.recheck(job.subjectRef, job.mode), gateMs);
    } catch (error) {
      // The answer is not thrown away if a route was already paid for: it is kept on the job and only the check-in is retried
      const settled = primary ? decideVerdict({ held: subject?.held ?? false, primary, fallback }) : (kept as Verdict);
      const code = error instanceof AdapterError ? error.code : 'gate_unavailable';
      if (settled.kind === 'wait') return retryLater(revision.id, code, true, fallback ?? primary, primary ? addUsage(primary.usage, fallback?.usage ?? null) : null, fallback !== null);
      // The paid answer is logged now, when the verdict is first settled, so its cost is on record whatever happens to the hand-over
      if (primary) await record(job, revision.id, { verdict: settled.kind, reasonCode: settled.reasonCode, result: fallback ?? primary, usage: addUsage(primary.usage, fallback?.usage ?? null), usedFallback: fallback !== null });
      return retryLater(revision.id, code, true, fallback ?? primary, null, false, settled);
    }
    const deciding = fallback ?? primary;
    if (!asOfNow.eligible) return dropAsStale(revision.id, 'no_longer_on_discover', deciding);
    if (asOfNow.fingerprint !== job.fingerprint) return dropAsStale(revision.id, 'subject_changed', deciding);
    const held = (subject?.held ?? false) || asOfNow.held;

    const slotNow = await store.getSlot(job.slot);
    const stillCurrent = (job.mode === 'live' ? slotNow.liveRevisionId : watchedRevisionId(slotNow)) === revision.id;
    if (!stillCurrent) {
      // The route was replaced while this worker was checking. A live job is not lost with it: it goes back in line under today's route (the repin
      // may have run before this worker got here and so skipped it). A watching job just ends.
      if (job.mode === 'live') {
        if (!(await move({ status: 'waiting', revisionId: null, verdict: null }))) return { kind: 'dropped', jobId: job.id };
        // The replaced route's own finding stays on the log (its kind and severity as a code), so an audit can see what it found
        const found: Verdict | null = kept ?? (primary ? decideVerdict({ held, primary, fallback }) : null);
        const foundCode = found ? `revision_replaced.${found.kind}${found.severity ? `.${found.severity}` : ''}` : 'revision_replaced';
        await record(job, revision.id, { verdict: 'stale', reasonCode: foundCode, result: deciding });
        return { kind: 'stale', jobId: job.id, reasonCode: 'revision_replaced' };
      }
      return dropAsStale(revision.id, 'revision_replaced', deciding);
    }

    // A settled verdict from an earlier pass (only the hand-over was left) is used as it is, except that a hold that appeared since wins
    const decided: Verdict = kept ?? decideVerdict({ held, primary: primary as NormalizedResult, fallback });
    const verdict: Verdict = held && decided.kind === 'eligible' ? heldVerdict() : decided;
    const usage = primary ? addUsage(primary.usage, fallback?.usage ?? null) : null;
    const usedFallback = fallback !== null;

    if (verdict.kind === 'wait') return retryLater(revision.id, verdict.reasonCode, verdict.retry, deciding, usage, usedFallback);

    // Still the worker that holds this job, on this route? Then the verdict is logged (once), settled on the job, and only then handed on
    const mine = await store.getJob(job.id);
    if (!mine || mine.status !== 'running' || mine.claim !== claim || mine.revisionId !== revision.id) return { kind: 'dropped', jobId: job.id };
    if (!kept) await record(job, revision.id, { verdict: verdict.kind, reasonCode: verdict.reasonCode, result: deciding, usage, usedFallback });
    // A Candidate only watches: its verdict is logged and never handed on
    if (job.mode === 'shadow') return (await move({ status: 'done', verdict })) ? { kind: 'shadow', jobId: job.id, verdict } : { kind: 'dropped', jobId: job.id };
    // Settled before it is handed on: if anything fails from here, the same verdict is handed on again and the route is never asked a second time
    // (also when a hold turned a kept eligible verdict into a refusal: what is handed over is what the job holds)
    if (verdict !== kept && !(await move({ verdict }))) return { kind: 'dropped', jobId: job.id };
    try {
      await withDeadline(() => Promise.resolve(gate.commit({ jobId: job.id, claim, revisionId: revision.id, slot: job.slot, subjectRef: job.subjectRef, fingerprint: job.fingerprint, verdict })), gateMs);
    } catch (error) {
      if (error instanceof StaleHandover) return dropAsStale(revision.id, 'subject_changed');
      // The listing side could not take it. The verdict stays on the job and only the hand-over is tried again, a few times, never the route
      logger.warn('commit_failed', { jobId: job.id, slot: job.slot });
      return retryLater(revision.id, 'commit_failed', true, deciding, usage, usedFallback, verdict);
    }
    return (await move({ status: 'done', verdict })) ? { kind: 'committed', jobId: job.id, verdict } : { kind: 'dropped', jobId: job.id };
  }

  /** Takes the next due job of a slot and runs it. Null when nothing is due. */
  async function runNext(slot: DecisionSlotId, mode: JobMode | null = null): Promise<RunOutcome | null> {
    if (slot === 'voice-check') return null;
    const job = await store.claimNext(slot, mode, now(), LEASE_MS);
    if (!job) return null;
    try {
      return await process(job);
    } catch (error) {
      // An unexpected break: the code only, the job goes back in line with a wait, and nothing is committed
      logger.warn('engine_error', { jobId: job.id, slot: job.slot, kind: error instanceof Error ? error.name : 'unknown' });
      const retry = job.attempts < maxAttempts;
      const moved = await store.updateJob(job.id, retry ? { status: 'queued', runAfter: new Date(now().getTime() + backoffMs(job.attempts)) } : { status: 'failed' }, ['running'], job.claim);
      if (!moved) return { kind: 'dropped', jobId: job.id };
      return { kind: retry ? 'retry' : 'failed', jobId: job.id, verdict: { kind: 'wait', reasonCode: 'engine_error', severity: null, shelf: null, retry } };
    }
  }

  /** Runs every due job of a slot, up to a limit (one worker pass). Jobs waiting for a route are put behind the live one first, so a route that went live is never missed. */
  async function runDue(slot: DecisionSlotId, limit = 25): Promise<RunOutcome[]> {
    if (slot === 'voice-check') return [];
    await requeueWaiting(slot);
    const outcomes: RunOutcome[] = [];
    for (let i = 0; i < limit; i += 1) {
      const outcome = await runNext(slot);
      if (!outcome) break;
      outcomes.push(outcome);
    }
    return outcomes;
  }

  /**
   * For the listing side's `commit`: is this hand-over still from the worker that holds the job, on the route the job is pinned to? Call it
   * INSIDE the transaction that writes the verdict, passing that transaction's store (`decisionStoreFor(tx)`; required, because a check made outside
   * a transaction takes its locks and gives them back at once): the check
   * also requires the job's route to still be the slot's live one, and takes a share lock on the job row and the slot row, so a repin, a re-claim,
   * a promote or a roll back cannot commit until the verdict is written or refused.
   */
  async function verifyHandOver(committed: Pick<CommittedVerdict, 'jobId' | 'claim' | 'revisionId'>, within: Pick<DecisionStore, 'confirmOwner'>): Promise<boolean> {
    return within.confirmOwner(committed.jobId, committed.claim, committed.revisionId);
  }

  return { enqueue, requeueWaiting, repinAfterChange, runNext, runDue, verifyHandOver, mayAskAgain };
}

export type DecisionEngine = ReturnType<typeof createEngine>;
