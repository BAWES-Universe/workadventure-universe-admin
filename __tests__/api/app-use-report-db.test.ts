/**
 * @jest-environment node
 *
 * The App limits as the Limits page shows them: what was used, who ran out, and which limit turned a use away.
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database. It clears the meter's settings and books.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prisma } from '@/lib/db';
import { appUseHasRoom, recordAppUseWithinCap } from '@/lib/app-use-cap';
import { getMeterSettingsStrict, saveMeterSettings } from '@/lib/meter';
import { getAppUseReport } from '@/lib/app-use-report';
import { recordLimitStop } from '@/lib/limit-stops';
import type { MeterEventInput } from '@/lib/meter-values';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('App limits on the Limits page', () => {
  const now = new Date('2030-03-15T10:00:00.000Z');
  let anna = '';
  let ben = '';

  const use = (personId: string, costMicros: number, over: Partial<MeterEventInput> = {}): MeterEventInput => ({
    eventId: randomUUID(), kind: 'app_use', pool: 'chat', occurredAt: now, personKey: `person:${personId}`, personId, botId: 'brick-1', brick: true,
    payerKind: 'universe', payerPersonId: null, route: 'app', jobId: null, quantity: 1, unit: 'use', costMicros, basis: 'estimated', sourceRef: null,
    detail: { toolkit: 'linear' }, ...over,
  });
  const limits = (everyone: number | null, member: number | null) => {
    const value = { ...(everyone === null ? {} : { appUseCeilingMicros: everyone }), ...(member === null ? {} : { appUseMemberCeilingMicros: member }) };
    return prisma.appSetting.upsert({ where: { key: 'meter' }, create: { key: 'meter', value }, update: { value } });
  };
  const send = (event: MeterEventInput, options: { exempt?: boolean } = {}) => recordAppUseWithinCap(event, now, options);

  beforeAll(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  beforeEach(async () => {
    await prisma.limitStop.deleteMany();
    await prisma.meterEvent.deleteMany({ where: { kind: 'app_use' } });
    const person = (name: string) => prisma.user.create({ data: { uuid: randomUUID(), name, email: `${randomUUID()}@example.test` } });
    anna = (await person('Anna')).id;
    ben = (await person('Ben')).id;
    await limits(10_000, 2_000);
  });
  afterAll(async () => {
    await prisma.limitStop.deleteMany();
    await prisma.meterEvent.deleteMany({ where: { kind: 'app_use' } });
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    await prisma.$disconnect();
  });

  it('shows what each person used and who ran out, with the limit that turned them away', async () => {
    await send(use(anna, 1_500));
    await send(use(ben, 500));
    expect((await send(use(anna, 600))).stopped).toBe('person');
    expect((await send(use(anna, 600))).stopped).toBe('person');

    const report = await getAppUseReport(now);
    expect(report.everyone).toEqual({ usedMicros: 2_000, limitMicros: 10_000, atLimit: false });
    expect(report.memberLimitMicros).toBe(2_000);
    expect(report.people.map((person) => [person.name, person.usedMicros])).toEqual([['Anna', 1_500], ['Ben', 500]]);
    expect(report.people[0].stopped).toEqual([{ reason: 'person', times: 2, lastAt: now.toISOString() }]);
    expect(report.people[1].stopped).toEqual([]);
    // A Brick that keeps trying adds to one row
    expect(await prisma.limitStop.count()).toBe(1);
  });

  it('says when it was everyone’s limit, or a limit nobody set', async () => {
    await limits(1_000, 2_000);
    await send(use(anna, 900));
    expect((await send(use(ben, 500))).stopped).toBe('month');
    let report = await getAppUseReport(now);
    expect(report.everyone.atLimit).toBe(true);
    expect(report.people.find((person) => person.name === 'Ben')?.stopped.map((stop) => stop.reason)).toEqual(['month']);

    await limits(null, 2_000);
    expect((await send(use(ben, 500))).stopped).toBe('not_set');
    report = await getAppUseReport(now);
    expect(report.everyone.limitMicros).toBeNull();
    expect(report.people.find((person) => person.name === 'Ben')?.stopped.map((stop) => stop.reason).sort()).toEqual(['month', 'not_set']);
  });

  it('leaves out uses on the person’s own key, and last month’s', async () => {
    await send(use(anna, 900, { detail: { toolkit: 'linear', capExempt: true } }), { exempt: true });
    await send(use(anna, 700, { occurredAt: new Date('2030-02-27T10:00:00.000Z') }));
    const report = await getAppUseReport(now);
    expect(report.everyone.usedMicros).toBe(0);
    expect(report.people).toEqual([]);
    expect(await prisma.limitStop.count()).toBe(0);
  });

  it('lists everyone who ran out, however many, and keeps the latest time of a stop that was written late', async () => {
    await limits(1_000_000, 2_000);
    const many = await Promise.all(Array.from({ length: 21 }, () => prisma.user.create({ data: { uuid: randomUUID(), name: 'Many', email: `${randomUUID()}@example.test` } })));
    for (const person of many) await send(use(person.id, 2_000));
    expect((await getAppUseReport(now)).people.filter((person) => person.atLimit)).toHaveLength(21);

    await recordLimitStop({ product: 'apps', personId: anna, botId: 'brick-1', reason: 'person' }, now);
    await recordLimitStop({ product: 'apps', personId: anna, botId: 'brick-1', reason: 'person' }, new Date(now.getTime() - 60_000));
    const report = await getAppUseReport(now);
    expect(report.people.find((person) => person.id === anna)?.stopped).toEqual([{ reason: 'person', times: 2, lastAt: now.toISOString() }]);
  });

  it('keeps no stop for asking whether a route has room', async () => {
    await limits(0, 0);
    expect(await appUseHasRoom(anna, 100, now)).toBe(false);
    expect(await prisma.limitStop.count()).toBe(0);
  });

  it('keeps an App price of 0 written by any version along with the rest of what it writes', async () => {
    const value = async () => (await prisma.appSetting.findUniqueOrThrow({ where: { key: 'meter' } })).value;
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: { appUseMicros: 0, appUseCeilingMicros: 0 } } });
    expect(await value()).toEqual({ appUseMicros: 0, appUseCeilingMicros: 0 });
    expect((await getMeterSettingsStrict()).appUseMicros).toBe(0);
    expect((await saveMeterSettings({ speechCeilingSeconds: 60 }, anna)).appUseMicros).toBe(0);
    expect(await value()).toEqual({ appUseMicros: 0, appUseCeilingMicros: 0, speechCeilingSeconds: 60 });
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: { appUseMicros: 5 } } });
    expect(await value()).toEqual({ appUseMicros: 5 });
  });

  it('keeps historical spending visible without reporting a free next step as stopped', async () => {
    expect(await send(use(anna, 500))).toMatchObject({ recorded: true });
    await saveMeterSettings({ appUseMicros: 0, appUseCeilingMicros: 0, appUseMemberCeilingMicros: 0 }, anna);
    expect(await send(use(anna, 0))).toMatchObject({ recorded: true });
    const report = await getAppUseReport(now);
    expect(report.everyone).toEqual({ usedMicros: 500, limitMicros: 0, atLimit: false });
    expect(report.people).toMatchObject([{ id: anna, usedMicros: 500, atLimit: false, stopped: [] }]);
    expect(await prisma.limitStop.count()).toBe(0);
  });

  it('the stops migration preserves both a free and a paid App price and leaves the other settings alone', async () => {
    const migration = readFileSync('prisma/migrations/20270105100000_limit_stops/migration.sql', 'utf8');
    expect(migration).not.toMatch(/app_settings|appUseMicros|CREATE TRIGGER/i);
    // Run the migration in the temporary schema so the real table and its data stay in place.
    const statement = migration.replace('CREATE TABLE "limit_stops"', 'CREATE TEMP TABLE "limit_stops"').trim().replace(/;$/, ' ON COMMIT DROP;');
    for (const price of [0, 5]) {
      const before = { appUseMicros: price, appUseCeilingMicros: 0 };
      await prisma.$transaction(async (tx) => {
        await tx.appSetting.update({ where: { key: 'meter' }, data: { value: before } });
        await tx.$executeRawUnsafe(statement);
        expect((await tx.appSetting.findUniqueOrThrow({ where: { key: 'meter' } })).value).toEqual(before);
      });
    }
  });

  it('counts the speech used and turned away apart from the Apps', async () => {
    await recordLimitStop({ product: 'speech', personId: anna, botId: 'brick-1', reason: 'month' }, now);
    await recordLimitStop({ product: 'speech', personId: anna, botId: 'brick-1', reason: 'month' }, now);
    const report = await getAppUseReport(now);
    expect(report.speech).toEqual({ usedSeconds: 0, stoppedTimes: 2, lastStoppedAt: now.toISOString() });
    expect(report.people).toEqual([]);
  });

  it('shows a person’s own limit with the extra they were given', async () => {
    await prisma.limitExtra.create({ data: { grantKey: randomUUID(), personId: anna, what: 'apps', amount: BigInt(2_000), startsAt: new Date('2030-03-01T00:00:00Z'), endsAt: new Date('2030-04-01T00:00:00Z'), givenById: ben } });
    await send(use(anna, 3_000));
    await send(use(ben, 500));
    const report = await getAppUseReport(now);
    expect(report.people.map((person) => [person.name, person.usedMicros, person.limitMicros, person.atLimit])).toEqual([['Anna', 3_000, 4_000, false], ['Ben', 500, 2_000, false]]);
    await prisma.limitExtra.deleteMany();
  });

  it('raising a limit lets the next step through at once', async () => {
    await send(use(anna, 2_000));
    expect((await send(use(anna, 500))).stopped).toBe('person');
    await limits(10_000, 3_000);
    expect((await send(use(anna, 500))).recorded).toBe(true);
    expect((await getAppUseReport(now)).people[0]).toMatchObject({ usedMicros: 2_500, atLimit: false });
  });
});
