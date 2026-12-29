/**
 * The admin Brick page's usage totals: estimates (a call stopped before the provider said what it used) stay apart from
 * real prices, in the total and for each provider.
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/bots/[id]/route';
import { prisma } from '@/lib/db';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'admin-1', email: 'admin@example.com' })) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn(() => true) }));
jest.mock('@/lib/db', () => ({
  prisma: {
    bot: { findUnique: jest.fn(async () => null) },
    botsAiProvider: { findUnique: jest.fn(async () => ({ name: 'DeepSeek', type: 'openai' })) },
    botsAiUsage: { aggregate: jest.fn(), findMany: jest.fn(async () => []), count: jest.fn(async () => 0), groupBy: jest.fn() },
  },
}));

const usage = prisma.botsAiUsage as unknown as Record<'aggregate' | 'groupBy', jest.Mock>;
const sum = { apiCalls: 3, tokensUsed: 30, cost: null, durationSeconds: 0 };

describe('the admin Brick usage totals', () => {
  it('shows estimates apart from real prices, both from one read', async () => {
    usage.aggregate.mockResolvedValue({ _sum: sum });
    usage.groupBy.mockImplementation(async ({ by }: { by: string[] }) => {
      if (!by.includes('costBasis')) return [{ providerId: 'deepseek-flash', _sum: sum }];
      return [
        { providerId: 'deepseek-flash', costBasis: 'priced', _sum: { apiCalls: 1, costMicros: 25 } },
        { providerId: 'deepseek-flash', costBasis: 'estimated', _sum: { apiCalls: 1, costMicros: 250 } },
        { providerId: 'deepseek-flash', costBasis: 'unknown', _sum: { apiCalls: 1, costMicros: null } },
      ];
    });
    const response = await GET(new NextRequest('http://localhost:3333/api/admin/bots/b1'), { params: Promise.resolve({ id: 'b1' }) });
    const { stats } = await response.json();
    expect(stats).toMatchObject({ totalCost: 0.000025, estimateCost: 0.00025, unknownCalls: 1 });
    expect(stats.byProvider['deepseek-flash']).toMatchObject({ cost: 0.000025, estimateCost: 0.00025, unknownCalls: 1 });
  });
});
