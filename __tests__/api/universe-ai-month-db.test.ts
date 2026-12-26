/**
 * Universe AI's monthly total for everyone (approved 26 Dec 2026), against a real database. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/universe-ai-month-db.test.ts
 */
import { randomUUID } from 'node:crypto';

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { claimWork, goalsRoom, markHeldTold, NORMAL_LOOK } from '@/lib/brick-items';
import { ACCEPTS_ALL } from '@/lib/brick-server-accepts';
import { getBrickLimits, getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { saveMeterSettings } from '@/lib/meter';
import { monthOf } from '@/lib/meter-values';
import { tellUniverseAiMonth, universeAiMonth } from '@/lib/universe-ai-month';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
let made = 0;

const HOUR = 3_600_000;
// A moment in the middle of a month, so "a day ago" is in the same month and the month's end is days away
const now = new Date(Date.UTC(2027, 2, 15, 12, 0));
const ago = (hours: number) => new Date(now.getTime() - hours * HOUR);

async function person(name: string, email?: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: email ?? `${unique}@example.test`, name, matrixChatId: `@${unique}:example.test` } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: UNIVERSE_AI_REF } });
  return { id: user.id, uuid: user.uuid, brickId: brick.id };
}
type Person = Awaited<ReturnType<typeof person>>;

const watch = (who: Person, data: object = {}) =>
  prisma.brickItem.create({
    data: { ownerId: who.id, botId: who.brickId, kind: 'watch', words: 'Tell me about refunds', condition: 'a customer asks for a refund', cadence: { type: 'every', minutes: 60 }, timeZone: 'Asia/Kuwait', nextDueAt: ago(0.01), ...data },
  });

const ran = (itemId: string, claimedAt: Date, data: object = {}) =>
  prisma.brickItemRun.create({ data: { itemId, dueAt: claimedAt, claimedAt, revision: 1, leaseUntil: claimedAt, state: 'done', attempts: 1, universeAi: true, ...data } });

const spend = (costMicros: number | null, data: object = {}) =>
  prisma.meterEvent.create({
    data: { eventId: `month-${tag}-${randomUUID()}`, kind: 'model_call', pool: 'chat', occurredAt: ago(2), personKey: `person:${tag}`, payerKind: 'universe', quantity: 1, unit: 'call', costMicros, basis: costMicros === null ? 'unknown' : 'estimated', ...data },
  });

const total = (micros: number | null) => saveMeterSettings({ universeAiMonthMicros: micros }, 'admin');
const claim = () => claimWork(now);
const mine = <T extends { itemId: string }>(list: T[], id: string) => list.filter((one) => one.itemId === id);

