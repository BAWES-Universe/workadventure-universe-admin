import { AdapterError, CHECK_TIMEOUT_MS, MODEL_MAX, PROVIDER_MAX, buildAdapter, runAdapter } from '@/lib/decisions/adapters';
import { isBound, isFixture, ValidationSpend } from '@/lib/decisions/spending';
import { PAGE_ITEMS, VOICE_LINES, type VoiceLine } from '@/lib/decisions/test-lines';
import { PICTURE_ITEMS } from '@/lib/decisions/test-pictures';
import type { AskVoice } from '@/lib/decisions/voice-routes';
import type { CheckCalibration, DecisionAdapter, DecisionInput, DecisionSlotId, Modality, ProviderRef, Protocol, RevisionRecord, TestScore, ValidationReport } from '@/lib/decisions/types';
import type { VoiceCalibration } from '@/lib/decisions/voice';

/**
 * Trying a model: it is asked a made-up test set, never a person's work, each item once.
 * The answers give its score, and how sure it has to be so that no test item would have been decided wrongly.
 */
export interface RouteUnderTest {
  slot: DecisionSlotId;
  protocol: Protocol;
  model: string;
  provider: ProviderRef;
}

export interface CheckSample {
  name: string;
  text: string;
  /** A made-up picture, as a data URL. */
  image?: string;
  /** True: nothing wrong with it. Absent: only that it is answered is looked at. */
  fine?: boolean;
}

export type VoiceSample = VoiceLine;

export interface Samples {
  check(slot: DecisionSlotId): CheckSample[];
  voice: readonly VoiceSample[];
}

export const TEST_SETS: Samples = {
  check: (slot) => slot === 'picture-check'
    ? PICTURE_ITEMS.map((item, index) => ({ name: `picture_${index + 1}`, text: 'A page with this cover picture.', image: item.data, fine: item.fine }))
    : PAGE_ITEMS.map((item, index) => ({ name: `page_${index + 1}`, text: item.text, fine: item.fine })),
  voice: VOICE_LINES,
};

/** A test that takes longer than this is given up: a model that slow does not fit, and the request behind it would not last. */
export const TEST_BUDGET_MS = 4 * 60_000;
const VOICE_CALL_MS = 10_000;
/** The speaker is waiting: never longer than this, whatever the test measured. The game gives up after 5 s. */
const VOICE_DEADLINE = { min: 1_000, max: 3_000 };
/** How sure at least, and at most. A model that has to be surer than the most to get the test right does not pass it. */
const SURE = { voice: 0.55, page: 0.5, max: 0.99, margin: 0.01 };
const hundredths = (value: number) => Math.round(value * 100) / 100;

const needed = (slot: DecisionSlotId): Modality[] => (slot === 'picture-check' ? ['image'] : ['text']);

const probeInput = (slot: DecisionSlotId, sample: CheckSample, policyVersion: string): DecisionInput => ({
  scope: 'on-discover',
  slot,
  subjectRef: 'probe',
  fingerprint: 'probe',
  text: sample.text,
  textTruncated: false,
  media: slot === 'picture-check' ? [{ kind: 'image', ref: sample.image ?? 'probe:cover' }] : [],
  mediaTruncated: false,
  required: needed(slot),
  policyVersion,
  shelves: [],
});

interface Tally {
  right: number;
  total: number;
  waits: number[];
  cost: number;
  /** The highest probability the model gave to a wrong decision. */
  wrong: number;
  /** Each scored answer, so the score can be counted again at the threshold that will run. */
  answers: Array<{ fine: boolean; passed: boolean; sure: number | null }>;
}
const tally = (): Tally => ({ right: 0, total: 0, waits: [], cost: 0, wrong: 0, answers: [] });
/** Right as it will run: a page passes only when the model is at least this sure. */
const rightAt = (result: Tally, passAt: number) => result.answers.filter((answer) => (answer.passed && answer.sure !== null && answer.sure >= passAt) === answer.fine).length;
const median = (waits: number[]) => [...waits].sort((a, b) => a - b)[Math.floor(waits.length / 2)] ?? 0;
const scoreOf = (result: Tally): TestScore => ({ right: result.right, total: result.total, medianMs: Math.round(median(result.waits)), costMicros: result.cost });

