/**
 * @jest-environment node
 */
import { targetOf } from '@/lib/decisions/connections';
import { outOfMonth } from '@/lib/decisions/screen';
import type { SlotView } from '@/lib/decisions/config';

jest.mock('@/lib/decisions/connections', () => ({ ...jest.requireActual('@/lib/decisions/connections'), targetOf: jest.fn() }));
jest.mock('@/lib/decisions/index', () => ({ decisionConfig: {} }));

const slots = [{ slot: 'voice-check', live: { providerId: 'conn' } }] as unknown as SlotView[];

describe('whether the month’s amount still covers a voice check', () => {
  beforeEach(() => jest.mocked(targetOf).mockResolvedValue({
    company: 'perplexity', protocol: 'decision', model: 'made-up', url: 'https://api.example.test', key: 'made-up', inPerM: 1, outPerM: 0,
  } as never));

  it('says so only when what is left is less than one check can cost', async () => {
    expect(await outOfMonth(slots, { limitMicros: 1_000_000, spentMicros: 0 })).toBe(false);
    expect(await outOfMonth(slots, { limitMicros: 1_000_000, spentMicros: 1_000_000 })).toBe(true);
  });

  it('says nothing without an amount, a model in use or its connection', async () => {
    expect(await outOfMonth(slots, { limitMicros: null, spentMicros: 0 })).toBe(false);
    expect(await outOfMonth([], { limitMicros: 0, spentMicros: 0 })).toBe(false);
    jest.mocked(targetOf).mockResolvedValue(null);
    expect(await outOfMonth(slots, { limitMicros: 0, spentMicros: 0 })).toBe(false);
  });
});
