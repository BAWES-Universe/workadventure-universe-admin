import type { DecisionAdapter, Usage } from '@/lib/decisions/types';
import { addUsage } from '@/lib/decisions/engine';

// Only a synthetic, in-process adapter can opt out of metering. No request field, provider
// name, protocol or model id can make a real adapter a fixture.
const fixtures = new WeakSet<DecisionAdapter>();

export function fixtureAdapter(adapter: DecisionAdapter): DecisionAdapter {
  fixtures.add(adapter);
  return adapter;
}

export const isFixture = (adapter: DecisionAdapter) => fixtures.has(adapter);

export { parseLimit } from './spending-limit';

export function isBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** One per explicit validation request, shared across primary and fallback. Reserve the
 * provider's guaranteed maximum before each serial probe. Never reuse an unsettled sum. */
export class ValidationSpend {
  private remaining: number;
  private reserved: number | null = null;
  measured: Usage | undefined;

  constructor(readonly limitMicros: number | null) {
    this.remaining = limitMicros ?? 0;
  }

  reserve(maximum: number | null): string | null {
    if (!isBound(this.limitMicros)) return 'spending_limit_required';
    if (!isBound(maximum)) return 'unknown_ceiling';
    if (this.reserved !== null || maximum > this.remaining) return 'spending_limit_reached';
    this.remaining -= maximum;
    this.reserved = maximum;
    return null;
  }

  settle(usage: Usage): string | null {
    const actual = usage.costMicros;
    this.measured = this.measured ? addUsage(this.measured, usage) : usage;
    if (actual === null || !Number.isSafeInteger(actual) || actual < 0) return 'unknown_charge';
    if (this.reserved === null || actual > this.reserved) return 'charge_outside_ceiling';
    this.remaining += this.reserved - actual;
    this.reserved = null;
    return null;
  }
}
