/**
 * What the Usage page says about goals and tasks (universe-ux #71, step 1), against a real database. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/goal-usage-db.test.ts
 */
import { randomUUID } from 'node:crypto';

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { goalUsage } from '@/lib/goal-usage';
import { goalsRoom } from '@/lib/brick-items';
import { getBrickLimits, getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { memberUsage } from '@/lib/meter-usage';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const provider = `goals-${tag}`;
let made = 0;

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: UNIVERSE_AI_REF } });
  return { id: user.id, uuid: user.uuid, brickId: brick.id, brickName: brick.name };
}
type Person = Awaited<ReturnType<typeof person>>;

const openWindow = (who: Person) => prisma.replyWindow.create({ data: { key: `ua:person:${who.id}`, startedAt: new Date(Date.now() - 60 * 60_000) } });

const replies = (who: Person, count: number, extra: object = {}) =>
  prisma.botsAiUsage.createMany({
    data: Array.from({ length: count }, () => ({ botId: who.brickId, providerId: provider, talkedUserId: who.uuid, talkedPersonId: who.id, talkedGuest: false, timestamp: new Date(Date.now() - 30 * 60_000), ...extra })),
  });

const item = (who: Person, data: object = {}) =>
  prisma.brickItem.create({
    data: { ownerId: who.id, botId: who.brickId, kind: 'watch', words: 'Check my inbox', cadence: { type: 'every', minutes: 60 }, timeZone: 'Asia/Kuwait', nextDueAt: new Date(Date.now() + 60 * 60_000), ...data },
  });

const ran = (itemId: string, data: object = {}) =>
  prisma.brickItemRun.create({ data: { itemId, dueAt: new Date(Date.now() - Math.random() * 1_000_000), revision: 1, leaseUntil: new Date(Date.now() - 1000), state: 'done', ...data } });

run('goals and tasks on the Usage page', () => {
  let total = 0;
  let share = 0;
  beforeAll(async () => {
    await prisma.botsAiProvider.create({ data: { providerId: provider, name: `Goals ${tag}`, type: 'openai', enabled: true, model: 'goal-model' } });
    const [{ signedIn }, { goalsShare }] = await Promise.all([getUniverseAiReplyLimits(), getBrickLimits()]);
    total = signedIn;
    share = Math.max(1, Math.floor((signedIn * goalsShare) / 100));
  });
  afterAll(async () => {
    const bots = await prisma.bot.findMany({ where: { ownerId: { in: people } }, select: { id: true } });
    await prisma.botsAiUsage.deleteMany({ where: { botId: { in: bots.map((bot) => bot.id) } } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: provider } });
    await prisma.replyWindow.deleteMany({ where: { key: { in: people.map((id) => `ua:person:${id}`) } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('says nothing is used and nothing waits before anything has run', async () => {
    const sara = await person('sara');
    await item(sara);
    expect(await goalUsage(sara.id)).toMatchObject({ state: 'ok', total, share, split: { chat: 0, tasks: 0, inFlight: 0 }, resumesAt: null, waiting: [], runs: [], runsToday: { used: 0 }, ownKeyBricks: [] });
    expect((await memberUsage(sara.id)).goals).toMatchObject({ state: 'ok' });
  });

  it('says the share is full while chat still works, lists what waits, and adds up: goal steps and chat replies', async () => {
    const omar = await person('omar');
    await openWindow(omar);
    const held = await item(omar, { heldSince: new Date() });
    const finished = await ran(held.id);
    await replies(omar, share, { channel: 'task', brickRunId: finished.id });
    await replies(omar, 2);
    const now = await goalUsage(omar.id);
    expect(now).toMatchObject({ state: 'share_full', split: { chat: 2, tasks: share, inFlight: 0 } });
    expect(now.waiting).toEqual([expect.objectContaining({ itemId: held.id, reason: 'share_full', words: 'Check my inbox', eligibleAt: now.resumesAt })]);
    expect(now.runs).toEqual([expect.objectContaining({ id: finished.id, steps: share, running: false, manual: false, brickName: omar.brickName })]);
    expect(now.runs.reduce((sum, one) => sum + one.steps, 0) + now.split.chat).toBe(now.split.chat + now.split.tasks);
    // The same answer the run check gives
    expect((await goalsRoom(omar.id)).ok).toBe(false);
  });

  it('says the window is full when chat used it all', async () => {
    const lina = await person('lina');
    await openWindow(lina);
    await item(lina, { heldSince: new Date() });
    await replies(lina, total);
    const now = await goalUsage(lina.id);
    expect(now.state).toBe('window_full');
    expect(now.waiting.map((one) => one.reason)).toEqual(['window_full']);
  });

  it('says the runs of a day are used up while the window has room, and when one is free again', async () => {
    const kai = await person('kai');
    const { runsPerDay } = await getBrickLimits();
    const done = await item(kai);
    const oldest = new Date(Date.now() - 20 * 60 * 60_000);
    await ran(done.id, { claimedAt: oldest });
    for (let n = 1; n < runsPerDay; n += 1) await ran(done.id, { claimedAt: new Date(Date.now() - 60 * 60_000) });
    const due = await item(kai, { nextDueAt: new Date(Date.now() - 60_000) });
    const now = await goalUsage(kai.id);
    expect(now).toMatchObject({ state: 'ok', runsToday: { used: runsPerDay, max: runsPerDay } });
    expect(now.waiting).toEqual([expect.objectContaining({ itemId: due.id, reason: 'daily_runs', eligibleAt: new Date(oldest.getTime() + 24 * 60 * 60_000).toISOString() })]);
  });

  it('counts nothing of a Brick on the person’s own key, and names it', async () => {
    const noor = await person('noor');
    await openWindow(noor);
    await prisma.bot.update({ where: { id: noor.brickId }, data: { aiProviderRef: `key:${tag}` } });
    await item(noor, { heldSince: new Date() });
    await replies(noor, total, { keyOwnerId: noor.id });
    const now = await goalUsage(noor.id);
    expect(now).toMatchObject({ state: 'ok', waiting: [], split: { chat: 0, tasks: 0, inFlight: 0 }, ownKeyBricks: [{ id: noor.brickId, name: noor.brickName }] });
  });

  it('holds a place for a run that is still going, and shows it', async () => {
    const ali = await person('ali');
    await openWindow(ali);
    const going = await item(ali);
    const claimed = await ran(going.id, { state: 'claimed', leaseUntil: new Date(Date.now() + 60_000), manual: true });
    const now = await goalUsage(ali.id);
    expect(now.split).toEqual({ chat: 0, tasks: 0, inFlight: 1 });
    expect(now.runs).toEqual([expect.objectContaining({ id: claimed.id, running: true, manual: true, steps: 0 })]);
  });

  it('says it cannot be read, rather than show a made-up bar, and leaves the rest of the page', async () => {
    const zed = await person('zed');
    const broken = jest.spyOn(prisma.brickItemRun, 'count').mockRejectedValueOnce(new Error('down'));
    const page = await memberUsage(zed.id);
    broken.mockRestore();
    expect(page.goals).toEqual({ unavailable: true });
    expect(page.chat.unavailable).toBeUndefined();
  });
});
