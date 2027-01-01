/**
 * The saved limits, read inside a caller's transaction, against a real database. A read that fails must leave the caller's transaction usable
 * (a failed statement otherwise aborts it and every statement after it fails). Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated
 * THROWAWAY database.
 */
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn(), addBreadcrumb: jest.fn() }));

import { prisma } from '@/lib/db';
import { getServerLimits, saveServerLimits } from '@/lib/bot-limits';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('the saved limits read inside a transaction', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('a read that fails inside the caller\'s transaction gives the recommended limits and leaves the transaction usable', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const after = await prisma.$transaction(async (tx) => {
        // A read that fails at the database (not a mock that throws): the statement itself is refused
        const failing = {
          appSetting: {
            findUnique: async () => {
              await tx.$executeRaw`SELECT 1/0`;
              return null;
            },
          },
          $executeRaw: tx.$executeRaw.bind(tx),
        };
        const limits = await getServerLimits(failing as never);
        expect(limits.bricks.keyTries).toBeGreaterThan(0);
        // The caller's own work after it still runs
        return tx.$queryRaw<Array<{ one: number }>>`SELECT 1 AS one`;
      });
      expect(after).toEqual([{ one: 1 }]);
    } finally {
      quiet.mockRestore();
    }
  });

  it('preserves the current Brick limits across an unrelated save without writing the check steps on their own', async () => {
    const key = 'bot-limits';
    const before = await prisma.appSetting.findUnique({ where: { key } });
    try {
      const current = await getServerLimits();
      const stored = await saveServerLimits({ guard: current.guard }, 'admin');
      expect(stored.bricks).toEqual(current.bricks);
      expect(await prisma.appSetting.findUnique({ where: { key: 'bot-limits.check-rounds' } })).toBeNull();
      expect((await getServerLimits()).fairUsage).toEqual(current.fairUsage);
    } finally {
      if (before) await prisma.appSetting.update({ where: { key }, data: { value: before.value as object, updatedById: before.updatedById } });
      else await prisma.appSetting.deleteMany({ where: { key } });
    }
  });

  it('keeps the steps one check may take when an older Orbit saves the limits without them', async () => {
    const keys = { key: { in: ['bot-limits', 'bot-limits.check-rounds'] } };
    const before = await prisma.appSetting.findMany({ where: keys });
    try {
      await saveServerLimits({ bricks: { checkRounds: 20 } }, 'admin');
      // What an Orbit that does not know the value writes back
      const row = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'bot-limits' } });
      const value = row.value as { bricks: Record<string, number> };
      delete value.bricks.checkRounds;
      await prisma.appSetting.update({ where: { key: 'bot-limits' }, data: { value } });
      expect((await getServerLimits()).bricks.checkRounds).toBe(20);
      expect((await saveServerLimits({ bricks: { undoDays: 8 } }, 'admin')).bricks.checkRounds).toBe(20);
    } finally {
      await prisma.appSetting.deleteMany({ where: keys });
      for (const row of before) await prisma.appSetting.create({ data: { key: row.key, value: row.value as object, updatedById: row.updatedById } });
    }
  });

  it('reads the saved limits as before, with or without a transaction', async () => {
    const outside = await getServerLimits();
    const inside = await prisma.$transaction((tx) => getServerLimits(tx));
    expect(inside).toEqual(outside);
  });
});
