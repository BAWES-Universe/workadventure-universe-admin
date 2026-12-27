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
  const recordedFrom = (at: string) => prisma.appSetting.upsert({ where: { key: 'limitStopsSince' }, create: { key: 'limitStopsSince', value: at }, update: { value: at } });
  const clear = async () => {
    // Their jobs and pauses go with them
    await prisma.bot.deleteMany({ where: { name: 'Limits overview brick' } });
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
    await recordedFrom('2030-01-01T00:00:00Z');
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

  const settings = (appUseMemberCeilingMicros: number) => ({ appUseCeilingMicros: 10_000, appUseMemberCeilingMicros });
  const stoppedLastMonth = (personId: string) => recordLimitStop({ product: 'apps', personId, botId: 'brick-1', reason: 'person' }, lastMonth);
  const appWords = async () => ranOutWords((await getLimitsOverview(now)).stats.appUses!);

  it('shows what is saved, this month’s shared use and who ran out last month', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: settings(1_000) } });
    await use('a', 1_000, lastMonth);
    await use('b', 100, lastMonth);
    await use('c', 200, lastMonth);
    await use('a', 2_500, now);
    await stoppedLastMonth('a');
    await recordLimitStop({ product: 'replies', personId: 'a', botId: 'brick-1', reason: 'person' }, now);

    const overview = await getLimitsOverview(now);
    expect(overview.each.appUses).toBe(1_000);
    expect(overview.together[0]).toEqual({ key: 'apps', limit: 10_000, used: 2_500 });
    expect(overview.stats.appUses).toEqual({ count: 1, of: 3, period: 'last month', most: 'under_a_third' });
    expect(overview.stats.aiReplies).toEqual({ count: 1, of: null, period: 'this month', most: null });
  });

  it('counts who was turned away, not who spent the amount saved now', async () => {
    // "extra" spent the whole 1,000 and still had extra on top; "near" was turned away at 950; "none" was turned away having spent nothing
    await prisma.appSetting.create({ data: { key: 'meter', value: settings(1_000) } });
    await use('extra', 1_000, lastMonth);
    await use('near', 950, lastMonth);
    await stoppedLastMonth('near');
    await stoppedLastMonth('near');
    await stoppedLastMonth('none');
    await recordLimitStop({ product: 'apps', personId: 'extra', botId: 'brick-1', reason: 'month' }, lastMonth);
    await recordLimitStop({ product: 'apps', personId: 'extra', botId: 'brick-1', reason: 'person' }, now);
    expect(await appWords()).toBe('2 of 3 people ran out last month. Most used more than half.');

    // A new amount changes what spending is compared with, never who ran out
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: settings(10_000) } });
    expect(await appWords()).toBe('2 of 3 people ran out last month. Most used less than a third.');
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: settings(0) } });
    expect(await appWords()).toBe('2 of 3 people ran out last month.');
  });

  it('gives no count for a month that is not wholly on record', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: settings(1_000) } });
    await recordedFrom('2030-04-01T00:00:01Z');
    await use('a', 100, lastMonth);
    await stoppedLastMonth('a');
    expect(await appWords()).toBe('Most used less than a third.');
    // With nothing to say for most of them either, nothing is said
    await use('b', 900, lastMonth);
    expect((await getLimitsOverview(now)).stats.appUses).toBeUndefined();
    await prisma.appSetting.deleteMany({ where: { key: 'limitStopsSince' } });
    expect((await getLimitsOverview(now)).stats.appUses).toBeUndefined();
  });

  it('counts a computer job turned away before it started, paused or ended, once for each person', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: { memberAllowanceMicros: 1_000_000 } } });
    const owner = `limits-overview-${randomUUID()}`;
    await prisma.user.create({ data: { id: owner, uuid: owner, name: 'Owner', email: `${owner}@example.test`, isGuest: false } });
    const brick = await prisma.bot.create({ data: { name: 'Limits overview brick', ownerId: owner } });
    const job = (personId: string, data: { status?: string; endedBy?: string; endedAt?: Date } = {}) =>
      prisma.computerJob.create({ data: { botId: brick.id, personId, title: 'Test', writes: false, status: 'queued', ...data } });
    await job('ended', { status: 'stopped', endedBy: 'allowance', endedAt: lastMonth });
    await job('ended', { status: 'stopped', endedBy: 'allowance', endedAt: lastMonth });
    await job('other', { status: 'stopped', endedBy: 'pool', endedAt: lastMonth });
    const paused = await job('paused');
    await prisma.computerJobPause.create({ data: { jobId: paused.id, n: 1, why: 'allowance', at: lastMonth } });
    await prisma.computerJobPause.create({ data: { jobId: paused.id, n: 2, why: 'rule', at: lastMonth } });
    await recordLimitStop({ product: 'computer', personId: 'waiting', botId: brick.id, reason: 'person' }, lastMonth);
    expect(ranOutWords((await getLimitsOverview(now)).stats.computers!)).toBe('3 of 3 people ran out last month.');
  });

  it('counts for replies only people their own limit turned away', async () => {
    await recordLimitStop({ product: 'replies', personId: 'a', botId: 'brick-1', reason: 'month' }, now);
    expect((await getLimitsOverview(now)).stats.aiReplies).toBeUndefined();
  });
});
