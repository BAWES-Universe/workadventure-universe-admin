/**
 * The spending stop for App uses: a write that fails on the way (also the write of a use that is exempt from the Limits, on the person's own key) is the
 * controlled "busy" answer, never a rejection that escapes into the call.
 */
const recordMeterEvent = jest.fn();
const getMeterSettings = jest.fn();
const tx = { $executeRaw: jest.fn(), $queryRaw: jest.fn().mockResolvedValue([{ total: BigInt(0) }]), meterEvent: { findUnique: jest.fn().mockResolvedValue(null) } };
jest.mock('@/lib/meter', () => ({ getMeterSettings: (...args: unknown[]) => getMeterSettings(...args), recordMeterEvent: (...args: unknown[]) => recordMeterEvent(...args) }));
jest.mock('@/lib/db', () => ({ prisma: { $transaction: (work: (db: unknown) => unknown) => work(tx) } }));
jest.mock('@/lib/limit-extras', () => ({ extraFor: jest.fn().mockResolvedValue(0) }));
jest.mock('@/lib/limit-stops', () => ({ recordLimitStop: jest.fn() }));

import { recordAppUseWithinCap } from '@/lib/app-use-cap';
import type { MeterEventInput } from '@/lib/meter-values';

const event = (over: Partial<MeterEventInput> = {}): MeterEventInput =>
  ({ eventId: 'e1', kind: 'app_use', pool: 'chat', occurredAt: new Date(), personKey: 'person:x', personId: 'x', botId: 'b', brick: true, payerKind: 'universe', payerPersonId: null, route: 'app', jobId: null, quantity: 1, unit: 'use', costMicros: 400, basis: 'estimated', sourceRef: null, ...over }) as MeterEventInput;

describe('recordAppUseWithinCap', () => {
  beforeEach(() => {
    recordMeterEvent.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('writes an exempt use, a free one and one not paid by Universe as they are', async () => {
    recordMeterEvent.mockResolvedValue({ recorded: true, conflict: false });
    expect(await recordAppUseWithinCap(event(), new Date(), { exempt: true })).toEqual({ recorded: true, conflict: false });
    expect(await recordAppUseWithinCap(event({ costMicros: 0 }))).toEqual({ recorded: true, conflict: false });
    expect(await recordAppUseWithinCap(event({ payerKind: 'person' as never }))).toEqual({ recorded: true, conflict: false });
    expect(recordMeterEvent).toHaveBeenCalledTimes(3);
  });

  it('says a Limit of nothing is paused, and one that is only used up is not', async () => {
    const limits = (all: number, mine: number) => getMeterSettings.mockResolvedValue({ appUseCeilingMicros: all, appUseMemberCeilingMicros: mine });
    limits(0, 1_000);
    expect(await recordAppUseWithinCap(event())).toMatchObject({ stopped: 'month', paused: true });
    limits(1_000, 0);
    expect(await recordAppUseWithinCap(event())).toMatchObject({ stopped: 'person', paused: true });
    limits(300, 1_000);
    expect(await recordAppUseWithinCap(event())).toEqual({ recorded: false, conflict: false, stopped: 'month' });
  });

  it('answers busy, and never rejects, when the write of an exempt, a free or an unpaid use fails', async () => {
    recordMeterEvent.mockRejectedValue(new Error('books down'));
    for (const [input, options] of [[event(), { exempt: true }], [event({ costMicros: null }), {}], [event({ payerKind: 'person' as never }), {}]] as const) {
      expect(await recordAppUseWithinCap(input, new Date(), options)).toEqual({ recorded: false, conflict: false, stopped: 'busy' });
    }
  });
});
