import { memberUsage } from '@/lib/meter-usage';
import { memberAllowance } from '@/lib/meter-allowance';

const now = new Date('2026-12-18T08:00:00Z');
const mockDb = {
  meterEvent: { findFirst: jest.fn(async () => ({ id: 'event' })) },
  replyWindow: { findUnique: async () => null },
  meterReservation: { aggregate: jest.fn(async () => ({ _sum: { amountMicros: BigInt(140_000) } })) },
  $queryRaw: async () => [{ bytes: BigInt(0) }],
  $transaction: jest.fn(async (read: (tx: unknown) => Promise<unknown>): Promise<unknown> => read(mockDb)),
};
jest.mock('@/lib/db', () => ({ get prisma() { return mockDb; } }));
jest.mock('@/lib/bot-limits', () => ({ getUniverseAiReplyLimits: async () => ({ signedIn: 60, windowHours: 5 }) }));
jest.mock('@/lib/limit-extras', () => ({ readExtraFor: async () => 0 }));
jest.mock('@/lib/connected-app-receipts', () => ({ connectedAppReceipts: async () => [] }));
jest.mock('@/lib/credit-replies', () => ({ repliesPerWindowFor: async () => 60 }));
jest.mock('@/lib/meter', () => ({ getMeterSettingsStrict: async () => ({ memberAllowanceMicros: 2_000_000 }) }));
jest.mock('@/lib/meter-allowance', () => ({
  memberAllowance: jest.fn(async () => ({ unlimited: false, baseMicros: 2_000_000, leftMicros: 1_990_000, creditTotalMicros: 0 })),
  heldRoom: async () => 240_000, // includes 100,000 lapsed but not yet settled
}));
jest.mock('@/lib/meter-grants', () => ({ runningExtra: async () => null }));
jest.mock('@/lib/meter-requests', () => ({ openRequestFor: async () => null }));
jest.mock('@/lib/task-receipts', () => ({ activityFor: async () => [] }));
jest.mock('@/lib/credit-store', () => ({ usableLots: async () => [
  { lot: { source: 'gift' }, balance: { heldMicros: 20_000 } },
  { lot: { source: 'default', periodKey: 'monthly' }, balance: { heldMicros: 80_000 } },
] }));
jest.mock('@/lib/credit-usage', () => ({ creditUsage: async () => ({ apps: null, credit: [] }) }));

it('separates spent, live work and all holds counted at admission in a single snapshot', async () => {
  const { computer } = await memberUsage('synthetic', now);
  expect(computer).toMatchObject({
    totalMicros: 2_000_000, availableMicros: 1_750_000,
    spentMicros: 10_000, heldMicros: 240_000, inProgressMicros: 140_000,
  });
  expect(mockDb.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' });
});

it('counts a hold on gift credit once and never charges it as spending', async () => {
  (memberAllowance as jest.Mock).mockResolvedValueOnce({ unlimited: false, baseMicros: 2_000_000, leftMicros: 2_070_000, creditTotalMicros: 100_000 });
  const { computer } = await memberUsage('synthetic', now);
  expect(computer).toMatchObject({ totalMicros: 2_100_000, availableMicros: 1_830_000, spentMicros: 10_000, heldMicros: 260_000 });
});

it('does not infer spending when holds exceed what is left of a reduced allowance', async () => {
  (memberAllowance as jest.Mock).mockResolvedValueOnce({ unlimited: false, baseMicros: 2_000_000, leftMicros: 200_000, creditTotalMicros: 0 });
  const { computer } = await memberUsage('synthetic', now);
  expect(computer?.availableMicros).toBe(0);
  expect(computer).not.toHaveProperty('spentMicros');
});