run('the monthly total for Universe AI', () => {
  beforeAll(async () => {
    await prisma.meterEvent.deleteMany({ where: { occurredAt: { gte: monthOf(now).start, lt: monthOf(now).end } } });
  });
  afterEach(async () => {
    await prisma.brickItem.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.meterEvent.deleteMany({ where: { eventId: { startsWith: `month-${tag}-` } } });
    await total(null);
    delete process.env.SUPER_ADMINS;
  });
  afterAll(async () => {
    await prisma.replyWindow.deleteMany({ where: { key: { in: people.map((id) => `ua:person:${id}`) } } });
    await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: { in: people } } });
    await prisma.userNotice.deleteMany({ where: { userId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('adds up what Universe paid this month, counts calls with no price apart, and is not full with no total', async () => {
    await spend(2_000_000);
    await spend(500_000, { kind: 'speech', unit: 'second' });
    await spend(null);
    // Not Universe's money, another pool, and last month
    await spend(9_000_000, { payerKind: 'person' });
    await spend(9_000_000, { pool: 'computer', kind: 'computer_time' });
    await spend(9_000_000, { occurredAt: new Date(monthOf(now).start.getTime() - 1000) });
    expect(await universeAiMonth(now, prisma, true)).toMatchObject({ limitMicros: null, spentMicros: 2_500_000, unpriced: 1, full: false });
    await total(2_500_000);
    expect(await universeAiMonth(now)).toMatchObject({ full: true, end: monthOf(now).end });
    await total(2_600_000);
    expect(await universeAiMonth(now)).toMatchObject({ full: false });
  });

  it('tells the super admins once at each step, the highest reached', async () => {
    const boss = await person('boss');
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: boss.id } });
    process.env.SUPER_ADMINS = email!.toUpperCase();
    const notices = () => prisma.userNotice.findMany({ where: { userId: boss.id, kind: 'universe_ai_month' }, orderBy: { createdAt: 'asc' } });
    await total(10_000_000);
    await spend(4_000_000);
    await tellUniverseAiMonth(await universeAiMonth(now));
    expect(await notices()).toHaveLength(0);
    await spend(1_000_000);
    await tellUniverseAiMonth(await universeAiMonth(now));
    await tellUniverseAiMonth(await universeAiMonth(now));
    expect((await notices()).map((one) => one.title)).toEqual(['Universe AI is at 50% of this month’s total']);
    await spend(6_000_000);
    await claim();
    const said = await notices();
    expect(said.map((one) => one.title)).toEqual(['Universe AI is at 50% of this month’s total', 'Universe AI reached this month’s total']);
    expect(said[1].body).toBe('$11 of $10 this month. Watches and tasks on Universe AI now run once a day. Chat goes on, so the cost can still go past this.');
  });

  it('runs a watch once a day while the total is reached, and says so once for each Brick', async () => {
    const sara = await person('sara');
    await total(1_000_000);
    await spend(1_000_000);
    const first = await watch(sara);
    await ran(first.id, ago(2));
    const second = await watch(sara, { words: 'Another thing' });
    await ran(second.id, ago(3));

    const got = await claim();
    expect(mine(got.runs, first.id)).toHaveLength(0);
    expect(mine(got.runs, second.id)).toHaveLength(0);
    // Put off to a day after its own last run
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: first.id } })).nextDueAt).toEqual(new Date(ago(2).getTime() + 24 * HOUR));
    const slow = got.held.filter((one) => one.brickId === sara.brickId);
    expect(slow).toEqual([expect.objectContaining({ slow: true, userId: sara.uuid, resumesAt: monthOf(now).end.toISOString() })]);
    expect(slow[0].facts).toBeUndefined();

    // Unconfirmed: handed out again after the retry interval, as the same message; confirmed: never again
    expect((await claimWork(new Date(now.getTime() + 1000))).held.filter((one) => one.brickId === sara.brickId)).toHaveLength(0);
    const again = (await claimWork(new Date(now.getTime() + 2 * HOUR))).held.filter((one) => one.brickId === sara.brickId);
    expect(again).toEqual([expect.objectContaining({ delivery: slow[0].delivery, waitId: slow[0].waitId })]);
    expect(await markHeldTold(again[0].itemId, again[0].waitId)).toEqual({ ok: true, told: true });
    expect((await claimWork(new Date(now.getTime() + 4 * HOUR))).held.filter((one) => one.brickId === sara.brickId)).toHaveLength(0);
  });

  it('keeps a timed task at its hour, and runs one that has not run today', async () => {
    const huda = await person('huda');
    await total(1_000_000);
    await spend(1_000_000);
    const yesterday = await watch(huda);
    await ran(yesterday.id, ago(23));
    const fresh = await watch(huda, { words: 'New one' });
    const got = await claim();
    expect(mine(got.runs, yesterday.id)).toHaveLength(1);
    expect(mine(got.runs, fresh.id)).toHaveLength(1);
    expect(got.held.filter((one) => one.brickId === huda.brickId)).toHaveLength(0);
  });

  it('slows nothing under the total, and never a reminder', async () => {
    const omar = await person('omar');
    await total(2_000_000);
    await spend(1_000_000);
    const item = await watch(omar);
    await ran(item.id, ago(2));
    expect(mine((await claim()).runs, item.id)).toHaveLength(1);
    await spend(1_000_000);
    const reminder = await watch(omar, { kind: 'reminder', condition: null, words: 'Call the bank' });
    await ran(reminder.id, ago(2), { universeAi: false });
    expect(mine((await claim()).runs, reminder.id)).toHaveLength(1);
  });

  it('keeps the line for a bot server that can say it', async () => {
    const rana = await person('rana');
    await total(1_000_000);
    await spend(1_000_000);
    const item = await watch(rana);
    await ran(item.id, ago(2));
    const older = await claimWork(now, undefined, undefined, undefined, { ...ACCEPTS_ALL, slowNotice: false });
    expect(mine(older.held, item.id)).toHaveLength(0);
    expect(mine((await claim()).held, item.id)).toHaveLength(1);
  });

  it('starts a new look only with room for a normal one, and lets a smaller share start one', async () => {
    const lina = await person('lina');
    const [{ signedIn }, { goalsShare }] = await Promise.all([getUniverseAiReplyLimits(), getBrickLimits()]);
    const share = Math.max(1, Math.floor((signedIn * goalsShare) / 100));
    await prisma.replyWindow.create({ data: { key: `ua:person:${lina.id}`, startedAt: ago(1) } });
    const used = (count: number) =>
      prisma.botsAiUsage.createMany({ data: Array.from({ length: count }, () => ({ botId: lina.brickId, providerId: UNIVERSE_AI_REF, talkedUserId: lina.uuid, talkedPersonId: lina.id, talkedGuest: false, channel: 'task', timestamp: ago(0.5) })) });
    await used(share - NORMAL_LOOK + 1);
    // Room for one more step, not for a look
    expect((await goalsRoom(lina.id, now)).ok).toBe(true);
    expect((await goalsRoom(lina.id, now, prisma, undefined, '', NORMAL_LOOK)).ok).toBe(false);
    const item = await watch(lina);
    const got = await claim();
    expect(mine(got.runs, item.id)).toHaveLength(0);
    expect(mine(got.held, item.id)).toEqual([expect.objectContaining({ facts: expect.objectContaining({ reason: 'share_full' }) })]);
  });
});
