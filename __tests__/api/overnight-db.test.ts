/**
 * "Go over our chats at night" (universe-ux #135), against a real database: one per Brick, run like their goals and tasks but
 * saying nothing, its notes on the Brick's page, gone on Stop and on Forget. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/overnight-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { saveServerLimits } from '@/lib/bot-limits';
import { createBrick } from '@/lib/brick-create';
import { claimWork, finishRun, listItems } from '@/lib/brick-items';
import { forgetItemKey } from '@/lib/bot-memory-person';
import { GET as brickState, POST as setThroughBrick } from '@/app/api/bots/[id]/overnight/route';
import { GET as myOvernight, DELETE as stopMine } from '@/app/api/me/overnight/route';
import { forgetFact, saveFact } from '@/lib/shared-facts';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const SERVICE_TOKEN = 'service-secret';
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string }> = {};
let atlas = '';

const as = (who: string, path: string, method = 'GET') => {
  session.mockResolvedValue({ id: people[who].id, uuid: people[who].uuid, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: false });
  return new NextRequest(`http://localhost${path}`, { method });
};
const brickParams = () => ({ params: Promise.resolve({ id: atlas }) });
const ask = (who: string, on: boolean) =>
  setThroughBrick(new NextRequest(`http://localhost/api/bots/${atlas}/overnight`, { method: 'POST', headers: { authorization: `Bearer ${SERVICE_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ userId: people[who].uuid, on, timeZone: 'Asia/Kuwait' }) }), brickParams());
const page = async (who = 'lina') => (await (await myOvernight(as(who, `/api/me/overnight?botId=${atlas}`))).json()) as { on: boolean; notes: { text: string; kind: string; fact?: string }[] };

/** The night falls due now, and the bot server takes it. */
async function claimNight(kinds: ('dream' | 'reminder')[] = ['dream']) {
  await prisma.brickItem.updateMany({ where: { botId: atlas, kind: 'dream', state: 'on' }, data: { nextDueAt: new Date(Date.now() - 60_000) } });
  const work = await claimWork(new Date(), 50, 200, kinds);
  return { run: work.runs.find((one) => one.brickId === atlas), held: work.held.filter((one) => one.brickId === atlas), failed: work.failed.filter((one) => one.brickId === atlas) };
}
const NOTES = [
  { text: 'You asked for short answers twice.', kind: 'save' as const, fact: 'Lina likes short answers.' },
  { text: 'You left a question open: which day for the picnic?', kind: 'open' as const },
];

