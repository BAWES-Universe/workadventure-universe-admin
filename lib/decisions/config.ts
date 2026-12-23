import { z } from 'zod';
import { buildAdapter, hasAdapter } from '@/lib/decisions/adapters';
import { TEST_SETS, usesFixture, validateVoiceRoute, validateWithFallback, type Samples } from '@/lib/decisions/validation';
import { isFixture, parseLimit } from '@/lib/decisions/spending';
import { VOICE_CALIBRATION } from './voice';
import type { AskVoice } from './voice-routes';
import { usableVoiceRevision } from './voice-service';
import type { DecisionEngine } from '@/lib/decisions/engine';
import type { DecisionStore } from '@/lib/decisions/store';
import { DECISION_SLOTS, PROTOCOLS } from '@/lib/decisions/types';
import type { Calibration, DecisionSlotId, ProviderRef, RevisionRecord, RevisionState, Usage } from '@/lib/decisions/types';

/**
 * The settings of Universe AI "Decisions", per slot: Saved, Validating, Candidate (watching only), Live. A Candidate never
 * replaces, pauses or weakens what is live. Promote moves a validated Candidate to Live and keeps the old Live for Roll back;
 * Roll back returns to the last validated setting. Both are logged with who and when, and a promotion with its evidence.
 * There is no switch here: the way back is always Roll back, or a code change.
 */

export class DecisionConfigError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DecisionConfigError';
  }
}

const fail = (code: string, status: number, message: string): never => {
  throw new DecisionConfigError(code, status, message);
};

const id = z.string().min(1).max(100);
export const SAVE_BODY = z
  .object({
    providerId: id,
    calibration: VOICE_CALIBRATION.optional(),
    protocol: z.enum(PROTOCOLS),
    model: z.string().trim().min(1).max(200),
    policyVersion: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9_.-]+$/),
    fallback: z.object({ providerId: id, protocol: z.enum(PROTOCOLS), model: z.string().trim().min(1).max(200) }).strict().nullable().optional(),
  })
  .strict();
export type SaveBody = z.infer<typeof SAVE_BODY>;

/** Use: `revisionId` is the model being tried that the person looked at; a promote of any other one is refused. The test result is the evidence. */
export const PROMOTE_BODY = z.object({ evidence: z.string().trim().max(500).optional(), revisionId: z.string().min(1).max(100) }).strict();

/** The version of the questions and rules the checks send (ask.ts). Changing them there changes this, and a model is tried again. */
export const POLICY_VERSION = 'p1';
/** How sure an answer must be, in hundredths: the least that still leaves a gap between yes and no, and the most a test can ask for. */
export const SURE_RANGE = { min: 0.51, max: 0.99 };

/** A setting that has been Validating longer than this is taken to have died with its request. Longer than the slowest route test (two probes, two routes, 20 s each). */
export const VALIDATION_LEASE_MS = 5 * 60_000;

const STATE_LABEL: Record<RevisionState, string> = { saved: 'Saved', validating: 'Validating', candidate: 'Candidate · Watching only', live: 'Live', retired: 'Replaced' };

const expired = (revision: RevisionRecord) =>
  revision.state === 'validating' && revision.validatingSince !== null && Date.now() - revision.validatingSince.getTime() > VALIDATION_LEASE_MS;

export interface RevisionView {
  measuredUsage: Usage | null;
  retryValidation: boolean;
  id: string;
  number: number;
  state: RevisionState;
  label: string;
  providerId: string;
  protocol: RevisionRecord['protocol'];
  model: string;
  policyVersion: string;
  fallback: RevisionRecord['fallback'];
  calibration?: RevisionRecord['calibration'];
  capabilities: RevisionRecord['capabilities'];
  validation: RevisionRecord['validation'];
  validatedAt: string | null;
  createdAt: string;
}

const toView = (revision: RevisionRecord): RevisionView => ({
  measuredUsage: revision.validation?.measuredUsage ?? null,
  retryValidation: expired(revision),
  id: revision.id,
  number: revision.number,
  state: revision.state,
  label: STATE_LABEL[revision.state],
  providerId: revision.providerId,
  protocol: revision.protocol,
  model: revision.model,
  policyVersion: revision.policyVersion,
  fallback: revision.fallback,
  calibration: revision.calibration ?? null,
  capabilities: revision.capabilities,
  validation: revision.validation,
  validatedAt: revision.validatedAt?.toISOString() ?? null,
  createdAt: revision.createdAt.toISOString(),
});

