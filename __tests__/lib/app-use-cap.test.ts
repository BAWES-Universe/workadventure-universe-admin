/**
 * The spending stop for App uses: a write that fails on the way (also the write of a use that is exempt from the Limits, on the person's own key) is the
 * controlled "busy" answer, never a rejection that escapes into the call.
 */
const recordMeterEvent = jest.fn();
jest.mock('@/lib/meter', () => ({ getMeterSettings: jest.fn(), recordMeterEvent: (...args: unknown[]) => recordMeterEvent(...args) }));
jest.mock('@/lib/db', () => ({ prisma: {} }));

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

  it('answers busy, and never rejects, when the write of an exempt, a free or an unpaid use fails', async () => {
    recordMeterEvent.mockRejectedValue(new Error('books down'));
    for (const [input, options] of [[event(), { exempt: true }], [event({ costMicros: null }), {}], [event({ payerKind: 'person' as never }), {}]] as const) {
      expect(await recordAppUseWithinCap(input, new Date(), options)).toEqual({ recorded: false, conflict: false, stopped: 'busy' });
    }
  });
});
