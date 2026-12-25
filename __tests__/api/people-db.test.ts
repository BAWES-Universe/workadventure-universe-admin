/**
 * @jest-environment node
 *
 * The People page: who a limit stopped, who waits, who has extra, and what "Give extra" and "Say no" do to each limit.
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database. It clears the meter's settings and books.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { appUseHasRoom } from '@/lib/app-use-cap';
import { checkSpeechCap } from '@/lib/speech-cap';
import { endExtra, ExtraAlreadyRunning, extraFor, ExtraKeyUsed } from '@/lib/limit-extras';
import { recordLimitStop } from '@/lib/limit-stops';
import { listPeople, personDetail, sayNo } from '@/lib/people-overview';
import { GiveRefused, givePersonExtra } from '@/lib/people-extra';
import { ensureIssued } from '@/lib/credit-issue';
import { getFundingAccount, platformAccount, PLATFORM_ACCOUNT_ID } from '@/lib/credit-funding';
import { saveMeterSettings } from '@/lib/meter';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('the People page', () => {
  const now = new Date();
  const soon = new Date(now.getTime() + 3 * 86_400_000).toISOString();
  const lina = `people-lina-${randomUUID()}`;
  const noor = `people-noor-${randomUUID()}`;
  const admin = { id: `people-admin-${randomUUID()}` };
  const clear = async () => {
    await prisma.limitStop.deleteMany();
    await prisma.limitExtra.deleteMany();
    await prisma.meterRequest.deleteMany();
    await prisma.meterEvent.deleteMany({ where: { kind: { in: ['app_use', 'speech'] } } });
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
  };

  beforeAll(async () => {
    for (const [id, name] of [[lina, 'Lina Test'], [noor, 'Noor Test'], [admin.id, 'Admin Test']]) {
      await prisma.user.create({ data: { id, uuid: id, name, email: `${id}@example.test`, isGuest: false } });
    }
  });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await clear();
    await prisma.appSetting.create({ data: { key: 'meter', value: { appUseCeilingMicros: 1_000_000, appUseMemberCeilingMicros: 1_000, speechCeilingSeconds: 10_000, speechMemberCeilingSeconds: 60, rolloutBudgetMicros: 100_000_000 } } });
  });
  afterAll(async () => {
    await clear();
    await prisma.user.deleteMany({ where: { id: { in: [lina, noor, admin.id] } } });
    await prisma.$disconnect();
  });

  it('lists who was stopped this week, the one waiting first, and not an older stop', async () => {
    await recordLimitStop({ product: 'apps', personId: noor, botId: 'b', reason: 'person' }, now);
    await recordLimitStop({ product: 'speech', personId: admin.id, botId: 'b', reason: 'person' }, new Date(now.getTime() - 9 * 86_400_000));
    await recordLimitStop({ product: 'replies', personId: lina, botId: 'b', reason: 'person' }, new Date(now.getTime() - 3_600_000));
    await prisma.meterRequest.create({ data: { personId: lina, what: 'computer' } });

    const list = await listPeople('stopped', '', new Date());
    expect(list.people.map((person) => [person.name, person.stop?.kind, person.askedAt !== null])).toEqual([
      ['Lina Test', 'replies', true],
      ['Noor Test', 'apps', false],
    ]);
    expect(list.counts).toEqual({ stopped: 2, extra: 0 });
    expect((await listPeople('everyone', 'noor te', new Date())).people.map((person) => person.id)).toEqual([noor]);
  });

  it('"Say no" closes what was asked and gives nothing', async () => {
    await prisma.meterRequest.create({ data: { personId: lina, what: 'computer' } });
    expect(await sayNo(lina, new Date())).toBe(1);
    expect((await listPeople('stopped', '', new Date())).people).toEqual([]);
    expect(await prisma.limitExtra.count()).toBe(0);
  });

  it('extra App uses and voice raise only that person’s limit, once per key, and end by themselves', async () => {
    const use = (personId: string) =>
      prisma.meterEvent.create({ data: { eventId: randomUUID(), kind: 'app_use', pool: 'chat', occurredAt: now, personKey: `person:${personId}`, personId, botId: 'b', payerKind: 'universe', route: 'app', quantity: 1, unit: 'use', costMicros: 1_000, basis: 'estimated' } });
    await use(lina);
    await use(noor);
    expect(await appUseHasRoom(lina, 500, now)).toBe(false);
    expect(await checkSpeechCap({ personId: lina, seconds: 90 }, now)).toMatchObject({ stopped: 'person' });

    const apps = { grantKey: 'k1', personId: lina, what: 'apps' as const, amount: '1', endsAt: soon };
    await givePersonExtra(apps, admin, new Date());
    await givePersonExtra(apps, admin, new Date());
    await givePersonExtra({ grantKey: 'k2', personId: lina, what: 'voice', amount: '2', endsAt: soon }, admin, new Date());

    expect(await extraFor(lina, 'apps', new Date())).toBe(1_000_000);
    expect(await appUseHasRoom(lina, 500, new Date())).toBe(true);
    expect(await appUseHasRoom(noor, 500, new Date())).toBe(false);
    expect(await checkSpeechCap({ personId: lina, seconds: 90 }, new Date())).toBeNull();
    // After the day it ends, the usual limit is back
    const later = new Date(new Date(soon).getTime() + 1);
    expect(await extraFor(lina, 'apps', later)).toBe(0);
    await expect(givePersonExtra({ ...apps, amount: '2' }, admin, new Date())).rejects.toBeInstanceOf(ExtraKeyUsed);
    expect((await listPeople('extra', '', new Date())).people.map((person) => person.id)).toEqual([lina]);
    expect((await personDetail(lina, admin.id, new Date()))?.given.map((row) => row.words).sort()).toEqual(['$1 more for App uses', '2 more voice minutes']);
  });

  it('refuses an amount or a day that cannot be given', async () => {
    const give = (amount: string, endsAt: string) => givePersonExtra({ grantKey: 'k3', personId: lina, what: 'replies', amount, endsAt }, admin, new Date());
    await expect(give('0', soon)).rejects.toBeInstanceOf(GiveRefused);
    await expect(give('2.5', soon)).rejects.toBeInstanceOf(GiveRefused);
    await expect(give('1000001', soon)).rejects.toBeInstanceOf(GiveRefused);
    await expect(give('5', new Date(now.getTime() - 1000).toISOString())).rejects.toBeInstanceOf(GiveRefused);
    expect(await prisma.limitExtra.count()).toBe(0);
  });

  it('the same extra is not added twice under another key, and "End it now" takes it back', async () => {
    const give = (grantKey: string, amount = '50') => givePersonExtra({ grantKey, personId: lina, what: 'replies', amount, endsAt: soon }, admin, new Date());
    const both = await Promise.allSettled([give('a1'), give('a2')]);
    expect(both.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(give('a3')).rejects.toBeInstanceOf(ExtraAlreadyRunning);
    expect(await extraFor(lina, 'replies', new Date())).toBe(50);

    const [row] = (await personDetail(lina, admin.id, new Date()))!.given.filter((extra) => extra.endKey);
    expect(await endExtra(noor, row.endKey!)).toBe(false);
    expect(await endExtra(lina, row.endKey!)).toBe(true);
    expect(await endExtra(lina, row.endKey!)).toBe(false);
    expect(await extraFor(lina, 'replies', new Date())).toBe(0);
    expect((await personDetail(lina, admin.id, new Date()))!.given.some((extra) => extra.endKey)).toBe(false);
    // Ended, so the right figure can be given
    await give('a4', '5');
    expect(await extraFor(lina, 'replies', new Date())).toBe(5);
  });

  it('money that cannot be put in their name is not given, keeps their ask open, and never arrives later', async () => {
    const meter = (rolloutBudgetMicros?: number) => ({ appUseCeilingMicros: 1_000_000, ...(rolloutBudgetMicros !== undefined && { rolloutBudgetMicros }) });
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: meter() } });
    await prisma.meterRequest.create({ data: { personId: lina, what: 'computer' } });
    const give = { grantKey: randomUUID(), personId: lina, what: 'computer' as const, amount: '7', endsAt: soon };
    await expect(givePersonExtra(give, admin, new Date())).rejects.toThrow('Set “Gifts and extra” on the Limits page first');
    expect(await prisma.meterRequest.count({ where: { personId: lina, answeredAt: null } })).toBe(1);

    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: meter(100_000_000) } });
    await ensureIssued(lina, new Date());
    expect(await prisma.creditLot.count({ where: { personId: lina, amountMicros: BigInt(7_000_000) } })).toBe(0);
    // The same form tried again stays refused; a new one gives it
    await expect(givePersonExtra(give, admin, new Date())).rejects.toBeInstanceOf(GiveRefused);
    await givePersonExtra({ ...give, grantKey: randomUUID() }, admin, new Date());
    await expect(givePersonExtra({ ...give, grantKey: randomUUID() }, admin, new Date())).rejects.toBeInstanceOf(ExtraAlreadyRunning);
    expect(await prisma.creditLot.count({ where: { personId: lina, amountMicros: BigInt(7_000_000) } })).toBe(1);
    expect(await prisma.meterRequest.count({ where: { personId: lina, answeredAt: null } })).toBe(0);
  });

  it('saving “Gifts and extra” takes the place of a budget kept on the platform’s funding account', async () => {
    await platformAccount();
    await prisma.fundingAccount.update({ where: { id: PLATFORM_ACCOUNT_ID }, data: { budgetMicros: BigInt(5_000_000) } });
    await saveMeterSettings({ speechCeilingSeconds: 9_000 }, admin.id);
    expect((await getFundingAccount(PLATFORM_ACCOUNT_ID))?.budgetMicros).toBe(5_000_000);
    await saveMeterSettings({ rolloutBudgetMicros: 9_000_000 }, admin.id);
    expect((await getFundingAccount(PLATFORM_ACCOUNT_ID))?.budgetMicros).toBeNull();
  });

  it('computer money is a gift to that person, and answers their ask', async () => {
    await prisma.meterRequest.create({ data: { personId: noor, what: 'computer' } });
    await givePersonExtra({ grantKey: randomUUID(), personId: noor, what: 'computer', amount: '3', endsAt: soon }, admin, new Date());
    const lots = await prisma.creditLot.findMany({ where: { personId: noor, source: 'gift' }, select: { amountMicros: true, covers: true } });
    expect(lots).toEqual([{ amountMicros: BigInt(3_000_000), covers: ['computers'] }]);
    expect(await prisma.meterRequest.count({ where: { personId: noor, answeredAt: null } })).toBe(0);
    expect((await personDetail(noor, admin.id, new Date()))?.given.map((row) => row.words)).toEqual(['$3 for computers']);
  });
});