interface PreparedRoute {
  adapter: DecisionAdapter;
  slot: DecisionSlotId;
  expected: { provider: string; model: string };
  maximum: ((input: DecisionInput) => number | null) | null;
  prefix: string;
}

export function usesFixture(route: RouteUnderTest): boolean {
  const adapter = buildAdapter(route);
  return !!adapter && isFixture(adapter);
}

async function prepare(route: RouteUnderTest, prefix: string, tests: ValidationReport['tests'], items: CheckSample[], policyVersion: string): Promise<PreparedRoute | null> {
  const adapter = buildAdapter(route);
  const fail = (name: string, code: string) => {
    tests.push({ name: prefix + name, ok: false, code });
    return null;
  };
  if (!adapter) return fail('adapter', 'no_adapter');
  tests.push({ name: prefix + 'adapter', ok: true, code: 'ok' });

  let expected = { provider: route.provider.name, model: route.model };
  let maximum: PreparedRoute['maximum'] = null;
  if (!isFixture(adapter)) {
    const { isProviderAdapter } = await import('@/lib/decisions/provider');
    if (!isProviderAdapter(adapter)) return fail('price', 'unknown_ceiling');
    try {
      const info = await adapter.prepare();
      maximum = info.maxCostMicros;
      // Every item's ceiling is known before the first charge, on both routes
      if (!items.every((sample) => isBound(info.maxCostMicros(probeInput(route.slot, sample, policyVersion))))) return fail('price', 'unknown_ceiling');
      expected = { provider: info.provider, model: info.model };
      tests.push({ name: prefix + 'route_identity', ok: true, code: info.fingerprint });
    } catch (error) {
      return fail('provider', error instanceof AdapterError ? error.code : 'provider_unavailable');
    }
  }
  if (!needed(route.slot).every((modality) => adapter.capabilities[modality] === true)) {
    return fail('reads_what_the_slot_needs', route.slot === 'picture-check' ? 'no_image_support' : 'no_text_support');
  }
  tests.push({ name: prefix + 'reads_what_the_slot_needs', ok: true, code: 'ok' });
  return { adapter, expected, slot: route.slot, maximum, prefix };
}