export interface SlotView {
  slot: DecisionSlotId;
  /** True when no route is live: nothing is approved automatically and every version waits as Checking. */
  chooseProvider: boolean;
  live: RevisionView | null;
  candidate: RevisionView | null;
  /** The candidate may also see real published items (Discover and picture only). */
  watching: boolean;
  /** The model in use once charged more than its price allows, so it is not asked any more. */
  overcharged: boolean;
  /** Where Roll back would go, if anywhere. */
  rollbackTo: RevisionView | null;
  revisions: RevisionView[];
  events: Array<{ id: string; action: string; revisionId: string | null; actorId: string | null; createdAt: string; evidence: unknown }>;
  /** What this job has spent on real checks, and the typed number of paid retries (null: nothing typed, the standard one). */
  spend: { spentMicros: number; paidRejectRetries: number | null };
}

/** The most that a retry count can be: the column's own width. It is not a recommendation. */
export const MAX_RETRY_FIELD = 2_147_483_647;
export const LIMITS_BODY = z.object({
  paidRejectRetries: z.union([z.number().int().min(0).max(MAX_RETRY_FIELD), z.null()]),
}).strict();
export type LimitsBody = z.infer<typeof LIMITS_BODY>;

/** One finished test, for the books: what it cost and who ran it. Never content. */
export interface TestEntry {
  slot: DecisionSlotId;
  revisionId: string;
  connectionId: string;
  actorId: string;
  calls: number;
  costMicros: number | null;
}

