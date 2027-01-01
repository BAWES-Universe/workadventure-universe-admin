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
import { saveMeterSettings } from '@/lib/meter';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('the short Limits page’s figures', () => {
  const now = new Date('2030-05-15T10:00:00.000Z');
  const lastMonth = new Date('2030-04-10T10:00:00.000Z');
  const recordedFrom = (at: string) => prisma.appSetting.upsert({ where: { key: 'limitStopsSince' }, create: { key: 'limitStopsSince', value: at }, update: { value: at } });
  const clear = async () => {
    // Their jobs and pauses go with them
    await prisma.bot.deleteMany({ where: { name: 'Limits overview brick' } });
    await prisma.limitStop.deleteMany();
    await prisma.meterAllowanceChange.deleteMany();
    await prisma.appSetting.deleteMany({ where: { key: { in: ['appUseAmountSince', 'replyAmountSince'] } } });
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

  it('reports the Universe AI subtotal separately from shared limits and App spending', async () => {
    await use('person', 500_000, now);
    const event = await prisma.meterEvent.create({
      data: { eventId: randomUUID(), kind: 'model_call', pool: 'chat', occurredAt: now, personKey: 'person:reader', payerKind: 'universe', quantity: 1, unit: 'call', costMicros: 2_500_000, basis: 'measured' },
    });
    try {
      const overview = await getLimitsOverview(now);
      expect(overview.universeAi).toEqual({ spentMicros: 2_500_000, priced: 1, unpriced: 0 });
      expect(overview.together.map(({ key }) => key)).toEqual(['apps', 'computers', 'voice', 'gifts']);
      expect(overview.together.find(({ key }) => key === 'gifts')?.accountBudget).toBeUndefined();
    } finally {
      await prisma.meterEvent.delete({ where: { id: event.id } });
    }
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

    // Spending is compared with whatever is saved; who ran out stays what was recorded
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: settings(10_000) } });
    expect(await appWords()).toBe('2 of 3 people ran out last month. Most used less than a third.');
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: settings(0) } });
    expect(await appWords()).toBe('2 of 3 people ran out last month.');
  });

  it('says what most used of the same people it counts, those turned away having spent nothing included', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: settings(1_000) } });
    await use('spender', 1_000, lastMonth);
    await stoppedLastMonth('spender');
    for (let index = 0; index < 8; index++) await stoppedLastMonth(`turned-away-${index}`);
    expect(await appWords()).toBe('9 of 9 people ran out last month. Most used less than a third.');
    await use('other', 100, lastMonth);
    expect(await appWords()).toBe('9 of 10 people ran out last month. Most used less than a third.');
  });

  it('gives no count when what each person gets has become another since that month began', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: { ...settings(1_000), memberAllowanceMicros: 500 } } });
    await use('a', 100, lastMonth);
    await stoppedLastMonth('a');
    await recordLimitStop({ product: 'computer', personId: 'a', botId: 'brick-1', reason: 'person' }, lastMonth);
    const stats = async () => (await getLimitsOverview(now)).stats;
    expect((await stats()).appUses?.count).toBe(1);
    expect((await stats()).computers?.count).toBe(1);

    // Saving the same amount again changes nothing
    await saveMeterSettings({ appUseMemberCeilingMicros: 1_000 }, 'admin');
    expect((await stats()).appUses?.count).toBe(1);

    await prisma.appSetting.upsert({ where: { key: 'appUseAmountSince' }, create: { key: 'appUseAmountSince', value: '2030-04-20T00:00:00Z' }, update: { value: '2030-04-20T00:00:00Z' } });
    expect((await stats()).appUses).toEqual({ count: null, of: 1, period: 'last month', most: 'under_a_third' });

    await prisma.meterAllowanceChange.create({ data: { effectiveFrom: new Date('2030-03-01T00:00:00Z'), allowanceMicros: BigInt(500) } });
    expect((await stats()).computers?.count).toBe(1);
    await prisma.meterAllowanceChange.create({ data: { effectiveFrom: new Date('2030-04-20T00:00:00Z'), allowanceMicros: BigInt(900) } });
    expect((await stats()).computers).toBeUndefined();
  });

  it('notes when the App amount each person gets becomes another', async () => {
    await saveMeterSettings({ appUseMemberCeilingMicros: 700 }, 'admin');
    expect(await prisma.appSetting.findUnique({ where: { key: 'appUseAmountSince' } })).not.toBeNull();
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

  it('gives no count for a month that began less than a day after recording did: the older Orbit still answered then', async () => {
    await prisma.appSetting.create({ data: { key: 'meter', value: settings(1_000) } });
    await use('a', 100, lastMonth);
    await stoppedLastMonth('a');
    await recordedFrom('2030-03-31T12:00:00Z');
    expect((await getLimitsOverview(now)).stats.appUses?.count).toBeNull();
    await recordedFrom('2030-03-30T23:00:00Z');
    expect((await getLimitsOverview(now)).stats.appUses?.count).toBe(1);
  });

  it('counts for replies only those turned away since the number became what it is', async () => {
    await recordLimitStop({ product: 'replies', personId: 'a', botId: 'brick-1', reason: 'person' }, new Date('2030-05-05T10:00:00Z'));
    await recordLimitStop({ product: 'replies', personId: 'b', botId: 'brick-1', reason: 'person' }, now);
    const count = async () => (await getLimitsOverview(now)).stats.aiReplies?.count;
    expect(await count()).toBe(2);
    await prisma.appSetting.upsert({ where: { key: 'replyAmountSince' }, create: { key: 'replyAmountSince', value: '2030-05-10T00:00:00Z' }, update: { value: '2030-05-10T00:00:00Z' } });
    expect(await count()).toBe(1);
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