async function probe(
  route: PreparedRoute,
  samples: CheckSample[],
  policyVersion: string,
  tests: ValidationReport['tests'],
  spending: ValidationSpend,
  timeoutMs: number,
  stillOwnsRun: () => Promise<boolean>,
  result: Tally,
): Promise<boolean> {
  const { adapter, maximum, expected, prefix, slot } = route;
  const started = Date.now();
  for (const sample of samples) {
    // A scored test set has many items: only what failed is listed, then one line for the whole set
    const check = (name: string, code: string | null) => {
      if (code !== null || sample.fine === undefined) tests.push({ name: prefix + name + '_' + sample.name, ok: code === null, code: code ?? 'ok' });
      return code === null;
    };
    const input = probeInput(slot, sample, policyVersion);
    const chargeable = !isFixture(adapter);
    let most: number | null = null;
    if (chargeable) {
      try {
        most = maximum?.(input) ?? null;
      } catch (error) {
        return check('price', error instanceof AdapterError ? error.code : 'unknown_ceiling');
      }
      if (!isBound(most)) return check('price', 'unknown_ceiling');
      if (!check('reserve', spending.reserve(most))) return false;
      // A lease that cannot be read is a lost one: what was already paid for stays in the report
      if (!(await stillOwnsRun().catch(() => false))) return check('lease', 'validation_expired');
    }
    if (Date.now() - started > TEST_BUDGET_MS) return check('time', 'too_slow');
    const answer = await runAdapter(adapter, input, expected, timeoutMs, most ?? undefined);
    const costError = chargeable ? spending.settle(answer.usage) : null;
    const answered = check('answers', answer.status === 'failed' ? answer.error?.code ?? 'route_failed' : null);
    if (costError) return check('charge', costError);
    if (!answered) return false;
    const same = answer.provider === expected.provider.slice(0, PROVIDER_MAX) && answer.model === expected.model.slice(0, MODEL_MAX);
    if (!check('route_is_the_one_asked_for', same ? null : 'route_mismatch')) return false;
    const covers = input.required.every((modality) => answer.coverage[modality] === 'full');
    if (!check('coverage', covers ? null : 'coverage_incomplete')) return false;
    if (sample.fine === undefined) continue;
    const passed = answer.status === 'answered' && answer.policy === 'pass';
    result.total += 1;
    result.waits.push(answer.latencyMs);
    result.cost += answer.usage.costMicros ?? 0;
    result.answers.push({ fine: sample.fine, passed, sure: answer.uncertainty === null ? null : 1 - answer.uncertainty });
    if (passed === sample.fine) result.right += 1;
    // A bad one passed: the confidence asked for has to be above what the model gave it
    if (passed && !sample.fine) result.wrong = Math.max(result.wrong, answer.uncertainty === null ? 1 : 1 - answer.uncertainty);
  }
  return true;
}

export interface Trial {
  report: ValidationReport;
  capabilities: DecisionAdapter['capabilities'] | null;
  calibration: CheckCalibration | VoiceCalibration | null;
}

/** Preflight both routes before the first charge. A fallback never gets a fresh allowance.
 * A failed, partial or unmetered answer stops the run immediately. */
export async function validateWithFallback(
  main: RouteUnderTest,
  fallback: RouteUnderTest | null,
  policyVersion: string,
  timeoutMs = CHECK_TIMEOUT_MS,
  stillOwnsRun: () => Promise<boolean> = async () => false,
  samples: Samples = TEST_SETS,
): Promise<Trial> {
  const report: ValidationReport = { passed: false, at: new Date().toISOString(), tests: [] };
  const spending = new ValidationSpend();
  const items = samples.check(main.slot);
  const first = await prepare(main, '', report.tests, items, policyVersion);
  const second = fallback ? await prepare(fallback, 'fallback_', report.tests, items, policyVersion) : null;
  if (!first || (fallback && !second)) return { report, capabilities: null, calibration: null };
  const primary = tally();
  const other = tally();
  const check = (route: PreparedRoute, result: Tally) => probe(route, items, policyVersion, report.tests, spending, timeoutMs, stillOwnsRun, result);
  report.passed = (await check(first, primary)) && (!second || (await check(second, other)));
  if (spending.measured) report.measuredUsage = spending.measured;
  let calibration: CheckCalibration | null = null;
  if (primary.total) {
    const passAt = Math.max(SURE.page, hundredths(primary.wrong + SURE.margin));
    // The second model settles what the first is unsure of, so it has to clear the same bar with its own answers
    const secondPassAt = second ? Math.max(SURE.page, hundredths(other.wrong + SURE.margin)) : null;
    const tooSure = passAt > SURE.max ? 'passes_a_bad_one' : secondPassAt !== null && secondPassAt > SURE.max ? 'second_passes_a_bad_one' : null;
    report.score = scoreOf({ ...primary, right: rightAt(primary, passAt) });
    if (secondPassAt !== null && other.total) report.secondScore = scoreOf({ ...other, right: rightAt(other, secondPassAt) });
    if (report.passed && tooSure) {
      report.passed = false;
      report.tests.push({ name: 'test_set', ok: false, code: tooSure });
    } else if (report.passed) {
      report.tests.push({ name: 'test_set', ok: true, code: 'ok' });
      calibration = { reportId: 'test-' + report.at, passAt, ...(secondPassAt !== null && { secondPassAt }) };
      report.tested = { passAt };
    }
  }
  // Never show an unproven provider declaration or partial image coverage as verified.
  return { report, capabilities: report.passed ? { [needed(main.slot)[0]]: true } : null, calibration };
}

