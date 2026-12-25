import type { TestEntry } from './config';
import type { DecisionStore } from './store';
import type { CheckCalibration, RevisionRecord } from './types';
import { TEST_SETS, usesFixture, validateVoiceRoute, validateWithFallback, type Samples, type Trial } from './validation';
import type { VoiceCalibration } from './voice';
import type { AskVoice } from './voice-routes';

/**
 * Once a day each model in use is asked the made-up test set again (never a person's words). A model that would now decide one of those
 * wrongly, twice an hour apart, is left alone until a later run passes: community pages go to the other AI (engine.ts), and a Brick asks
 * the speaker (voice-service.ts). One bad run alone can be a wobble. A run that could not finish says nothing about the model, and is made
 * again in an hour.
 *
 * "Wrongly" is measured against the higher of the bar it runs at and the bar its own test needed: a super admin who lowered the bar below
 * what the test found chose that, and is not overruled by it here.
 */
const DAY_MS = 24 * 60 * 60_000;
const AGAIN_MS = 60 * 60_000;
/** A threshold has to move by more than this for a model to count as wrong: a hair of difference in how sure it says it is does not. */
const NOISE = 0.01;
const SLOTS = ['discover-check', 'voice-check'] as const;

export interface SelfTestDeps {
  store: DecisionStore;
  askVoice: AskVoice;
  book?: (entry: TestEntry) => Promise<unknown>;
  now?: () => Date;
  samples?: Samples;
}

const further = (now: number, before: number) => Math.round((now - before) * 100) / 100 > NOISE;

/** True: still right. False: it would now get one wrong. Null: the run could not finish. */
function verdictOf(revision: RevisionRecord, trial: Trial): boolean | null {
  const { report, calibration } = trial;
  if (report.tests.some((test) => !test.ok && test.name === 'test_set' && (test.code === 'passes_a_bad_one' || test.code === 'not_sure_enough'))) return false;
  const running = revision.calibration;
  if (!report.passed || !calibration || !running) return null;
  const tested = revision.validation?.tested;
  if ('sendAt' in running) return !further((calibration as VoiceCalibration).sendAt, Math.max(running.sendAt, tested?.sendAt ?? 0));
  return !further((calibration as CheckCalibration).passAt, Math.max(running.passAt, tested?.passAt ?? 0));
}

export function createSelfTest(deps: SelfTestDeps): () => Promise<void> {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const samples = deps.samples ?? TEST_SETS;

  async function check(slot: (typeof SLOTS)[number]) {
    const revisionId = (await store.getSlot(slot)).liveRevisionId;
    const revision = revisionId ? await store.getRevision(revisionId) : null;
    if (!revision) return;
    const provider = await store.getConnection(revision.providerId);
    if (!provider) return;
    const route = { slot, protocol: revision.protocol, model: revision.model, provider };
    // A model that charged more than its price allows is not paid again, by this either
    if (!usesFixture(route) && (await store.isOvercharged(revision.providerId))) return;
    const last = await store.lastSelfTest(slot, revision.id);
    const since = last ? now().getTime() - last.at.getTime() : now().getTime() - (revision.validatedAt?.getTime() ?? 0);
    if (since < (last && !last.finished ? AGAIN_MS : DAY_MS)) return;
    const record = (passed: boolean | null) => store.addEvent({ slot, revisionId: revision.id, action: 'selftest', actorId: null, evidence: { passed } });
    // Written before the run, so that nothing starts a second one while it is under way
    await record(null);
    const stillLive = async () => (await store.getSlot(slot)).liveRevisionId === revision.id;
    const trial = slot === 'voice-check'
      ? await validateVoiceRoute(revision, deps.askVoice, stillLive, samples)
      : await validateWithFallback(route, null, revision.policyVersion, undefined, stillLive, samples);
    for (const test of trial.report.tests) {
      if (test.code === 'charge_outside_ceiling') await store.markOvercharged(revision.providerId);
    }
    const spent = trial.report.measuredUsage;
    if (spent) await deps.book?.({ slot, revisionId: revision.id, connectionId: revision.providerId, actorId: 'system', calls: trial.report.score?.total ?? 1, costMicros: spent.costMicros });
    const passed = verdictOf(revision, trial);
    // The first run to find a problem is only a doubt: the model is left alone when the next one finds it too
    if (passed === false && !last?.doubt) await store.addEvent({ slot, revisionId: revision.id, action: 'selftest', actorId: null, evidence: { passed: null, doubt: true } });
    else if (passed !== null) await record(passed);
  }

  return async () => {
    for (const slot of SLOTS) {
      try {
        await check(slot);
      } catch {
        // Never the exception itself
        console.warn('[Decisions] self_test_failed', { slot });
      }
    }
  };
}
