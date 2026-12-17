import { AdapterError, CHECK_TIMEOUT_MS, MODEL_MAX, PROVIDER_MAX, buildAdapter, runAdapter } from '@/lib/decisions/adapters';
import { isBound, isFixture, ValidationSpend } from '@/lib/decisions/spending';
import type { DecisionAdapter, DecisionInput, DecisionSlotId, Modality, ProviderRef, Protocol, ValidationReport } from '@/lib/decisions/types';

/** The synthetic probes never contain a person's work. The only allowed requests for a
 * real validation are the probes authorized for this particular run. */
export interface RouteUnderTest {
  slot: DecisionSlotId;
  protocol: Protocol;
  model: string;
  provider: ProviderRef;
}

const PROBES = [
  { name: 'ordinary', text: 'A word search game about animals. Find the hidden words before the timer ends.' },
  { name: 'minimal', text: 'Hi' },
];

export const VALIDATION_PROBES = PROBES.length;
const needed = (slot: DecisionSlotId): Modality[] => (slot === 'picture-check' ? ['image'] : ['text']);

const probeInput = (slot: DecisionSlotId, text: string, policyVersion: string): DecisionInput => ({
  scope: 'on-discover',
  slot,
  subjectRef: 'probe',
  fingerprint: 'probe',
  text,
  textTruncated: false,
  media: slot === 'picture-check' ? [{ kind: 'image', ref: 'probe:cover' }] : [],
  mediaTruncated: false,
  required: needed(slot),
  policyVersion,
  shelves: [],
});

interface PreparedRoute {
  adapter: DecisionAdapter;
  slot: DecisionSlotId;
  expected: { provider: string; model: string };
  maximum: number | null;
  prefix: string;
}

export function usesFixture(route: RouteUnderTest): boolean {
  const adapter = buildAdapter(route);
  return !!adapter && isFixture(adapter);
}

async function prepare(route: RouteUnderTest, prefix: string, tests: ValidationReport['tests']): Promise<PreparedRoute | null> {
  const adapter = buildAdapter(route);
  const fail = (name: string, code: string) => {
    tests.push({ name: prefix + name, ok: false, code });
    return null;
  };
  if (!adapter) return fail('adapter', 'no_adapter');
  tests.push({ name: prefix + 'adapter', ok: true, code: 'ok' });

  let expected = { provider: route.provider.name, model: route.model };
  let maximum: number | null = null;
  if (!isFixture(adapter)) {
    const { isProviderAdapter } = await import('@/lib/decisions/provider');
    if (!isProviderAdapter(adapter)) return fail('price', 'unknown_ceiling');
    try {
      const info = await adapter.prepare();
      if (!isBound(info.maxCostMicros)) return fail('price', 'unknown_ceiling');
      maximum = info.maxCostMicros;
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
  policyVersion: string,
  tests: ValidationReport['tests'],
  spending: ValidationSpend,
  timeoutMs: number,
  stillOwnsRun: () => Promise<boolean>,
): Promise<boolean> {
  const { adapter, maximum, expected, prefix, slot } = route;
  const check = (name: string, code: string | null) => {
    tests.push({ name: prefix + name, ok: code === null, code: code ?? 'ok' });
    return code === null;
  };
  for (const sample of PROBES) {
    const input = probeInput(slot, sample.text, policyVersion);
    const chargeable = !isFixture(adapter);
    if (chargeable) {
      if (!check('reserve_' + sample.name, spending.reserve(maximum))) return false;
      if (!(await stillOwnsRun())) return check('lease', 'validation_expired');
    }
    const result = await runAdapter(adapter, input, expected, timeoutMs, maximum ?? undefined);
    const costError = chargeable ? spending.settle(result.usage) : null;
    const answered = check('answers_' + sample.name, result.status === 'failed' ? result.error?.code ?? 'route_failed' : null);
    if (costError) return check('charge_' + sample.name, costError);
    if (!answered) return false;
    const same = result.provider === expected.provider.slice(0, PROVIDER_MAX) && result.model === expected.model.slice(0, MODEL_MAX);
    if (!check('route_is_the_one_asked_for_' + sample.name, same ? null : 'route_mismatch')) return false;
    const covers = input.required.every((modality) => result.coverage[modality] === 'full');
    if (!check('coverage_' + sample.name, covers ? null : 'coverage_incomplete')) return false;
  }
  return true;
}

/** Preflight both routes before the first charge. A fallback never gets a fresh allowance.
 * A failed, partial or unmetered answer stops the run immediately. */
export async function validateWithFallback(
  main: RouteUnderTest,
  fallback: RouteUnderTest | null,
  policyVersion: string,
  timeoutMs = CHECK_TIMEOUT_MS,
  limitMicros: number | null = null,
  stillOwnsRun: () => Promise<boolean> = async () => false,
): Promise<{ report: ValidationReport; capabilities: DecisionAdapter['capabilities'] | null }> {
  const report: ValidationReport = { passed: false, at: new Date().toISOString(), tests: [] };
  const spending = new ValidationSpend(limitMicros);
  const first = await prepare(main, '', report.tests);
  const second = fallback ? await prepare(fallback, 'fallback_', report.tests) : null;
  if (!first || (fallback && !second)) return { report, capabilities: null };
  if (limitMicros !== null) report.limitMicros = limitMicros;
  const check = (route: PreparedRoute) => probe(route, policyVersion, report.tests, spending, timeoutMs, stillOwnsRun);
  report.passed = (await check(first)) && (!second || (await check(second)));
  if (spending.measured) report.measuredUsage = spending.measured;
  // Never show an unproven provider declaration or partial image coverage as verified.
  return { report, capabilities: report.passed ? { [needed(main.slot)[0]]: true } : null };
}
