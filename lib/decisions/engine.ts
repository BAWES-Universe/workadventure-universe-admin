import { CHECK_TIMEOUT_MS, buildAdapter, failureResult, AdapterError, runAdapter } from '@/lib/decisions/adapters';
import { decideVerdict } from '@/lib/decisions/outcome';
import type { SubjectGate } from '@/lib/decisions/subject-gate';
import type { DecisionStore } from '@/lib/decisions/store';
import type { DecisionInput, DecisionSlotId, DecisionSubject, JobMode, JobRecord, Modality, NormalizedResult, ProviderRef, RevisionRecord, Usage, Verdict } from '@/lib/decisions/types';

/**
 * The automatic check engine. A version waits as "Checking" until a verdict is committed; an outage never changes what is
 * already listed. There are no switches in here: with no live route nothing is approved and every job waits, a route that
 * fails is retried with backoff, and the way back to a known good setting is Roll back (config.ts).
 */

export const MAX_OPEN_JOBS = 1000;
export const MAX_ATTEMPTS = 5;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 30 * 60_000;
/** A running job whose worker went away is taken again after this. */
export const LEASE_MS = 5 * 60_000;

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
  maxOpenJobs?: number;
  maxAttempts?: number;
  logger?: EngineLogger;
}

export type EnqueueResult =
  | { status: 'queued' | 'waiting' | 'deduplicated'; job: JobRecord }
  | { status: 'refused'; reason: 'queue_full' | 'no_candidate' };

export type RunOutcome =
  | { kind: 'committed'; jobId: string; verdict: Verdict }
  | { kind: 'retry'; jobId: string; verdict: Verdict }
  | { kind: 'failed'; jobId: string; verdict: Verdict }
  | { kind: 'stale'; jobId: string; reasonCode: string }
  | { kind: 'shadow'; jobId: string; verdict: Verdict }
  | { kind: 'waiting'; jobId: string; reasonCode: string }
  | { kind: 'dropped'; jobId: string };

export const dedupeKeyFor = (slot: DecisionSlotId, mode: JobMode, subjectRef: string, fingerprint: string): string => `${slot}:${mode}:${subjectRef}:${fingerprint}`;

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

