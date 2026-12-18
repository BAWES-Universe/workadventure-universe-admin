import { memberUsage } from '@/lib/meter-usage';

const now = new Date('2026-12-18T08:00:00Z');
const mockDb = {
  meterEvent: { findFirst: jest.fn(async () => ({ id: 'event' })) },
  replyWindow: { findUnique: async () => null },
  meterReservation: { aggregate: jest.fn(async () => ({ _sum: { amountMicros: BigInt(140_000) } })) },
  $queryRaw: async () => [{ bytes: BigInt(0) }],
  $transaction: jest.fn(async (read: (tx: unknown) => Promise<unknown>) => read(mockDb)),
};
jest.mock('@/lib/db', () => ({ get prisma() { return mockDb; } }));
jest.mock('@/lib/bot-limits', () => ({ getUniverseAiReplyLimits: async () => ({ signedIn: 60, windowHours: 5 }) }));
jest.mock('@/lib/credit-replies', () => ({ repliesPerWindowFor: async () => 60 }));
jest.mock('@/lib/meter', () => ({ getMeterSettingsStrict: async () => ({ memberAllowanceMicros: 2_000_000 }) }));
jest.mock('@/lib/meter-allowance', () => ({
  memberAllowance: async () => ({ unlimited: false, baseMicros: 2_000_000, leftMicros: 1_990_000, creditTotalMicros: 0 }),
  heldRoom: async () => 240_000, // includes 100,000 lapsed but not yet settled
}));
jest.mock('@/lib/meter-grants', () => ({ runningExtra: async () => null }));
jest.mock('@/lib/meter-requests', () => ({ openRequestFor: async () => null }));
jest.mock('@/lib/task-receipts', () => ({ activityFor: async () => [] }));
jest.mock('@/lib/credit-usage', () => ({ creditUsage: async () => ({ apps: null, credit: [] }) }));

it('separates spent, live work and all holds counted at admission in a single snapshot', async () => {
  const { computer } = await memberUsage('synthetic', now);
  expect(computer).toMatchObject({
    totalMicros: 2_000_000, availableMicros: 1_750_000,
    spentMicros: 10_000, heldMicros: 240_000, inProgressMicros: 140_000,
  });
  expect(mockDb.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' });
});