run('going over chats at night (real database)', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    for (const name of ['lina', 'omar']) {
      const user = await prisma.user.create({ data: { uuid: `${name}-night-${tag}`, email: `${name}-night-${tag}@example.test`, name } });
      people[name] = { id: user.id, uuid: user.uuid };
    }
    atlas = (await createBrick({ ownerId: people.lina.id, name: 'Atlas' })).id;
  });

  afterAll(async () => {
    await prisma.bot.deleteMany({ where: { id: atlas } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.brickItem.deleteMany({ where: { botId: atlas } });
    await prisma.ownerFact.deleteMany({ where: { ownerId: people.lina.id } });
  });

  it('starts once on the owner’s yes, and is not one of their goals and tasks', async () => {
    expect(await page()).toEqual({ on: false, notes: [], notesAt: null });
    expect((await ask('omar', true)).status).toBe(404);
    expect((await ask('lina', true)).status).toBe(200);
    expect((await ask('lina', true)).status).toBe(200);
    expect(await prisma.brickItem.count({ where: { botId: atlas, kind: 'dream' } })).toBe(1);
    expect((await page()).on).toBe(true);
    const state = await brickState(new NextRequest(`http://localhost/api/bots/${atlas}/overnight?userId=${people.lina.uuid}`, { headers: { authorization: `Bearer ${SERVICE_TOKEN}` } }), brickParams());
    expect(await state.json()).toEqual({ on: true });
    const listed = await listItems(atlas, people.lina.uuid);
    expect(listed.ok && listed.items).toEqual([]);
  });

  it('keeps the notes a night left, hands the next night where to read from, and says nothing', async () => {
    await ask('lina', true);
    const first = (await claimNight()).run!;
    expect(first).toMatchObject({ kind: 'dream', since: null });
    const done = await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'quiet', notes: NOTES });
    expect(done).toMatchObject({ ok: true, tellPerson: false, askPerson: null });
    expect((await page()).notes).toEqual(NOTES);
    expect((await page('omar')).notes).toEqual([]);

    // A night with nothing new leaves the last notes where they are
    await prisma.brickItemRun.updateMany({ where: { id: first.runId }, data: { dueAt: new Date(Date.now() - 86_400_000) } });
    const second = (await claimNight()).run!;
    expect(second.since).toEqual(expect.any(String));
    await finishRun(second.runId, { attempt: second.attempt, state: 'done', outcome: 'quiet' });
    expect((await page()).notes).toEqual(NOTES);
  });

  it('waits silently for a scheduled night when the daily allowance is full', async () => {
    const previous = await prisma.appSetting.findUnique({ where: { key: 'bot-limits' } });
    await saveServerLimits({ bricks: { runsPerDay: 1 } }, people.lina.id);
    try {
      await ask('lina', true);
      const first = (await claimNight()).run!;
      await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'quiet' });
      await prisma.brickItemRun.update({ where: { id: first.runId }, data: { dueAt: new Date(Date.now() - 86_400_000) } });
      expect(await claimNight()).toEqual({ run: undefined, failed: [], held: [] });
      const night = await prisma.brickItem.findUniqueOrThrow({ where: { id: first.itemId } });
      expect(night.heldSince).toBeNull();
      expect(night.nextDueAt!.getTime()).toBeGreaterThan(Date.now());
      expect(night.nextDueAt!.toISOString()).toContain('T00:00:00.000Z');
    } finally {
      if (previous) await prisma.appSetting.update({ where: { key: 'bot-limits' }, data: { value: previous.value as never } });
      else await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
    }
  });

  it('never hands a night to a bot server that did not ask for it, and never tells of one that failed', async () => {
    await ask('lina', true);
    expect((await claimNight(['reminder'])).run).toBeUndefined();
    const night = (await claimNight()).run!;
    await prisma.brickItem.update({ where: { id: night.itemId }, data: { failuresInRow: 20 } });
    expect(await finishRun(night.runId, { attempt: night.attempt, state: 'failed', error: 'No answer' })).toMatchObject({ ok: true, tellPerson: false });
  });

  it('drops the notes on Forget, and a night that started before it writes none', async () => {
    await ask('lina', true);
    const first = (await claimNight()).run!;
    await finishRun(first.runId, { attempt: first.attempt, state: 'done', notes: NOTES });
    await forgetItemKey(atlas, people.lina.uuid, 'pref:coffee', 'pref');
    expect((await page()).notes).toEqual([]);

    await prisma.brickItemRun.updateMany({ where: { id: first.runId }, data: { dueAt: new Date(Date.now() - 86_400_000) } });
    const second = (await claimNight()).run!;
    await forgetItemKey(atlas, people.lina.uuid, 'pref:tea', 'pref');
    await finishRun(second.runId, { attempt: second.attempt, state: 'done', notes: NOTES });
    expect((await page()).notes).toEqual([]);
  });

  it('writes no notes from a night that was stopped while it ran, and offers no forgotten fact again', async () => {
    await ask('lina', true);
    const first = (await claimNight()).run!;
    await stopMine(as('lina', `/api/me/overnight?botId=${atlas}`, 'DELETE'));
    await finishRun(first.runId, { attempt: first.attempt, state: 'done', notes: NOTES });
    expect((await page()).notes).toEqual([]);

    await ask('lina', true);
    const second = (await claimNight()).run!;
    await finishRun(second.runId, { attempt: second.attempt, state: 'done', notes: NOTES });
    const saved = await saveFact(people.lina.id, { text: 'Lina likes short answers.' });
    expect((await page()).notes).toEqual(NOTES);
    await forgetFact(people.lina.id, 'fact' in saved ? saved.fact.id : '');
    expect((await page()).notes).toEqual([NOTES[1]]);
  });

  it('stops from the page or the chat, and Stop keeps the notes it already left', async () => {
    await ask('lina', true);
    const night = (await claimNight()).run!;
    await finishRun(night.runId, { attempt: night.attempt, state: 'done', notes: NOTES });
    expect((await stopMine(as('omar', `/api/me/overnight?botId=${atlas}`, 'DELETE'))).status).toBe(200);
    expect((await page()).on).toBe(true);
    await stopMine(as('lina', `/api/me/overnight?botId=${atlas}`, 'DELETE'));
    expect(await page()).toMatchObject({ on: false, notes: NOTES });
    expect((await claimNight()).run).toBeUndefined();
    await ask('lina', true);
    await ask('lina', false);
    expect((await page()).on).toBe(false);
  });
});