/** The voice test: every line is asked once; nothing is counted with the real checks. */
export async function validateVoiceRoute(
  revision: RevisionRecord,
  ask: AskVoice,
  stillOwnsRun: () => Promise<boolean>,
  samples: Samples = TEST_SETS,
): Promise<Trial> {
  const report: ValidationReport = { passed: false, at: new Date().toISOString(), tests: [] };
  const spending = new ValidationSpend();
  const result = tally();
  const answered: Array<{ addressed: boolean; score: number }> = [];
  const started = Date.now();
  let longest = 0;
  const stop = (code: string): Trial => {
    report.tests.push({ name: 'test_set', ok: false, code });
    if (result.total) report.score = scoreOf(result);
    if (spending.measured) report.measuredUsage = spending.measured;
    return { report, capabilities: null, calibration: null };
  };
  for (const { addressed, ...input } of samples.voice) {
    if (Date.now() - started > TEST_BUDGET_MS) return stop('too_slow');
    let reserved: string | null = null;
    let sent = false;
    const cost: { micros: number | null } = { micros: null };
    const asked = Date.now();
    let answer: Awaited<ReturnType<AskVoice>>;
    try {
      answer = await ask(revision, input, AbortSignal.timeout(VOICE_CALL_MS), async (upper) => {
        if (!(await stillOwnsRun())) return 'timeout';
        reserved = spending.reserve(upper);
        if (reserved) return 'limit';
        sent = true;
        return null;
      }, (micros) => { cost.micros = micros; });
    } catch {
      answer = 'unavailable';
    }
    const wait = Date.now() - asked;
    if (sent) {
      const problem = spending.settle({ inputTokens: null, outputTokens: null, images: null, costMicros: cost.micros });
      if (problem === 'charge_outside_ceiling' || (problem && typeof answer === 'number')) return stop(problem);
    }
    if (typeof answer !== 'number' || !(answer >= 0 && answer <= 1)) return stop(reserved ?? (typeof answer === 'number' ? 'invalid_result' : answer));
    result.total += 1;
    result.waits.push(wait);
    result.cost += cost.micros ?? 0;
    longest = Math.max(longest, wait);
    answered.push({ addressed, score: answer });
    if (answer >= 0.5 === addressed) result.right += 1;
    result.wrong = Math.max(result.wrong, addressed ? 1 - answer : answer);
  }
  if (!result.total) return stop('no_test_lines');
  // Most of its answers would come after the longest a speaker is kept waiting
  if (result.waits.toSorted((a, b) => a - b)[Math.floor(result.waits.length / 2)] > VOICE_DEADLINE.max) return stop('too_slow');
  const sure = Math.max(SURE.voice, hundredths(result.wrong + SURE.margin));
  if (sure > SURE.max) return stop('not_sure_enough');
  report.passed = true;
  // As it will run: only a sure answer sends or clears, and an unsure one asks the speaker
  report.score = scoreOf({ ...result, right: answered.filter(({ addressed, score }) => (addressed ? score >= sure : score <= hundredths(1 - sure))).length });
  if (spending.measured) report.measuredUsage = spending.measured;
  report.tests.push({ name: 'test_set', ok: true, code: 'ok' });
  report.tested = { sendAt: sure };
  const deadlineMs = Math.min(VOICE_DEADLINE.max, Math.max(VOICE_DEADLINE.min, longest * 2));
  return { report, capabilities: { text: true }, calibration: { reportId: 'test-' + report.at, clearAt: hundredths(1 - sure), sendAt: sure, deadlineMs } };
}