export function createEngine(deps: EngineDeps) {
  const { store, gate } = deps;
  const now = deps.now ?? (() => new Date());
  const logger = deps.logger ?? defaultLogger;
  const timeoutMs = deps.timeoutMs ?? CHECK_TIMEOUT_MS;
  const maxOpen = deps.maxOpenJobs ?? MAX_OPEN_JOBS;
  const maxAttempts = deps.maxAttempts ?? MAX_ATTEMPTS;

  /** Puts a version in line. A repeat of the same version and mode is the same job (retries are deduplicated). */
  async function enqueue(slot: DecisionSlotId, subjectRef: string, fingerprint: string, mode: JobMode = 'live'): Promise<EnqueueResult> {
    const dedupeKey = dedupeKeyFor(slot, mode, subjectRef, fingerprint);
    const slotRecord = await store.getSlot(slot);
    const revisionId = mode === 'live' ? slotRecord.liveRevisionId : slotRecord.candidateRevisionId;
    const existing = await store.findJobByKey(dedupeKey);
    if (existing) {
      if (existing.status === 'failed' || existing.status === 'stale') {
        // Asked for again after it ended without a verdict: it starts over under today's route
        const status = revisionId ? 'queued' : 'waiting';
        if (await store.updateJob(existing.id, { status, revisionId, runAfter: now(), resetAttempts: true }, ['failed', 'stale'])) {
          return { status, job: { ...existing, status, revisionId, attempts: 0 } };
        }
      }
      return { status: 'deduplicated', job: (await store.findJobByKey(dedupeKey)) ?? existing };
    }
    if (mode === 'shadow' && !revisionId) return { status: 'refused', reason: 'no_candidate' };
    if ((await store.countOpenJobs(slot)) >= maxOpen) return { status: 'refused', reason: 'queue_full' };
    const status = revisionId ? 'queued' : 'waiting';
    try {
      const job = await store.createJob({ slot, mode, subjectRef, fingerprint, dedupeKey, revisionId, status, runAfter: now() });
      return { status, job };
    } catch (error) {
      // Two callers at once: the unique key let one in; the other is the same job
      const winner = await store.findJobByKey(dedupeKey);
      if (winner) return { status: 'deduplicated', job: winner };
      throw error;
    }
  }

  /** Puts waiting live jobs behind the route that is live now (a route just went live, or came back by Roll back). */
  async function requeueWaiting(slot: DecisionSlotId): Promise<number> {
    const slotRecord = await store.getSlot(slot);
    if (!slotRecord.liveRevisionId) return 0;
    let moved = 0;
    for (const job of await store.listWaiting(slot, 'live')) {
      if (await store.updateJob(job.id, { status: 'queued', revisionId: slotRecord.liveRevisionId, runAfter: now() }, ['waiting'])) moved += 1;
    }
    return moved;
  }

  /**
   * A route stopped being the one jobs should use (promoted over, rolled back from). Live jobs pinned to it go back to waiting
   * and are put behind today's route; a worker still running one drops its answer when it finds the job changed. Watching
   * jobs for a replaced Candidate end.
   */
  async function repinAfterChange(slot: DecisionSlotId, change: { replacedLive?: string | null; replacedCandidate?: string | null }): Promise<void> {
    if (change.replacedLive) {
      for (const job of await store.listPinned(slot, change.replacedLive, ['queued', 'running', 'waiting'])) {
        if (job.mode === 'live') await store.updateJob(job.id, { status: 'waiting', revisionId: null }, ['queued', 'running', 'waiting']);
      }
    }
    await requeueWaiting(slot);
    if (change.replacedCandidate) {
      for (const job of await store.listPinned(slot, change.replacedCandidate, ['queued', 'running', 'waiting'])) {
        if (job.mode === 'shadow') await store.updateJob(job.id, { status: 'stale' }, ['queued', 'running', 'waiting']);
      }
    }
  }

  async function providerFor(providerId: string): Promise<ProviderRef | null> {
    return store.getUniverseAiProvider(providerId);
  }

  async function callRoute(revision: Pick<RevisionRecord, 'providerId' | 'protocol' | 'model'>, input: DecisionInput): Promise<NormalizedResult> {
    const provider = await providerFor(revision.providerId);
    const route = { provider: provider?.name ?? 'unknown', model: revision.model };
    if (!provider) return failureResult(new AdapterError('provider_unavailable', true), route, 0);
    const adapter = buildAdapter({ provider, model: revision.model, protocol: revision.protocol });
    if (!adapter) return failureResult(new AdapterError('no_adapter', false), route, 0);
    return runAdapter(adapter, input, route, timeoutMs);
  }

  const toInput = (job: JobRecord, revision: RevisionRecord, subject: DecisionSubject): DecisionInput => ({
    scope: 'on-discover',
    slot: job.slot,
    subjectRef: subject.subjectRef,
    fingerprint: subject.fingerprint,
    text: subject.text,
    textTruncated: subject.textTruncated,
    media: subject.media,
    required: requiredFor(job.slot, subject.contains),
    policyVersion: revision.policyVersion,
    shelves: subject.shelves,
  });

  async function finish(job: JobRecord, revisionId: string | null, entry: { verdict: Verdict['kind']; reasonCode: string; result?: NormalizedResult | null; usage?: Usage | null; usedFallback?: boolean }): Promise<void> {
    const result = entry.result ?? null;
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
  }

  async function dropAsStale(job: JobRecord, revisionId: string | null, reasonCode: string, result?: NormalizedResult | null): Promise<RunOutcome> {
    const changed = await store.updateJob(job.id, { status: 'stale' }, ['running']);
    await finish(job, revisionId, { verdict: 'stale', reasonCode, result });
    return changed ? { kind: 'stale', jobId: job.id, reasonCode } : { kind: 'dropped', jobId: job.id };
  }

  /** Runs one claimed job to the end. Content lives only inside this function: it is never logged and never stored. */
  async function process(job: JobRecord): Promise<RunOutcome> {
    const slotRecord = await store.getSlot(job.slot);
    const current = job.mode === 'live' ? slotRecord.liveRevisionId : slotRecord.candidateRevisionId;
    if (!current) {
      // No live route (or no Candidate): nothing is read, nothing is approved, the version waits as Checking
      await store.updateJob(job.id, job.mode === 'live' ? { status: 'waiting', revisionId: null } : { status: 'stale' }, ['running']);
      return job.mode === 'live' ? { kind: 'waiting', jobId: job.id, reasonCode: 'no_live_route' } : { kind: 'stale', jobId: job.id, reasonCode: 'no_candidate' };
    }
    if (job.revisionId !== current) {
      // Pinned to a setting that is no longer the one to use, before anything ran: pin to today's
      if (!(await store.updateJob(job.id, { revisionId: current }, ['running']))) return { kind: 'dropped', jobId: job.id };
    }
    const revision = await store.getRevision(current);
    if (!revision) return dropAsStale(job, current, 'revision_missing');

    const loaded = await gate.load(job.subjectRef, job.mode);
    if (!loaded.ok) return dropAsStale(job, revision.id, `gate_${loaded.reason}`);
    const subject = loaded.subject;
    // Defence in depth: the type says on-discover, and this refuses anything else that got through a loose gate
    if (subject.scope !== 'on-discover') return dropAsStale(job, revision.id, 'gate_bad_scope');
    if (subject.subjectRef !== job.subjectRef || subject.fingerprint !== job.fingerprint) return dropAsStale(job, revision.id, 'subject_changed');
    if (job.slot === 'picture-check' && !subject.contains.includes('image')) return dropAsStale(job, revision.id, 'not_applicable');

    const input = toInput(job, revision, subject);
    const primary = await callRoute(revision, input);
    let fallback: NormalizedResult | null = null;
    if (primary.status === 'unsure' && revision.fallback && !subject.held) {
      fallback = await callRoute(
        { providerId: revision.fallback.providerId, protocol: revision.fallback.protocol, model: revision.fallback.model },
        input,
      );
    }

    // The permission check before anything is committed: still On Discover, still the same version, hold status as of now
    const asOfNow = await gate.recheck(job.subjectRef);
    if (!asOfNow.eligible) return dropAsStale(job, revision.id, 'no_longer_on_discover', primary);
    if (asOfNow.fingerprint !== job.fingerprint) return dropAsStale(job, revision.id, 'subject_changed', primary);
    const held = subject.held || asOfNow.held;

    const slotNow = await store.getSlot(job.slot);
    const stillCurrent = (job.mode === 'live' ? slotNow.liveRevisionId : slotNow.candidateRevisionId) === revision.id;
    if (!stillCurrent) return dropAsStale(job, revision.id, 'revision_replaced', primary);

    const verdict = decideVerdict({ held, primary, fallback });
    // When a second model was asked, its answer is the one that settled (or failed to settle) the check
    const deciding = fallback ?? primary;
    const usage = addUsage(primary.usage, fallback?.usage ?? null);
    const usedFallback = fallback !== null;

    if (verdict.kind === 'wait') {
      const retry = verdict.retry && job.attempts < maxAttempts;
      const moved = await store.updateJob(job.id, retry ? { status: 'queued', runAfter: new Date(now().getTime() + backoffMs(job.attempts)) } : { status: 'failed' }, ['running']);
      await finish(job, revision.id, { verdict: 'wait', reasonCode: verdict.reasonCode, result: deciding, usage, usedFallback });
      if (!moved) return { kind: 'dropped', jobId: job.id };
      if (!retry) logger.warn('check_gave_up', { jobId: job.id, slot: job.slot, reason: verdict.reasonCode });
      return { kind: retry ? 'retry' : 'failed', jobId: job.id, verdict };
    }

    if (!(await store.updateJob(job.id, { status: 'done' }, ['running']))) return { kind: 'dropped', jobId: job.id };
    await finish(job, revision.id, { verdict: verdict.kind, reasonCode: verdict.reasonCode, result: deciding, usage, usedFallback });
    // A Candidate only watches: its verdict is logged and never handed on
    if (job.mode === 'shadow') return { kind: 'shadow', jobId: job.id, verdict };
    try {
      await gate.commit?.({ jobId: job.id, slot: job.slot, subjectRef: job.subjectRef, fingerprint: job.fingerprint, verdict });
    } catch {
      // The listing side could not take it. The version stays Checking and the check is made again later
      logger.warn('commit_failed', { jobId: job.id, slot: job.slot });
      await store.updateJob(job.id, { status: 'queued', runAfter: new Date(now().getTime() + backoffMs(job.attempts)) }, ['done']);
      return { kind: 'retry', jobId: job.id, verdict: { ...verdict, kind: 'wait', reasonCode: 'commit_failed', retry: true } };
    }
    return { kind: 'committed', jobId: job.id, verdict };
  }

  /** Takes the next due job of a slot and runs it. Null when nothing is due. */
  async function runNext(slot: DecisionSlotId, mode: JobMode | null = null): Promise<RunOutcome | null> {
    const job = await store.claimNext(slot, mode, now(), LEASE_MS);
    if (!job) return null;
    try {
      return await process(job);
    } catch (error) {
      // An unexpected break: the code only, the job goes back in line with a wait, and nothing is committed
      logger.warn('engine_error', { jobId: job.id, slot: job.slot, kind: error instanceof Error ? error.name : 'unknown' });
      const retry = job.attempts < maxAttempts;
      await store.updateJob(job.id, retry ? { status: 'queued', runAfter: new Date(now().getTime() + backoffMs(job.attempts)) } : { status: 'failed' }, ['running']);
      return { kind: retry ? 'retry' : 'failed', jobId: job.id, verdict: { kind: 'wait', reasonCode: 'engine_error', severity: null, shelf: null, retry } };
    }
  }

  /** Runs every due job of a slot, up to a limit (one worker pass). */
  async function runDue(slot: DecisionSlotId, limit = 25): Promise<RunOutcome[]> {
    const outcomes: RunOutcome[] = [];
    for (let i = 0; i < limit; i += 1) {
      const outcome = await runNext(slot);
      if (!outcome) break;
      outcomes.push(outcome);
    }
    return outcomes;
  }

  return { enqueue, requeueWaiting, repinAfterChange, runNext, runDue };
}

export type DecisionEngine = ReturnType<typeof createEngine>;
