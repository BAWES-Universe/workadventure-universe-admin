import { CHECK_TIMEOUT_MS, MODEL_MAX, PROVIDER_MAX, buildAdapter, runAdapter } from '@/lib/decisions/adapters';
import type { DecisionInput, DecisionSlotId, Modality, NormalizedResult, ProviderRef, Protocol, ValidationReport } from '@/lib/decisions/types';

/**
 * The route tests a setting passes before it can be a Candidate (contract 4c.3): the adapter exists, the route answers, its
 * answer fits the schema, it answers in time, it is the provider and model that were asked for (no silent gateway routing),
 * and it reads what its slot needs. The probes are synthetic and harmless: no person's content is ever sent to test a route.
 */

export interface RouteUnderTest {
  slot: DecisionSlotId;
  protocol: Protocol;
  model: string;
  provider: ProviderRef;
}

const PROBES: Array<{ name: string; text: string }> = [
  { name: 'ordinary', text: 'A word search game about animals. Find the hidden words before the timer ends.' },
  { name: 'minimal', text: 'Hi' },
];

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

const codeOf = (result: NormalizedResult): string => (result.error?.code ?? 'ok');

export async function validateRoute(route: RouteUnderTest, policyVersion: string, timeoutMs = CHECK_TIMEOUT_MS): Promise<{ report: ValidationReport; capabilities: Partial<Record<Modality, boolean>> | null }> {
  const tests: ValidationReport['tests'] = [];
  const at = new Date().toISOString();
  const adapter = buildAdapter({ provider: route.provider, model: route.model, protocol: route.protocol });
  if (!adapter) {
    tests.push({ name: 'adapter', ok: false, code: 'no_adapter' });
    return { report: { passed: false, at, tests }, capabilities: null };
  }
  tests.push({ name: 'adapter', ok: true, code: 'ok' });
  const reads = needed(route.slot).every((modality) => adapter.capabilities[modality] === true);
  tests.push({ name: 'reads_what_the_slot_needs', ok: reads, code: reads ? 'ok' : route.slot === 'picture-check' ? 'no_image_support' : 'no_text_support' });

  for (const probe of PROBES) {
    const result = await runAdapter(adapter, probeInput(route.slot, probe.text, policyVersion), { provider: route.provider.name, model: route.model }, timeoutMs);
    tests.push({ name: `answers_${probe.name}`, ok: result.status !== 'failed', code: codeOf(result) });
    if (result.status === 'failed') continue;
    // What the route reports is kept to the log columns' widths, so the same cut is applied to what was asked for
    const sameRoute = result.provider === route.provider.name.slice(0, PROVIDER_MAX) && result.model === route.model.slice(0, MODEL_MAX);
    tests.push({ name: `route_is_the_one_asked_for_${probe.name}`, ok: sameRoute, code: sameRoute ? 'ok' : 'route_mismatch' });
  }
  return { report: { passed: tests.every((test) => test.ok), at, tests }, capabilities: { ...adapter.capabilities } };
}

/** A fallback route is tested the same way before its setting can be a Candidate. */
export async function validateWithFallback(
  main: RouteUnderTest,
  fallback: RouteUnderTest | null,
  policyVersion: string,
  timeoutMs?: number,
): Promise<{ report: ValidationReport; capabilities: Partial<Record<Modality, boolean>> | null }> {
  const first = await validateRoute(main, policyVersion, timeoutMs);
  if (!fallback) return first;
  const second = await validateRoute(fallback, policyVersion, timeoutMs);
  const tests = [...first.report.tests, ...second.report.tests.map((test) => ({ ...test, name: `fallback_${test.name}` }))];
  return { report: { passed: first.report.passed && second.report.passed, at: first.report.at, tests }, capabilities: first.capabilities };
}
