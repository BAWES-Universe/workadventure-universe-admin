/**
 * @jest-environment node
 *
 * The short Limits page's figures: what is saved, what everyone has used this month, and who ran out last month.
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database. It clears the meter's settings and books.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { getLimitsOverview } from '@/lib/limits-overview';
import { ranOutWords } from '@/lib/limits-overview-view';
import { recordLimitStop } from '@/lib/limit-stops';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('the short Limits page’s figures', () => {
  const now = new Date('2030-05-15T10:00:00.000Z');
  const lastMonth = new Date('2030-04-10T10:00:00.000Z');
  const clear = async () => {
    await prisma.limitStop.deleteMany();
    await prisma.meterEvent.deleteMany({ where: { kind: { in: ['app_use', 'speech'] } } });
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
  };
  const use = (personId: string, costMicros: number, occurredAt: Date) =>
    prisma.meterEvent.create({
      data: { eventId: randomUUID(), kind: 'app_use', pool: 'chat', occurredAt, personKey: `person:${personId}`, personId, botId: 'brick-1', payerKind: 'universe', route: 'app', quantity: 1, unit: 'use', costMicros, basis: 'estimated' },
    });

  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await clear();
  });
  afterAll(async () => {
    await clear();
    await prisma.$disconnect();
  });

  it('says nothing is set, and nobody ran out, on an empty meter', async () => {
    const overview = await getLimitsOverview(now);
    expect(overview.each.appUses).toBeNull();
    expect(overview.together.map((row) => [row.key, row.limit])).toEqual([['apps', null], ['computers', null], ['voice', null], ['gifts', null]]);
    expect(overview.stats).toEqual({ aiReplies: undefined, computers: undefined, appUses: undefined });
  });

  it('shows what is saved, this month’s shared use and who used that much last month', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: { appUseCeilingMicros: 10_000, appUseMemberCeilingMicros: 1_000 } } });
    await use('a', 1_000, lastMonth);
    await use('b', 100, lastMonth);
    await use('c', 200, lastMonth);
    await use('a', 2_500, now);
    await recordLimitStop({ product: 'replies', personId: 'a', botId: 'brick-1', reason: 'person' }, now);

    const overview = await getLimitsOverview(now);
    expect(overview.each.appUses).toBe(1_000);
    expect(overview.together[0]).toEqual({ key: 'apps', limit: 10_000, used: 2_500 });
    expect(overview.stats.appUses).toEqual({ count: 1, of: 3, period: 'last month', most: 'under_a_third' });
    expect(overview.stats.aiReplies).toEqual({ count: 1, of: null, period: 'this month', most: null });
  });

  it('compares last month with the amount saved now, and never calls that running out', async () => {
    // "extra" spent the whole 1,000 and still had extra on top; "near" was turned away at 950, short of it
    await prisma.appSetting.create({ data: { key: 'meter', value: { appUseCeilingMicros: 10_000, appUseMemberCeilingMicros: 1_000 } } });
    await use('extra', 1_000, lastMonth);
    await use('near', 950, lastMonth);
    await recordLimitStop({ product: 'apps', personId: 'near', botId: 'brick-1', reason: 'person' }, lastMonth);
    const words = async () => ranOutWords((await getLimitsOverview(now)).stats.appUses!);
    expect(await words()).toBe('1 of 2 people used this much or more last month. Most used more than half.');

    // A new amount is compared afresh, and the words are still true of it
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: { appUseCeilingMicros: 10_000, appUseMemberCeilingMicros: 900 } } });
    expect(await words()).toBe('2 of 2 people used this much or more last month. Most used all of it.');
  });

  it('says how much most used only when more than half of them did', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: { appUseCeilingMicros: 10_000, appUseMemberCeilingMicros: 1_000 } } });
    await use('low', 200, lastMonth);
    await use('high', 900, lastMonth);
    expect(ranOutWords((await getLimitsOverview(now)).stats.appUses!)).toBe('0 of 2 people used this much or more last month.');
  });

  it('counts for replies only people their own limit turned away', async () => {
    await recordLimitStop({ product: 'replies', personId: 'a', botId: 'brick-1', reason: 'month' }, now);
    expect((await getLimitsOverview(now)).stats.aiReplies).toBeUndefined();
  });
});
