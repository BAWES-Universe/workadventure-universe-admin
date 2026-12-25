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

export function isBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** One per test run, shared across the first and the second model: what it cost, and that no call cost more than its provider said one
 * could. A test is a fixed set of made-up items, asked once each, so it needs no amount of its own. */
export class ValidationSpend {
  private reserved: number | null = null;
  measured: Usage | undefined;

  reserve(maximum: number | null): string | null {
    if (!isBound(maximum)) return 'unknown_ceiling';
    if (this.reserved !== null) return 'unknown_charge';
    this.reserved = maximum;
    return null;
  }

  settle(usage: Usage): string | null {
    const actual = usage.costMicros;
    this.measured = this.measured ? addUsage(this.measured, usage) : usage;
    if (actual === null || !Number.isSafeInteger(actual) || actual < 0) return 'unknown_charge';
    if (this.reserved === null || actual > this.reserved) return 'charge_outside_ceiling';
    this.reserved = null;
    return null;
  }
}