export function createConfigService(deps: {
  store: DecisionStore;
  engine: Pick<DecisionEngine, 'repinAfterChange'>;
  routeTimeoutMs?: number;
  askVoice?: AskVoice;
  /** The made-up items a model is tried on. */
  samples?: Samples;
  book?: (entry: TestEntry) => Promise<unknown>;
}) {
  const { store, engine } = deps;
  const samples = deps.samples ?? TEST_SETS;

  function hasRoute(slot: DecisionSlotId, revision: RevisionRecord) {
    if (revision.slot !== slot) return false;
    if (slot === 'voice-check') return !!deps.askVoice && usableVoiceRevision(revision);
    return hasAdapter(revision.protocol) && (!revision.fallback || hasAdapter(revision.fallback.protocol));
  }

  /**
   * Puts jobs behind the route that is live now. The change itself is already saved, so a failure here must not turn it into an error:
   * every worker pass puts waiting jobs behind the live route again (engine.runDue), so nothing is left waiting for good.
   */
  async function repin(slot: DecisionSlotId, change: Parameters<DecisionEngine['repinAfterChange']>[1]): Promise<void> {
    if (slot === 'voice-check') return;
    try {
      await engine.repinAfterChange(slot, change);
    } catch {
      console.warn('[Decisions] repin_failed', { slot });
    }
  }

  const VIEW_READ_TRIES = 3;
  const POINTERS = ['liveRevisionId', 'candidateRevisionId', 'previousLiveRevisionId'] as const;

  async function view(slot: DecisionSlotId): Promise<SlotView> {
    // The pointers and the states of the settings are read as one picture: the pointers (and the generation that counts every change of them) are read
    // before and after the states, and if a promote, a roll back or a new Candidate moved them in between, the whole read is made again. After a few tries it says so rather than show a mix of before and after.
    let record = await store.getSlot(slot);
    let revisions: RevisionRecord[] = [];
    let steady = false;
    for (let attempt = 0; attempt < VIEW_READ_TRIES && !steady; attempt += 1) {
      if (attempt > 0) record = await store.getSlot(slot);
      revisions = await store.listRevisions(slot);
      const after = await store.getSlot(slot);
      // The pointers AND the slot's generation: a change and its undoing in between (a Candidate replaced and then validated again) leaves the
      // pointers as they were but not the generation, so the states read in between cannot pass as one picture
      steady = after.generation === record.generation && POINTERS.every((key) => after[key] === record[key]);
    }
    if (!steady) return fail('view_unsteady', 409, 'The settings were changing while they were read. Look again (a change you just made is saved).');
    const rows = revisions.map(toView);
    const byId = new Map(rows.map((revision) => [revision.id, revision]));
    const pick = (revisionId: string | null) => revisionId ? byId.get(revisionId) ?? null : null;
    const overchargedIn = async (live: RevisionView | null) =>
      !!live && ((await store.isOvercharged(live.providerId)) || (!!live.fallback && (await store.isOvercharged(live.fallback.providerId))));
    const events = await store.listEvents(slot, 20);
    const spend = await store.getSpend(slot);
    return {
      slot,
      chooseProvider: !record.liveRevisionId,
      live: pick(record.liveRevisionId),
      candidate: pick(record.candidateRevisionId),
      watching: !!record.candidateRevisionId && record.watchRevisionId === record.candidateRevisionId,
      overcharged: await overchargedIn(pick(record.liveRevisionId)),
      rollbackTo: pick(record.previousLiveRevisionId),
      revisions: rows,
      spend: { spentMicros: spend.committedMicros, paidRejectRetries: spend.paidRejectRetries },
      events: events.map((event) => ({ id: event.id, action: event.action, revisionId: event.revisionId, actorId: event.actorId, createdAt: event.createdAt.toISOString(), evidence: event.evidence ?? null })),
    };
  }

  async function views(): Promise<SlotView[]> {
    return Promise.all(DECISION_SLOTS.map((slot) => view(slot)));
  }

  /** A route may only name a connected decision model: never a Brick's key, a person's key, a wallet or the chat default. */
  async function requireProvider(providerId: string): Promise<ProviderRef> {
    const provider = await store.getConnection(providerId);
    return provider ?? fail('provider_not_allowed', 400, 'Choose a connected decision model.');
  }

  async function save(slot: DecisionSlotId, body: SaveBody, actorId: string): Promise<RevisionRecord> {
    if (slot === 'voice-check') {
      // Its thresholds come from the test; any given here must still be well formed
      if (body.fallback || (body.calibration !== undefined && !VOICE_CALIBRATION.safeParse(body.calibration).success)) {
        return fail('invalid_voice_route', 400, 'The voice check uses one model.');
      }
    } else if (body.calibration !== undefined) {
      return fail('invalid_calibration', 400, 'Only a voice route accepts this calibration.');
    }
    await requireProvider(body.providerId);
    if (body.fallback) await requireProvider(body.fallback.providerId);
    return store.transaction(async (tx) => {
      const revision = await tx.createRevision({
        slot,
        providerId: body.providerId,
        protocol: body.protocol,
        model: body.model,
        policyVersion: body.policyVersion,
        fallback: body.fallback ?? null,
        ...(slot === 'voice-check' && { calibration: body.calibration }),
        createdById: actorId,
      });
      await tx.addEvent({ slot, revisionId: revision.id, action: 'save', actorId });
      return revision;
    });
  }

  // A promoted or restored route must still be the exact platform route that passed its probes.
  async function routesUnchanged(revision: RevisionRecord, tx: DecisionStore): Promise<boolean> {
    for (const route of [revision, revision.fallback]) {
      if (!route) continue;
      const provider = await tx.getConnection(route.providerId);
      if (!provider) return false;
      const adapter = buildAdapter({ provider, model: route.model, protocol: route.protocol });
      if (!adapter) return false;
      if (isFixture(adapter)) continue;
      const { isProviderAdapter, verifiedProviderRoute } = await import('@/lib/decisions/provider');
      if (!isProviderAdapter(adapter)) return false;
      const info = await adapter.prepare().catch(() => null);
      if (!info || !verifiedProviderRoute(revision.validation, info.fingerprint, route === revision.fallback)) return false;
    }
    return true;
  }

  /** Runs the route tests. A setting that passes becomes the Candidate (and watches); one that fails stays Saved with the report. */
  async function validate(slot: DecisionSlotId, revisionId: string, actorId: string, spendingLimit?: string): Promise<RevisionRecord> {
    const revision = await store.getRevision(revisionId);
    if (!revision || revision.slot !== slot) return fail('not_found', 404, 'That setting is not there.');
    // A setting stuck in Validating (a request that died) is taken again after a few minutes
    const stuck = expired(revision);
    if (revision.state !== 'saved' && !stuck) return fail('not_saved', 409, revision.state === 'validating' ? 'That setting is already being validated.' : 'Only a Saved setting can be validated.');
    const limit = parseLimit(spendingLimit);
    // Refuse before taking the lease. An unknown adapter still follows the existing
    // 'no_adapter' diagnostic path and cannot dispatch a request.
    if (limit === null && slot === 'voice-check') return fail('spending_limit_required', 400, 'Enter a spending limit for this validation.');
    if (limit === null) {
      for (const route of [revision, revision.fallback]) {
        if (!route || !hasAdapter(route.protocol)) continue;
        const provider = await store.getConnection(route.providerId);
        if (provider && !usesFixture({ slot, protocol: route.protocol, model: route.model, provider })) {
          return fail('spending_limit_required', 400, 'Enter a spending limit for this validation.');
        }
      }
    }
    // Taking over a stuck setting is compare-and-set on the stamp it was last taken with, so two admins cannot both take it over
    const startedAt = new Date();
    if (!(await store.updateRevision(revision.id, { state: 'validating', validatingSince: startedAt }, stuck ? 'validating' : 'saved', stuck ? revision.validatingSince : undefined))) return fail('not_saved', 409, 'That setting is already being validated.');
    try {
      return await finishValidation(slot, revision, actorId, startedAt, limit);
    } catch (error) {
      // Whatever went wrong, the setting goes back to Saved so it can be validated again, never left in Validating (only if it is still this run's)
      await store.updateRevision(revision.id, { state: 'saved', validatingSince: null }, 'validating', startedAt).catch(() => false);
      throw error;
    }
  }

  async function finishValidation(slot: DecisionSlotId, revision: RevisionRecord, actorId: string, startedAt: Date, limit: number | null): Promise<RevisionRecord> {
    const main = await requireProvider(revision.providerId).catch(() => null);
    const second = revision.fallback ? await store.getConnection(revision.fallback.providerId) : null;
    const stillOwnsRun = async () => {
      const current = await store.getRevision(revision.id);
      return current?.state === 'validating' && current.validatingSince?.getTime() === startedAt.getTime() && !expired(current);
    };
    let outcome: Awaited<ReturnType<typeof validateWithFallback>>;
    const failed = (name: string, code: string) => ({ report: { passed: false, at: new Date().toISOString(), tests: [{ name, ok: false, code }] }, capabilities: null, calibration: null });
    try {
      // A model that charged more than its price allows is not paid again, by a test either
      let overcharged = false;
      for (const [route, provider] of [[revision, main], [revision.fallback, second]] as const) {
        if (route && provider && !usesFixture({ slot, protocol: route.protocol, model: route.model, provider })) overcharged ||= await store.isOvercharged(route.providerId);
      }
      if (!main || (revision.fallback && !second)) {
        outcome = failed('provider', 'provider_unavailable');
      } else if (overcharged) {
        outcome = failed('provider', 'overcharged');
      } else if (slot === 'voice-check') {
        outcome = await validateVoiceRoute(revision, deps.askVoice ?? (async () => 'unavailable' as const), limit, stillOwnsRun, samples);
      } else {
        outcome = await validateWithFallback(
          { slot, protocol: revision.protocol, model: revision.model, provider: main },
          revision.fallback && second ? { slot, protocol: revision.fallback.protocol, model: revision.fallback.model, provider: second } : null,
          revision.policyVersion,
          deps.routeTimeoutMs,
          limit,
          stillOwnsRun,
          samples,
        );
      }
    } catch {
      outcome = failed('validation', 'validation_error');
    }
    // One that does so during a test is stopped everywhere it is used
    for (const test of outcome.report.tests) {
      if (test.code !== 'charge_outside_ceiling') continue;
      const connectionId = test.name.startsWith('fallback_') && revision.fallback ? revision.fallback.providerId : revision.providerId;
      await store.markOvercharged(connectionId).catch(() => console.warn('[Decisions] overcharge_not_recorded', { slot }));
    }
    const spent = outcome.report.measuredUsage;
    if (spent) {
      // The books are a record of what a test cost: a failure to write them never turns the test into an error
      await deps.book?.({ slot, revisionId: revision.id, connectionId: revision.providerId, actorId, calls: outcome.report.score?.total ?? 1, costMicros: spent.costMicros })?.catch(() => console.warn('[Decisions] test_not_booked', { slot }));
    }
    const result = await store.transaction(async (tx) => {
      if (!outcome.report.passed) {
        if (!(await tx.updateRevision(revision.id, { state: 'saved', validation: outcome.report, capabilities: outcome.capabilities, validatedAt: null, validatingSince: null }, 'validating', startedAt))) return fail('changed', 409, 'That setting was taken over by another validation. Try again.');
        await tx.addEvent({ slot, revisionId: revision.id, action: 'validate_failed', actorId, evidence: outcome.report });
        return { revision: (await tx.getRevision(revision.id)) as RevisionRecord, replacedCandidate: null as string | null };
      }
      const before = await tx.getSlot(slot);
      if (!(await tx.updateRevision(revision.id, { state: 'candidate', validation: outcome.report, capabilities: outcome.capabilities, ...(outcome.calibration && { calibration: outcome.calibration }), validatedAt: new Date(), validatingSince: null }, 'validating', startedAt))) return fail('changed', 409, 'That setting was taken over by another validation. Try again.');
      // A new Candidate replaces the old one only; the live setting is untouched. Real items are not its to see until someone says so
      if (!(await tx.setSlot(slot, { candidateRevisionId: revision.id, watchRevisionId: null }, { candidateRevisionId: before.candidateRevisionId }))) return fail('changed', 409, 'The settings changed while this was validating. Try again.');
      if (before.candidateRevisionId && before.candidateRevisionId !== revision.id) await tx.updateRevision(before.candidateRevisionId, { state: 'saved' }, 'candidate');
      await tx.addEvent({ slot, revisionId: revision.id, action: 'candidate', actorId, evidence: outcome.report });
      return { revision: (await tx.getRevision(revision.id)) as RevisionRecord, replacedCandidate: before.candidateRevisionId };
    });
    if (result.replacedCandidate) await repin(slot, { replacedCandidate: result.replacedCandidate });
    return result.revision;
  }

  /** Stop trying: the live setting stays as it is, and the model tried goes back to Saved. */
  async function stop(slot: DecisionSlotId, revisionId: string, actorId: string): Promise<SlotView> {
    await store.transaction(async (tx) => {
      const record = await tx.getSlot(slot);
      if (record.candidateRevisionId !== revisionId) return fail('candidate_changed', 409, 'The model being tried changed. Look again.');
      if (!(await tx.setSlot(slot, { candidateRevisionId: null, watchRevisionId: null }, { candidateRevisionId: revisionId }))) return fail('changed', 409, 'The settings changed. Look again.');
      await tx.updateRevision(revisionId, { state: 'saved' }, 'candidate');
      await tx.addEvent({ slot, revisionId, action: 'stop', actorId });
    });
    await repin(slot, { replacedCandidate: revisionId });
    return view(slot);
  }

  /** The second yes: this very model being tried may now also see real published items. Never the voice check: live words stay out. */
  async function watch(slot: DecisionSlotId, revisionId: string, actorId: string): Promise<SlotView> {
    if (slot === 'voice-check') return fail('voice_never_watches', 400, 'A model being tried never gets live words.');
    await store.transaction(async (tx) => {
      const record = await tx.getSlot(slot);
      if (record.candidateRevisionId !== revisionId) return fail('candidate_changed', 409, 'The model being tried changed. Look again.');
      if (!(await tx.setSlot(slot, { watchRevisionId: revisionId }, { candidateRevisionId: revisionId }))) return fail('changed', 409, 'The settings changed. Look again.');
      await tx.addEvent({ slot, revisionId, action: 'watch', actorId });
    });
    return view(slot);
  }

  /**
   * How sure the live model must be, typed by a super admin. It is saved as a new setting beside the old one, so Go back
   * returns to what the test had set.
   */
  async function setSure(slot: DecisionSlotId, revisionId: string, sure: number, actorId: string): Promise<SlotView> {
    if (!(sure >= SURE_RANGE.min && sure <= SURE_RANGE.max)) return fail('invalid_sure', 400, 'Choose a value between 51 and 99.');
    const replaced = await store.transaction(async (tx) => {
      const record = await tx.getSlot(slot);
      if (record.liveRevisionId !== revisionId) return fail('changed', 409, 'The model in use changed. Look again.');
      const live = await tx.getRevision(revisionId);
      if (!live?.calibration || !live.validation?.passed) return fail('not_validated', 409, 'Try the model first.');
      const calibration: Calibration = 'passAt' in live.calibration
        ? { ...live.calibration, passAt: sure }
        : { ...live.calibration, clearAt: Math.round((1 - sure) * 100) / 100, sendAt: sure };
      const next = await tx.createRevision({ slot, providerId: live.providerId, protocol: live.protocol, model: live.model, policyVersion: live.policyVersion, fallback: live.fallback, calibration, createdById: actorId });
      if (!(await tx.updateRevision(next.id, { state: 'live', validation: live.validation, capabilities: live.capabilities, validatedAt: live.validatedAt }, 'saved'))
        || !(await tx.updateRevision(live.id, { state: 'retired' }, 'live'))
        || !(await tx.setSlot(slot, { liveRevisionId: next.id, previousLiveRevisionId: live.id }, { liveRevisionId: live.id }))) return fail('changed', 409, 'The settings changed. Look again.');
      await tx.addEvent({ slot, revisionId: next.id, action: 'sure', actorId, evidence: { from: live.calibration, to: calibration } });
      return live.id;
    });
    await repin(slot, { replacedLive: replaced });
    return view(slot);
  }

  /** The validated Candidate becomes Live; what was Live is kept for Roll back. Needs its validation to have passed and a line of evidence.
   *  `expectedRevisionId` is the Candidate the person reviewed when they wrote the evidence: if another admin replaced the Candidate in between, this fails with
   *  `candidate_changed` rather than make a different revision Live under the first person's note. The API always passes it; it is optional here only for callers that
   *  just saved the Candidate themselves. */
  async function promote(slot: DecisionSlotId, evidence: string, actorId: string, expectedRevisionId?: string): Promise<SlotView> {
    const changed = await store.transaction(async (tx) => {
      const record = await tx.getSlot(slot);
      if (!record.candidateRevisionId) return fail('no_candidate', 409, 'There is no Candidate to promote.');
      if (expectedRevisionId !== undefined && record.candidateRevisionId !== expectedRevisionId) return fail('candidate_changed', 409, 'The Candidate was replaced after you looked. Look at the new one and promote again.');
      const candidate = await tx.getRevision(record.candidateRevisionId);
      if (!candidate || candidate.state !== 'candidate' || !candidate.validation?.passed) return fail('not_validated', 409, 'Only a Candidate that passed its route tests can go Live.');
      // Nobody is asked to write the evidence: the test result is it
      const score = candidate.validation.score;
      const note = evidence.trim() || (score ? `Test set: ${score.right} of ${score.total} right.` : '');
      if (!note) return fail('evidence_required', 400, 'Describe the evidence for this promotion.');
      if (!hasRoute(slot, candidate)) return fail('no_adapter', 409, 'This server cannot speak that route yet.');
      if (slot !== 'voice-check' && !(await routesUnchanged(candidate, tx))) return fail('route_changed', 409, 'The route changed. Validate the new setting first.');
      const moved = await tx.setSlot(
        slot,
        { liveRevisionId: candidate.id, candidateRevisionId: null, watchRevisionId: null, previousLiveRevisionId: record.liveRevisionId },
        { liveRevisionId: record.liveRevisionId, candidateRevisionId: candidate.id },
      );
      if (!moved) return fail('changed', 409, 'The settings changed. Look again and promote again.');
      if (!(await tx.updateRevision(candidate.id, { state: 'live' }, 'candidate')) || (record.liveRevisionId && !(await tx.updateRevision(record.liveRevisionId, { state: 'retired' }, 'live')))) return fail('changed', 409, 'The settings changed. Look again and promote again.');
      await tx.addEvent({ slot, revisionId: candidate.id, action: 'promote', actorId, evidence: { note, reviewedRevisionId: candidate.id, validation: candidate.validation, replaced: record.liveRevisionId } });
      return { replacedLive: record.liveRevisionId, promoted: candidate.id };
    });
    // The watching jobs of the Candidate that just went live have nothing left to watch
    await repin(slot, { replacedLive: changed.replacedLive, replacedCandidate: changed.promoted });
    return view(slot);
  }

  /** Back to the last validated setting. What was live is kept as Replaced, and jobs move to the setting that is live again. */
  async function rollback(slot: DecisionSlotId, note: string | null, actorId: string, expectedRevisionId?: string): Promise<SlotView> {
    const changed = await store.transaction(async (tx) => {
      const record = await tx.getSlot(slot);
      if (!record.liveRevisionId || !record.previousLiveRevisionId) return fail('nothing_to_roll_back_to', 409, 'There is no earlier validated setting to go back to.');
      if (expectedRevisionId !== undefined && expectedRevisionId !== record.previousLiveRevisionId) return fail('rollback_changed', 409, 'The previous setting changed. Look again before rolling back.');
      const previous = await tx.getRevision(record.previousLiveRevisionId);
      if (!previous || previous.state !== 'retired' || !previous.validation?.passed || !hasRoute(slot, previous)) return fail('not_restorable', 409, 'The earlier setting can no longer be used.');
      if (slot !== 'voice-check' && !(await routesUnchanged(previous, tx))) return fail('route_changed', 409, 'The previous route changed. Validate the new setting first.');
      const moved = await tx.setSlot(slot, { liveRevisionId: previous.id, previousLiveRevisionId: null }, { liveRevisionId: record.liveRevisionId, previousLiveRevisionId: previous.id });
      if (!moved) return fail('changed', 409, 'The settings changed. Look again and roll back again.');
      // Both states move with the pointers, or nothing does (the transaction is undone)
      if (!(await tx.updateRevision(record.liveRevisionId, { state: 'retired' }, 'live')) || !(await tx.updateRevision(previous.id, { state: 'live' }, 'retired'))) return fail('changed', 409, 'The settings changed. Look again and roll back again.');
      await tx.addEvent({ slot, revisionId: previous.id, action: 'rollback', actorId, evidence: { note, from: record.liveRevisionId } });
      return { replacedLive: record.liveRevisionId, promoted: null };
    });
    await repin(slot, { replacedLive: changed.replacedLive });
    return view(slot);
  }

  /** The number of paid retries after a rejected answer. Empty goes back to the standard one. The change is logged with who made it. */
  async function setLimits(slot: DecisionSlotId, body: LimitsBody, actorId: string): Promise<SlotView> {
    await store.transaction(async (tx) => {
      await tx.setSpend(slot, { paidRejectRetries: body.paidRejectRetries });
      await tx.addEvent({ slot, revisionId: null, action: 'limits', actorId, evidence: { paidRejectRetries: body.paidRejectRetries } });
    });
    return view(slot);
  }

  /** The monthly amount all jobs share. Empty means no paid check is made; an amount below what was spent only means it is reached. */
  async function setMonth(amount: string | null, actorId: string): Promise<void> {
    const limitMicros = amount === null ? null : parseLimit(amount);
    if (amount !== null && limitMicros === null) fail('invalid_limit', 400, 'Type the amount in US dollars, with at most six decimals.');
    await store.transaction(async (tx) => {
      await tx.setMonthLimit(limitMicros);
      for (const slot of DECISION_SLOTS) await tx.addEvent({ slot, revisionId: null, action: 'month', actorId, evidence: { limitMicros } });
    });
  }

  return { view, views, save, validate, promote, rollback, setLimits, setMonth, stop, watch, setSure };
}

export type DecisionConfigService = ReturnType<typeof createConfigService>;
