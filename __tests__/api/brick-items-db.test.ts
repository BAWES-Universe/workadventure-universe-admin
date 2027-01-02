/**
 * Goals and tasks (game #2002) against a real database: what only the database can show. One due time runs once, however
 * many servers ask at the same moment; paused, done, deleted, a deleted Brick and a Brick switched off run nothing; an
 * outage gives one catch-up and never a backlog; a change stops work that already started; an account that never asked
 * for one has nothing. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-items-db.test.ts
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { deleteBrick, undoBrickDelete } from '@/lib/brick-delete';
import { makeBrick } from '@/lib/brick-make';
import { saveServerLimits } from '@/lib/bot-limits';
import { saveException } from '@/lib/credit-rules';
import { itemsForScreen } from '@/lib/brick-item-screens';
import { Prisma } from '@prisma/client';
import { recheckIfDue } from '@/lib/ai-key-health';
import { askRefusedModelsIfDue } from '@/lib/ai-key-model-marks';
import { PAID_BY_UNIVERSE_SQL, paidByUniverse, changeItem, checkRun, claimDueRuns, createItem, deliveredSchema, finishRun, itemSettings, keepWorkweek, listItems, markDelivered, markHeldTold, markTold, wordFor, claimWork, goalsRoom, markAsked, readItem, runReportSchema, wakeWaitingItems, type NewItemInput } from '@/lib/brick-items';
import { recordGrant } from '@/lib/meter-grants';
import { checkReplyAllowance, windowStart } from '@/lib/reply-limits';

// A Down key's check calls its provider: here only that it was asked for is looked at
jest.mock('@/lib/ai-key-health', () => ({ ...jest.requireActual('@/lib/ai-key-health'), recheckIfDue: jest.fn(async (key) => key) }));

// Marked models are asked at their provider: here only that it was asked for is looked at
jest.mock('@/lib/ai-key-model-marks', () => ({ ...jest.requireActual('@/lib/ai-key-model-marks'), askRefusedModelsIfDue: jest.fn(async () => undefined) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Thursday 12 Nov 2026, 9:00 in Kuwait
const NOW = new Date('2026-11-12T06:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

async function person(name: string, zone: string | null = 'Asia/Kuwait') {
  const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  people.push(user.id);
  if (zone) await prisma.userPreference.create({ data: { userId: user.id, key: 'timeZone', value: zone } });
  const { brick } = await ensureDefaultBrick(user.id);
  return { id: user.id, uuid: user.uuid, email: user.email!, brickId: brick!.id };
}

const remind = (over: Partial<NewItemInput> = {}): NewItemInput => ({
  userId: '',
  kind: 'reminder',
  words: 'Call the dentist',
  cadence: { type: 'once', at: at(HOUR).toISOString() },
  ...over,
});

async function set(who: { uuid: string; brickId: string }, over: Partial<NewItemInput> = {}, now = NOW) {
  const answer = await createItem(who.brickId, { ...remind(over), userId: who.uuid }, now);
  if (!answer.ok) throw new Error(`could not set it: ${answer.error}`);
  return answer.item;
}

const runsOf = (itemId: string) => prisma.brickItemRun.findMany({ where: { itemId }, orderBy: { claimedAt: 'asc' } });

run('goals and tasks, in a real database', () => {
  beforeAll(async () => {
    // Settings are the starting ones: 20 at once, 30 minutes shortest, 24 runs a day, 10 minutes a run, 15 minutes late
    await prisma.appSetting.deleteMany({ where: { key: 'server-limits' } }).catch(() => undefined);
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('sets a reminder for the owner only, in the zone kept for them, and refuses what cannot be set with a reason the Brick can say', async () => {
    const sara = await person('sara');
    const lina = await person('lina');
    const item = await set(sara);
    expect(item).toMatchObject({ kind: 'reminder', state: 'on', setBy: 'you', timeZone: 'Asia/Kuwait', revision: 1, nextDueAt: at(HOUR).toISOString() });

    // Someone else's chat, a name nobody has, and a Brick that does not exist are all the same "not found"
    expect(await createItem(sara.brickId, { ...remind(), userId: lina.uuid }, NOW)).toMatchObject({ ok: false, status: 404 });
    expect(await createItem(sara.brickId, { ...remind(), userId: 'nobody' }, NOW)).toMatchObject({ ok: false, status: 404 });
    expect(await listItems(sara.brickId, lina.uuid)).toMatchObject({ ok: false, status: 404 });
    expect(await readItem(sara.brickId, item.id, lina.uuid)).toMatchObject({ ok: false, status: 404 });

    // No zone is kept for this person: the Brick has to ask, nothing is guessed
    const nina = await person('nina', null);
    expect(await createItem(nina.brickId, { ...remind(), userId: nina.uuid }, NOW)).toMatchObject({ ok: false, status: 422, code: 'needs_time_zone' });
    expect(await createItem(nina.brickId, { ...remind(), userId: nina.uuid, timeZone: 'Europe/London' }, NOW)).toMatchObject({ ok: true });

    expect(await createItem(sara.brickId, { ...remind({ cadence: { type: 'once', at: at(-HOUR).toISOString() } }), userId: sara.uuid }, NOW)).toMatchObject({ ok: false, code: 'past' });
    expect(await createItem(sara.brickId, { ...remind({ kind: 'watch', condition: 'The price drops', cadence: { type: 'every', minutes: 5 } }), userId: sara.uuid }, NOW)).toMatchObject({ ok: false, status: 422, code: 'too_often', limit: 30 });
    expect(await createItem(sara.brickId, { ...remind({ kind: 'watch', cadence: { type: 'every', minutes: 60 } }), userId: sara.uuid }, NOW)).toMatchObject({ ok: false, status: 400 });
    expect(await createItem(sara.brickId, { ...remind({ kind: 'goal', outcome: 'A visa', cadence: { type: 'none' } }), userId: sara.uuid }, NOW)).toMatchObject({ ok: false, code: 'needs_wait' });
    expect(await createItem(sara.brickId, { ...remind({ cadence: { type: 'every', minutes: 60 } }), userId: sara.uuid }, NOW)).toMatchObject({ ok: false, status: 400 });
  });

  it('keeps the person’s zone and workdays, and never guesses either', async () => {
    const omar = await person('omar', null);
    expect(await itemSettings(omar.brickId, omar.uuid)).toMatchObject({ ok: true, timeZone: null, workdays: null });
    await prisma.userPreference.create({ data: { userId: omar.id, key: 'timeZone', value: 'Asia/Kuwait' } });
    expect(await keepWorkweek(omar.brickId, omar.uuid, [4, 0, 1, 2, 3])).toEqual({ ok: true, workdays: [0, 1, 2, 3, 4] });
    expect(await keepWorkweek(omar.brickId, omar.uuid, [])).toMatchObject({ ok: false, status: 400 });
    expect(await itemSettings(omar.brickId, omar.uuid)).toMatchObject({ ok: true, timeZone: 'Asia/Kuwait', workdays: [0, 1, 2, 3, 4], limits: { shortestRepeat: 30 } });
  });

  it('stops at the most goals and tasks a person can have, counting paused ones and not done ones', async () => {
    const hadi = await person('hadi');
    await saveServerLimits({ bricks: { itemsPerPerson: 2 } }, hadi.id);
    try {
      const first = await set(hadi);
      await set(hadi);
      expect(await createItem(hadi.brickId, { ...remind(), userId: hadi.uuid }, NOW)).toMatchObject({ ok: false, status: 422, code: 'too_many', limit: 2 });
      // Two at the same moment never both take the last place
      await changeItem(hadi.brickId, first.id, { userId: hadi.uuid, action: 'done' }, NOW);
      const both = await Promise.all([1, 2, 3].map(() => createItem(hadi.brickId, { ...remind(), userId: hadi.uuid }, NOW)));
      expect(both.filter((answer) => answer.ok)).toHaveLength(1);
    } finally {
      await saveServerLimits({ bricks: { itemsPerPerson: 20 } }, hadi.id);
    }
  });

  it('runs one due time once, however many servers ask at the same moment, and never again', async () => {
    const maya = await person('maya');
    const item = await set(maya);
    expect(await claimDueRuns(at(HOUR - MIN))).toEqual([]);
    const batches = await Promise.all([1, 2, 3, 4, 5, 6].map(() => claimDueRuns(at(HOUR + MIN))));
    const mine = batches.flat().filter((one) => one.itemId === item.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: 'reminder', userId: maya.uuid, brickId: maya.brickId, late: false, fresh: false, attempt: 1, revision: 1, timeZone: 'Asia/Kuwait' });
    expect(await runsOf(item.id)).toHaveLength(1);
    // Asked again, nothing new is made for this due time (a run nobody reported can only be handed out again, with the same id)
    for (const when of [at(HOUR + 2 * MIN), at(DAY)]) {
      expect((await claimDueRuns(when)).filter((one) => one.itemId === item.id && one.runId !== mine[0].runId)).toEqual([]);
    }
    expect(await runsOf(item.id)).toHaveLength(1);
  });

  it('the database itself refuses a second run for one due time', async () => {
    const zed = await person('zed');
    const item = await set(zed);
    const [claimed] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    await expect(prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: new Date(claimed.dueAt), revision: 1, leaseUntil: at(DAY) } })).rejects.toThrow();
  });

  it('runs nothing once it is paused, done or deleted, and nothing for a Brick that is off', async () => {
    const lena = await person('lena');
    const paused = await set(lena);
    const done = await set(lena);
    const deleted = await set(lena);
    const kept = await set(lena);
    await changeItem(lena.brickId, paused.id, { userId: lena.uuid, action: 'pause' }, NOW);
    await changeItem(lena.brickId, done.id, { userId: lena.uuid, action: 'done', result: 'Did it myself' }, NOW);
    await changeItem(lena.brickId, deleted.id, { userId: lena.uuid, action: 'delete' }, NOW);
    expect((await prisma.brickItem.findUnique({ where: { id: paused.id } }))).toMatchObject({ state: 'paused', nextDueAt: null, revision: 2 });
    const ran = (await claimDueRuns(at(HOUR + MIN))).filter((one) => [paused.id, done.id, deleted.id, kept.id].includes(one.itemId));
    expect(ran.map((one) => one.itemId)).toEqual([kept.id]);
    for (const id of [paused.id, done.id, deleted.id]) expect(await runsOf(id)).toHaveLength(0);
    // Resume: it is due again from the person’s word, not from the past
    const resumed = await changeItem(lena.brickId, paused.id, { userId: lena.uuid, action: 'resume' }, at(HOUR + 5 * MIN));
    expect(resumed).toMatchObject({ ok: true, item: { state: 'on', revision: 3 } });
    // A Brick that is switched off runs nothing, and nothing is set for it
    const off = await set(lena, { cadence: { type: 'once', at: at(3 * HOUR).toISOString() } });
    await prisma.bot.update({ where: { id: lena.brickId }, data: { enabled: false } });
    expect((await claimDueRuns(at(3 * HOUR + MIN))).filter((one) => one.itemId === off.id)).toEqual([]);
    expect(await createItem(lena.brickId, { ...remind(), userId: lena.uuid }, NOW)).toMatchObject({ ok: false, status: 409, code: 'off' });
    await prisma.bot.update({ where: { id: lena.brickId }, data: { enabled: true } });
    expect((await claimDueRuns(at(3 * HOUR + 2 * MIN))).filter((one) => one.itemId === off.id)).toHaveLength(1);
  });

  it('pauses everything when its Brick is deleted, and Undo does not switch any of it back on', async () => {
    const rami = await person('rami');
    const second = await makeBrick(rami.id, { name: 'Garden Brick' });
    const a = await set({ uuid: rami.uuid, brickId: second.id }, { words: 'Water the plants', cadence: { type: 'daily', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] } });
    const finished = await set({ uuid: rami.uuid, brickId: second.id });
    await changeItem(second.id, finished.id, { userId: rami.uuid, action: 'done' }, NOW);
    const other = await set(rami);
    await deleteBrick(second.id, rami.id, NOW);
    expect(await prisma.brickItem.findUnique({ where: { id: a.id } })).toMatchObject({ state: 'paused', pausedBy: 'brick_deleted', nextDueAt: null, revision: 2 });
    expect(await prisma.brickItem.findUnique({ where: { id: finished.id } })).toMatchObject({ state: 'done' });
    expect(await prisma.brickItem.findUnique({ where: { id: other.id } })).toMatchObject({ state: 'on' });
    await undoBrickDelete(second.id, rami.id, at(HOUR));
    expect(await prisma.brickItem.findUnique({ where: { id: a.id } })).toMatchObject({ state: 'paused', nextDueAt: null });
    expect((await claimDueRuns(at(2 * DAY))).filter((one) => one.itemId === a.id)).toEqual([]);
    // Only the owner can switch it on, with the Brick back on
    expect(await changeItem(second.id, a.id, { userId: rami.uuid, action: 'resume' }, at(2 * HOUR))).toMatchObject({ ok: true, item: { state: 'on' } });
  });

  it('resuming a goal after its Brick was deleted and given back brings its checks back too', async () => {
    const dot = await person('dot');
    const second = await makeBrick(dot.id, { name: 'Trip Brick' });
    const via = { uuid: dot.uuid, brickId: second.id };
    const goal = await set(via, { kind: 'goal', words: 'Plan the trip', outcome: 'Booked', cadence: { type: 'every', minutes: 60 } });
    const check = await createItem(second.id, { userId: dot.uuid, kind: 'watch', words: 'Flights', condition: 'It drops', cadence: { type: 'every', minutes: 60 }, parentId: goal.id }, NOW);
    if (!check.ok) throw new Error('expected the check');
    await deleteBrick(second.id, dot.id, NOW);
    await undoBrickDelete(second.id, dot.id, at(HOUR));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: check.item.id } })).toMatchObject({ state: 'paused' });
    await changeItem(second.id, goal.id, { userId: dot.uuid, action: 'resume' }, at(2 * HOUR));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: check.item.id } })).toMatchObject({ state: 'on', pausedBy: null, nextDueAt: at(3 * HOUR) });
  });

  it('a check that keeps to hours runs only inside them, also when it comes late', async () => {
    const huda = await person('huda-hours');
    const watch = await set(huda, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 240, from: '08:00', to: '23:00' } });
    // Set at 9:00 in Kuwait: the next one is 12:00
    expect(watch.nextDueAt).toBe(at(3 * HOUR).toISOString());
    // Down until 2 AM: nothing runs at night, it waits for 8 AM
    expect((await claimDueRuns(at(17 * HOUR))).filter((one) => one.itemId === watch.id)).toEqual([]);
    expect(await runsOf(watch.id)).toHaveLength(0);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).nextDueAt).toEqual(at(23 * HOUR));
    expect((await claimDueRuns(at(23 * HOUR + MIN))).filter((one) => one.itemId === watch.id)).toHaveLength(1);
  });

  it('a run of a check with hours that was never reported is not handed out again at night', async () => {
    const noor = await person('noor-hours');
    const watch = await set(noor, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 240, from: '08:00', to: '23:00' } });
    // Handed out at 12:00, the bot server goes down, and asks again at 3:00 the next morning
    const [run] = (await claimDueRuns(at(3 * HOUR))).filter((one) => one.itemId === watch.id);
    expect(run).toBeDefined();
    expect((await claimDueRuns(at(18 * HOUR))).filter((one) => one.itemId === watch.id)).toEqual([]);
    expect((await runsOf(watch.id)).map((one) => one.state)).toEqual(['dropped']);
    // At 8:00 it is taken back as that same run: its message may have gone out unreported, so the bot server looks it up before saying it
    const [again] = (await claimDueRuns(at(23 * HOUR + MIN))).filter((one) => one.itemId === watch.id);
    expect(again).toMatchObject({ runId: run.runId, attempt: 2 });
    expect((await runsOf(watch.id)).map((one) => one.state)).toEqual(['claimed']);
  });

  it('a check with hours whose last try ran out at night is given up, and says so only in its hours', async () => {
    const dana = await person('dana-hours');
    const item = await set(dana, { kind: 'schedule', words: 'Morning news', cadence: { type: 'every', minutes: 240, from: '08:00', to: '23:00' } });
    const mine = <T extends { itemId: string }>(all: T[]) => all.filter((one) => one.itemId === item.id);
    for (const attempt of [1, 2, 3]) expect(mine(await claimDueRuns(at(3 * HOUR + (attempt - 1) * 20 * MIN)))).toMatchObject([{ attempt }]);
    // 3 AM: no fourth try, and nothing said
    const night = await claimWork(at(18 * HOUR));
    expect(mine(night.runs)).toEqual([]);
    expect(mine(night.failed)).toEqual([]);
    expect((await runsOf(item.id))[0]).toMatchObject({ state: 'failed', attempts: 3 });
    expect(mine((await claimWork(at(23 * HOUR + MIN))).failed)).toHaveLength(1);
    // Never confirmed: not sent again at 1 AM, and sent again from 8
    expect(mine((await claimWork(at(40 * HOUR))).failed)).toEqual([]);
    expect(mine((await claimWork(at(47 * HOUR + MIN))).failed)).toHaveLength(1);
  });

  it('a run put down outside its hours opens again when it says it had sent its message', async () => {
    const rami = await person('rami-hours');
    const watch = await set(rami, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 240, from: '08:00', to: '23:00' } });
    const [run] = (await claimDueRuns(at(3 * HOUR))).filter((one) => one.itemId === watch.id);
    await claimDueRuns(at(18 * HOUR));
    expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'dropped' });
    expect(await markDelivered(run.runId, `$late-${tag}`, at(18 * HOUR + MIN))).toMatchObject({ ok: true, first: true });
    expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'claimed' });
  });

  it('a time put off for usage is not the person’s own snooze: it still waits for the check’s hours', async () => {
    const sami = await person('sami-hours');
    const watch = await set(sami, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 240, from: '08:00', to: '23:00' } });
    await prisma.brickItem.update({ where: { id: watch.id }, data: { nextDueAt: at(14 * HOUR + 5 * MIN), regularDueAt: at(23 * HOUR) } });
    expect((await claimDueRuns(at(14 * HOUR + 6 * MIN))).filter((one) => one.itemId === watch.id)).toEqual([]);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).nextDueAt).toEqual(at(23 * HOUR));
  });

  it('after an outage a reminder comes once and says it is late, a watch does one fresh check, and nothing is replayed', async () => {
    const dana = await person('dana');
    const briefing = await set(dana, { kind: 'schedule', words: 'Tell me what is on', cadence: { type: 'daily', time: '07:30', days: [0, 1, 2, 3, 4] } });
    const watch = await set(dana, { kind: 'watch', words: 'The flight price', condition: 'It drops below 100', cadence: { type: 'every', minutes: 60 } });
    const reminder = await set(dana, { cadence: { type: 'once', at: at(HOUR).toISOString() } });
    // Down for three days: Sunday 15, Monday 16 and Tuesday 17 mornings were missed
    const back = at(5 * DAY);
    const claimed = (await claimDueRuns(back)).filter((one) => [briefing.id, watch.id, reminder.id].includes(one.itemId));
    expect(claimed).toHaveLength(3);
    expect(claimed.find((one) => one.itemId === briefing.id)).toMatchObject({ late: true, fresh: false, dueAt: '2026-11-15T04:30:00.000Z' });
    expect(claimed.find((one) => one.itemId === watch.id)).toMatchObject({ late: false, fresh: true });
    expect(claimed.find((one) => one.itemId === reminder.id)).toMatchObject({ late: true, fresh: false, dueAt: at(HOUR).toISOString() });
    // The next one is the first still to come, never one that is past
    const next = await prisma.brickItem.findUniqueOrThrow({ where: { id: briefing.id } });
    expect(next.nextDueAt!.getTime()).toBeGreaterThan(back.getTime());
    expect(next.nextDueAt!.toISOString()).toBe('2026-11-18T04:30:00.000Z');
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).nextDueAt!.getTime()).toBeGreaterThan(back.getTime());
    expect(await claimDueRuns(at(5 * DAY + MIN))).toEqual([]);
    expect(await runsOf(briefing.id)).toHaveLength(1);
  });

  it('a one-off that was sent while it was being paused is Done, so Resume never sends it twice', async () => {
    const wen = await person('wen');
    const sent = await set(wen, { cadence: { type: 'once', at: at(HOUR).toISOString() } });
    const [run] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === sent.id);
    await changeItem(wen.brickId, sent.id, { userId: wen.uuid, action: 'pause' }, at(HOUR + 2 * MIN));
    // The reminder had already gone out when the report comes in
    expect(await finishRun(run.runId, { attempt: run.attempt, state: 'done', outcome: 'spoke', result: 'Sent it' }, at(HOUR + 3 * MIN))).toMatchObject({ ok: true, applied: false, item: { state: 'done' } });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: sent.id } })).toMatchObject({ state: 'done', nextDueAt: null });
    expect(await changeItem(wen.brickId, sent.id, { userId: wen.uuid, action: 'resume' }, at(2 * HOUR))).toMatchObject({ ok: false, status: 409 });
    expect(await claimDueRuns(at(3 * HOUR))).toEqual([]);
    expect(await runsOf(sent.id)).toHaveLength(1);
    // One that failed while paused is not done: Resume tries it again
    const failed = await set(wen, { cadence: { type: 'once', at: at(HOUR).toISOString() } });
    const [bad] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === failed.id);
    await changeItem(wen.brickId, failed.id, { userId: wen.uuid, action: 'pause' }, at(HOUR + 2 * MIN));
    expect(await finishRun(bad.runId, { attempt: bad.attempt, state: 'failed', error: 'No answer' }, at(HOUR + 3 * MIN))).toMatchObject({ ok: true, applied: false, item: { state: 'paused' } });
    expect(await changeItem(wen.brickId, failed.id, { userId: wen.uuid, action: 'resume' }, at(2 * HOUR))).toMatchObject({ ok: true, item: { state: 'on' } });
  });

  it('a change stops what already started: the run is told no at its next step and its report changes nothing', async () => {
    const eli = await person('eli');
    const item = await set(eli, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const [started] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    expect(await checkRun(started.runId, started.attempt, at(HOUR + 2 * MIN))).toEqual({ ok: true });
    await changeItem(eli.brickId, item.id, { userId: eli.uuid, action: 'pause' }, at(HOUR + 2 * MIN));
    expect(await checkRun(started.runId, started.attempt, at(HOUR + 2 * MIN))).toEqual({ ok: false, reason: 'paused' });
    const reported = await finishRun(started.runId, { attempt: started.attempt, state: 'done', outcome: 'spoke', result: 'Sent it' }, at(HOUR + 3 * MIN));
    expect(reported).toMatchObject({ ok: true, applied: false });
    // The run is still in the record as it was reported
    expect(await runsOf(item.id)).toMatchObject([{ state: 'done', outcome: 'spoke', result: 'Sent it' }]);
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'paused', nextDueAt: null });
    expect(await finishRun(started.runId, { attempt: started.attempt, state: 'done' })).toMatchObject({ ok: false, status: 409 });
    // Changed, not paused: a new revision, and reopening a done one starts from the new revision
    const second = await set(eli, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const [other] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === second.id);
    await changeItem(eli.brickId, second.id, { userId: eli.uuid, action: 'change', change: { words: 'Only the important things' } }, at(HOUR + 2 * MIN));
    expect(await checkRun(other.runId, other.attempt, at(HOUR + 2 * MIN))).toEqual({ ok: false, reason: 'changed' });
    await changeItem(eli.brickId, second.id, { userId: eli.uuid, action: 'done' }, at(HOUR + 3 * MIN));
    const reopened = await changeItem(eli.brickId, second.id, { userId: eli.uuid, action: 'reopen' }, at(HOUR + 4 * MIN));
    expect(reopened).toMatchObject({ ok: true, item: { state: 'on', revision: 4 } });
    expect(await checkRun(other.runId, other.attempt, at(HOUR + 2 * MIN))).toMatchObject({ ok: false });
  });

  it('a one-off ends with its one run, a watch that spoke moves to Done, and a failed run is on record at once and counted', async () => {
    const tala = await person('tala');
    const oneOff = await set(tala);
    const watch = await set(tala, { kind: 'watch', words: 'The flight price', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
    const flaky = await set(tala, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const claimed = await claimDueRuns(at(HOUR + MIN));
    const get = (id: string) => claimed.find((one) => one.itemId === id)!;
    expect(await finishRun(get(oneOff.id).runId, { attempt: get(oneOff.id).attempt, state: 'done', outcome: 'spoke', result: 'Reminded' }, at(HOUR + 2 * MIN))).toMatchObject({ ok: true, applied: true, item: { state: 'done', nextDueAt: null } });
    expect(await finishRun(get(watch.id).runId, { attempt: get(watch.id).attempt, state: 'done', outcome: 'quiet' }, at(HOUR + 2 * MIN))).toMatchObject({ item: { state: 'on' } });
    expect(await finishRun(get(flaky.id).runId, { attempt: get(flaky.id).attempt, state: 'failed', error: 'Calendar did not answer' }, at(HOUR + 2 * MIN))).toMatchObject({ ok: true, failuresInRow: 1 });
    expect(await runsOf(flaky.id)).toMatchObject([{ state: 'failed', error: 'Calendar did not answer' }]);
    const again = (await claimDueRuns(at(2 * HOUR + MIN))).filter((one) => [watch.id, flaky.id].includes(one.itemId));
    const spoke = await finishRun(again.find((one) => one.itemId === watch.id)!.runId, { attempt: again.find((one) => one.itemId === watch.id)!.attempt, state: 'done', outcome: 'spoke', result: 'It dropped to 92' }, at(2 * HOUR + 2 * MIN));
    expect(spoke).toMatchObject({ item: { state: 'done', result: 'It dropped to 92' } });
    expect(await finishRun(again.find((one) => one.itemId === flaky.id)!.runId, { attempt: again.find((one) => one.itemId === flaky.id)!.attempt, state: 'done', outcome: 'quiet' }, at(2 * HOUR + 2 * MIN))).toMatchObject({ failuresInRow: 0 });
    // A done watch is not run again; Reopen starts it from now
    expect((await claimDueRuns(at(5 * HOUR))).filter((one) => one.itemId === watch.id)).toEqual([]);
    expect(await changeItem(tala.brickId, watch.id, { userId: tala.uuid, action: 'reopen' }, at(5 * HOUR))).toMatchObject({ ok: true, item: { state: 'on', nextDueAt: at(6 * HOUR).toISOString() } });
  });

  it('keeps a watch on while its news did not all fit, and ends it with the report that says the rest', async () => {
    const tiam = await person('tiam');
    const watch = await set(tiam, { kind: 'watch', words: 'My shipments', condition: 'One arrives', cadence: { type: 'every', minutes: 60 } });
    const mine = async (now: Date) => (await claimDueRuns(now)).find((one) => one.itemId === watch.id)!;
    const first = await mine(at(HOUR + MIN));
    const part = runReportSchema.parse({ state: 'done', attempt: first.attempt, outcome: 'spoke', result: 'Four arrived', more: true });
    expect(await finishRun(first.runId, part, at(HOUR + 2 * MIN))).toMatchObject({ ok: true, item: { state: 'on' } });
    const next = await mine(at(2 * HOUR + MIN));
    expect(await finishRun(next.runId, runReportSchema.parse({ state: 'done', attempt: next.attempt, outcome: 'spoke', result: 'Two more arrived' }), at(2 * HOUR + 2 * MIN))).toMatchObject({ ok: true, item: { state: 'done' } });
    // The same mark is kept with a delivery, for a run that is reported only after a restart
    expect(deliveredSchema.parse({ eventId: '$x', report: { outcome: 'spoke', result: 'Four arrived', more: true } }).report).toMatchObject({ more: true });
  });

  it('ends a watch after its one more look finds nothing, but not while it waits for an OK, and not once it was reopened', async () => {
    const lark = await person('lark');
    const told = async (words: string) => {
      const watch = await set(lark, { kind: 'watch', words, condition: 'One arrives', cadence: { type: 'every', minutes: 60 } });
      const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === watch.id);
      await markDelivered(first.runId, `$${watch.id}`, at(HOUR + 2 * MIN), { outcome: 'spoke', result: 'One arrived', more: true });
      expect(await finishRun(first.runId, runReportSchema.parse({ state: 'done', attempt: first.attempt, outcome: 'spoke', result: 'One arrived', more: true }), at(HOUR + 2 * MIN))).toMatchObject({ item: { state: 'on' } });
      return watch;
    };
    // One ask hands out every due one, so it is asked once
    let due: Awaited<ReturnType<typeof claimDueRuns>> = [];
    const look = async (itemId: string, extra: Record<string, unknown>) => {
      const run = due.find((one) => one.itemId === itemId)!;
      return finishRun(run.runId, runReportSchema.parse({ state: 'done', attempt: run.attempt, outcome: 'quiet', result: 'Nothing new', ...extra }), at(2 * HOUR + 4 * MIN));
    };
    const [plain, waits, again, partly] = [await told('My shipments'), await told('My parcels'), await told('My letters'), await told('My boxes')];
    await changeItem(lark.brickId, again.id, { userId: lark.uuid, action: 'done' }, at(HOUR + 3 * MIN));
    await changeItem(lark.brickId, again.id, { userId: lark.uuid, action: 'reopen' }, at(HOUR + 4 * MIN));
    await prisma.brickItem.update({ where: { id: again.id }, data: { nextDueAt: at(2 * HOUR) } });
    due = await claimDueRuns(at(2 * HOUR + 3 * MIN));
    expect(await look(plain.id, { complete: true })).toMatchObject({ item: { state: 'done', result: 'One arrived' } });
    expect(await look(waits.id, { complete: true, progress: { waitingFor: 'Your OK' } })).toMatchObject({ item: { state: 'on' } });
    expect(await look(again.id, { complete: true })).toMatchObject({ item: { state: 'on' } });
    // A look that could not read everything has not seen that there is nothing more
    expect(await look(partly.id, {})).toMatchObject({ item: { state: 'on' } });
  });

  it('ends a watch after three quiet looks when the App never lets one read everything', async () => {
    const paige = await person('paige');
    const watch = await set(paige, { kind: 'watch', words: 'My shipments', condition: 'One arrives', cadence: { type: 'every', minutes: 60 } });
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === watch.id);
    await markDelivered(first.runId, '$paged', at(HOUR + 2 * MIN), { outcome: 'spoke', result: 'One arrived', more: true });
    await finishRun(first.runId, runReportSchema.parse({ state: 'done', attempt: first.attempt, outcome: 'spoke', result: 'One arrived', more: true }), at(HOUR + 2 * MIN));
    const states: string[] = [];
    for (const hour of [2, 3, 4]) {
      const [run] = (await claimDueRuns(at(hour * HOUR + 3 * MIN))).filter((one) => one.itemId === watch.id);
      const done = await finishRun(run.runId, runReportSchema.parse({ state: 'done', attempt: run.attempt, outcome: 'quiet', result: 'Nothing new' }), at(hour * HOUR + 4 * MIN));
      states.push(done.ok ? done.item.state : 'refused');
    }
    expect(states).toEqual(['on', 'on', 'done']);
  });

  /** A watch whose first message left news, and what each later hour's look reports. */
  const pagedWatch = async (name: string) => {
    const owner = await person(name);
    const watch = await set(owner, { kind: 'watch', words: 'My shipments', condition: 'One arrives', cadence: { type: 'every', minutes: 60 } });
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === watch.id);
    await markDelivered(first.runId, 'event-' + name, at(HOUR + 2 * MIN), { outcome: 'spoke', result: 'One arrived', more: true });
    await finishRun(first.runId, runReportSchema.parse({ state: 'done', attempt: first.attempt, outcome: 'spoke', result: 'One arrived', more: true }), at(HOUR + 2 * MIN));
    const claim = async (hour: number) => (await claimDueRuns(at(hour * HOUR + 3 * MIN))).filter((one) => one.itemId === watch.id)[0];
    const report = async (run: { runId: string; attempt: number }, hour: number, extra: Record<string, unknown> = {}) => {
      const done = await finishRun(run.runId, runReportSchema.parse({ state: 'done', attempt: run.attempt, outcome: 'quiet', result: 'Nothing new', ...extra }), at(hour * HOUR + 4 * MIN));
      return done.ok ? done.item.state : 'refused';
    };
    return { watch, claim, report };
  };

  it('counts only quiet looks in a row: a failed look starts them over', async () => {
    const { claim, report } = await pagedWatch('rowan');
    const states: string[] = [];
    for (const [hour, extra] of [[2, {}], [3, { state: 'failed', outcome: undefined }], [4, {}], [5, {}], [6, {}]] as const) states.push(await report(await claim(hour), hour, extra));
    expect(states).toEqual(['on', 'on', 'on', 'on', 'done']);
  });

  it('does not end a watch with a look or a message from before the owner’s Forget', async () => {
    const { watch, claim, report } = await pagedWatch('ines');
    const early = await claim(2);
    await prisma.brickItem.update({ where: { id: watch.id }, data: { recordsClearedAt: at(2 * HOUR + 3 * MIN) } });
    expect(await report(early, 2, { complete: true })).toBe('on');
    // The message from before it is not carried over either
    expect(await report(await claim(3), 3, { complete: true })).toBe('on');
  });

  it('does not take a reminder picked on a watch for its message', async () => {
    const { watch, claim, report } = await pagedWatch('tova');
    const { revision } = await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } });
    await prisma.brickItemRun.create({ data: { itemId: watch.id, revision, dueAt: at(HOUR + 30 * MIN), claimedAt: at(HOUR + 30 * MIN), leaseUntil: at(HOUR + 40 * MIN), itemReminder: true, universeAi: false, state: 'done', finishedAt: at(HOUR + 31 * MIN), deliveredEventId: 'event-reminder', deliveredAt: at(HOUR + 31 * MIN) } });
    expect(await report(await claim(2), 2, { complete: true })).toBe('done');
  });

  it('keeps a watch on when its delivery said more was left and the report of a bot server from before says nothing of it', async () => {
    const juno = await person('juno');
    const watch = await set(juno, { kind: 'watch', words: 'My shipments', condition: 'One arrives', cadence: { type: 'every', minutes: 60 } });
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === watch.id);
    expect(await markDelivered(first.runId, '$more', at(HOUR + 2 * MIN), { outcome: 'spoke', result: 'Four arrived', more: true })).toMatchObject({ ok: true });
    // Kept beside the report, not in it: an earlier Orbit reads the report strictly and would lose all of it
    const kept = await prisma.brickItemRun.findUniqueOrThrow({ where: { id: first.runId } });
    expect(kept).toMatchObject({ deliveredMore: 'spoke' });
    // Saved as `waiting`: an Orbit from before the column marks a watch Done on `spoke`
    expect(kept.deliveredReport).toEqual({ outcome: 'waiting', result: 'Four arrived' });
    // This one hands the run out again with the report as it was made
    const [back] = (await claimDueRuns(at(HOUR + 20 * MIN))).filter((one) => one.runId === first.runId);
    expect(back.deliveredReport).toEqual({ outcome: 'spoke', result: 'Four arrived', more: true });
    const bare = runReportSchema.parse({ state: 'done', attempt: back.attempt, outcome: 'spoke', result: 'Four arrived' });
    expect(await finishRun(first.runId, bare, at(HOUR + 21 * MIN))).toMatchObject({ ok: true, item: { state: 'on' } });
  });

  it('ends a watch after a quiet look when only the report of its message said more was left', async () => {
    const reed = await person('reed');
    const watch = await set(reed, { kind: 'watch', words: 'My shipments', condition: 'One arrives', cadence: { type: 'every', minutes: 60 } });
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === watch.id);
    await markDelivered(first.runId, '$bare', at(HOUR + 2 * MIN));
    expect(await finishRun(first.runId, runReportSchema.parse({ state: 'done', attempt: first.attempt, outcome: 'spoke', result: 'Four arrived', more: true }), at(HOUR + 2 * MIN))).toMatchObject({ item: { state: 'on' } });
    const [next] = (await claimDueRuns(at(2 * HOUR + 3 * MIN))).filter((one) => one.itemId === watch.id);
    expect(await finishRun(next.runId, runReportSchema.parse({ state: 'done', attempt: next.attempt, outcome: 'quiet', result: 'Nothing new', complete: true }), at(2 * HOUR + 4 * MIN))).toMatchObject({ item: { state: 'done', result: 'Four arrived' } });
  });

  it('hands a run that was never reported out again with the same id, then gives it up as failed', async () => {
    const yara = await person('yara');
    const item = await set(yara, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    // Still inside its lease: nothing is handed out again
    expect((await claimDueRuns(at(HOUR + 5 * MIN))).filter((one) => one.itemId === item.id)).toEqual([]);
    const second = (await claimDueRuns(at(HOUR + 20 * MIN))).filter((one) => one.runId === first.runId);
    expect(second).toMatchObject([{ attempt: 2 }]);
    const third = (await claimDueRuns(at(HOUR + 40 * MIN))).filter((one) => one.runId === first.runId);
    expect(third).toMatchObject([{ attempt: 3 }]);
    expect((await claimDueRuns(at(HOUR + 60 * MIN))).filter((one) => one.runId === first.runId)).toEqual([]);
    expect((await runsOf(item.id))[0]).toMatchObject({ state: 'failed', attempts: 3, error: 'It did not finish in time' });
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } })).failuresInRow).toBe(1);
  });

  it('a one-off reminder given up with no report still tells the person: a failed notice is handed out, again after the retry time, until confirmed', async () => {
    const wren = await person('wren');
    const item = await set(wren, { kind: 'reminder', words: 'Call the bank', cadence: { type: 'once', at: at(HOUR).toISOString() } });
    const mine = <T extends { itemId: string }>(list: T[]) => list.filter((one) => one.itemId === item.id);
    const [first] = mine((await claimWork(at(HOUR + MIN))).runs);
    await claimWork(at(HOUR + 20 * MIN));
    await claimWork(at(HOUR + 40 * MIN));
    // Given up on this call: the notice rides with it
    const lapsed = await claimWork(at(HOUR + 60 * MIN));
    expect(mine(lapsed.runs)).toEqual([]);
    expect(mine(lapsed.failed)).toMatchObject([{ runId: first.runId, brickId: wren.brickId, userId: wren.uuid, kind: 'reminder', words: 'Call the bank', error: 'It did not finish in time' }]);
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'done', tellRunId: first.runId, failureTold: false });
    // Asked again straight away: not repeated; after the retry time: handed out again
    expect(mine((await claimWork(at(HOUR + 61 * MIN))).failed)).toEqual([]);
    const retry = await claimWork(at(HOUR + 60 * MIN + 2 * DAY));
    expect(mine(retry.failed)).toMatchObject([{ runId: first.runId, error: 'It did not finish in time' }]);
    // Confirmed: it stops
    expect(await markTold(first.runId)).toEqual({ ok: true, told: true });
    expect(mine((await claimWork(at(HOUR + 60 * MIN + 4 * DAY))).failed)).toEqual([]);
  });

  it('keeps a timeout notice that is still waiting to be confirmed when a later run\'s failure takes the tell over', async () => {
    const nora = await person('nora');
    const item = await set(nora, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const mine = <T extends { itemId: string }>(list: T[]) => list.filter((one) => one.itemId === item.id);
    const [first] = mine((await claimWork(at(HOUR + MIN))).runs);
    await claimWork(at(HOUR + 20 * MIN));
    await claimWork(at(HOUR + 40 * MIN));
    // The first run is given up with no report: its notice is handed out and waits to be confirmed
    const lapsed = await claimWork(at(HOUR + 50 * MIN));
    expect(mine(lapsed.failed)).toMatchObject([{ runId: first.runId }]);
    const waiting = await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(waiting).toMatchObject({ tellRunId: first.runId, failureTold: false });
    expect(waiting.failureNoticeAt).not.toBeNull();
    // The next run is reported as failed: it takes the tell, and the waiting notice is not forgotten
    const [next] = mine((await claimWork(at(2 * HOUR + MIN))).runs);
    expect(next.runId).not.toBe(first.runId);
    // (The sweep may have handed the waiting notice out again on that call: what counts is what stands just before the failure is reported)
    const before = await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(before.failureNoticeAt).not.toBeNull();
    expect(await finishRun(next.runId, { attempt: next.attempt, state: 'failed', error: 'The chat did not answer' }, at(2 * HOUR + 2 * MIN))).toMatchObject({ ok: true, applied: true, tellPerson: true });
    const after = await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after).toMatchObject({ tellRunId: next.runId, failureTold: false });
    expect(after.failureNoticeAt?.getTime()).toBe(before.failureNoticeAt!.getTime());
  });

  it('a failed notice is not handed out again for an item that was deleted, nor for a Brick that is off, deleted or handed over since; a done item still is', async () => {
    const thora = await person('thora');
    const pending = async (label: string) => {
      const item = await set(thora, { kind: 'reminder', words: label, cadence: { type: 'once', at: at(HOUR).toISOString() } });
      const [first] = (await claimWork(at(HOUR + MIN))).runs.filter((one) => one.itemId === item.id);
      await claimWork(at(HOUR + 20 * MIN));
      await claimWork(at(HOUR + 40 * MIN));
      const lapsed = await claimWork(at(HOUR + 60 * MIN));
      expect(lapsed.failed.filter((one) => one.itemId === item.id)).toHaveLength(1);
      return { item, first };
    };
    const deleted = await pending('deleted one');
    const done = await pending('done one');
    // The person deletes one of them after its notice went out and was never confirmed
    await prisma.brickItem.update({ where: { id: deleted.item.id }, data: { state: 'deleted' } });
    const retry = await claimWork(at(HOUR + 60 * MIN + 2 * DAY));
    // (Notices other tests left unconfirmed are asked again two days on too: only thora's items count here)
    const mineOnly = <T extends { itemId: string }>(list: T[]) => list.filter((one) => [deleted.item.id, done.item.id].includes(one.itemId));
    expect(mineOnly(retry.failed).map((one) => one.itemId)).toEqual([done.item.id]);
    // The Brick is switched off while a retry is on its way: it hands out nothing (the Brick predicates are read again under a lock, after it was chosen)
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let switchedOff = false;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
      if (!switchedOff && typeof args[0] === 'function') {
        switchedOff = true;
        return prisma.bot.update({ where: { id: thora.brickId }, data: { enabled: false } }).then(() => real(...args));
      }
      return real(...args);
    }) as never);
    try {
      const again = await claimWork(at(HOUR + 60 * MIN + 4 * DAY));
      expect(mineOnly(again.failed).map((one) => one.itemId)).toEqual([]);
    } finally {
      spy.mockRestore();
      await prisma.bot.update({ where: { id: thora.brickId }, data: { enabled: true } });
    }
  });

  it('a one-off whose run fails, or is never reported, ends instead of staying on with nothing due', async () => {
    const odin = await person('odin');
    const reported = await set(odin);
    const lost = await set(odin);
    const claimed = (await claimDueRuns(at(HOUR + MIN))).filter((one) => [reported.id, lost.id].includes(one.itemId));
    expect(claimed).toHaveLength(2);
    const failed = await finishRun(claimed.find((one) => one.itemId === reported.id)!.runId, { attempt: claimed.find((one) => one.itemId === reported.id)!.attempt, state: 'failed', error: 'The chat did not answer' }, at(HOUR + 2 * MIN));
    expect(failed).toMatchObject({ ok: true, applied: true, item: { state: 'done', nextDueAt: null } });
    // The one never reported is handed out again twice, then given up: the item ends too
    await claimDueRuns(at(HOUR + 20 * MIN));
    await claimDueRuns(at(HOUR + 40 * MIN));
    await claimDueRuns(at(HOUR + 60 * MIN));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({ state: 'done', nextDueAt: null });
    expect((await runsOf(lost.id))[0]).toMatchObject({ state: 'failed' });
    // Neither counts against the person's limit any more
    const listed = await listItems(odin.brickId, odin.uuid);
    expect(listed.ok && listed.items.filter((one) => one.state === 'on')).toEqual([]);
  });

  it('a goal is never a single moment: it repeats or waits, and a date it cares about is a check it sets', async () => {
    const pippa = await person('pippa');
    expect(await createItem(pippa.brickId, { ...remind({ kind: 'goal', outcome: 'The passport is renewed', cadence: { type: 'once', at: at(HOUR).toISOString() } }), userId: pippa.uuid }, NOW)).toMatchObject({ ok: false, status: 400 });
    const goal = await set(pippa, { kind: 'goal', words: 'Renew my passport', outcome: 'The passport is renewed', cadence: { type: 'every', minutes: 60 } });
    expect(await changeItem(pippa.brickId, goal.id, { userId: pippa.uuid, action: 'change', change: { cadence: { type: 'once', at: at(2 * HOUR).toISOString() } } }, NOW)).toMatchObject({ ok: false, status: 400 });
    // And never under another goal, so a stop reaches every check in one step
    expect(await createItem(pippa.brickId, { userId: pippa.uuid, kind: 'goal', words: 'Sub goal', outcome: 'Done', cadence: { type: 'every', minutes: 60 }, parentId: goal.id }, NOW)).toMatchObject({ ok: false, status: 400 });
    const check = await createItem(pippa.brickId, { userId: pippa.uuid, kind: 'reminder', words: 'Collect it', cadence: { type: 'once', at: at(3 * HOUR).toISOString() }, parentId: goal.id }, NOW);
    expect(check).toMatchObject({ ok: true, item: { setBy: 'brick' } });
    // A report that is not "reached" leaves the goal on and due again; only reaching the outcome closes it, and its checks with it
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === goal.id);
    expect(await finishRun(first.runId, { attempt: first.attempt, state: 'done', progress: { statusLine: 'Still waiting on the office' } }, at(HOUR + 2 * MIN))).toMatchObject({ ok: true, applied: true, item: { state: 'on', nextDueAt: at(2 * HOUR).toISOString() } });
    expect(await changeItem(pippa.brickId, goal.id, { userId: pippa.uuid, action: 'done' }, at(2 * HOUR))).toMatchObject({ ok: true, item: { state: 'done' } });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: (check as { item: { id: string } }).item.id } })).toMatchObject({ state: 'done' });
  });

  it('does not let a person at their runs a day fill the batch ahead of everyone else', async () => {
    const ivy = await person('ivy');
    const kai = await person('kai');
    await saveServerLimits({ bricks: { runsPerDay: 1 } }, ivy.id);
    // Leave only these two in the queue: what other tests of this file left due would be ahead of both
    await prisma.brickItem.updateMany({ where: { ownerId: { notIn: [ivy.id, kai.id] }, state: 'on' }, data: { state: 'paused', nextDueAt: null } });
    try {
      // Ivy has three watches due long ago and has used her one run today; Kai's is due later
      for (const name of ['a', 'b', 'c']) await set(ivy, { kind: 'watch', words: name, condition: 'It changes', cadence: { type: 'every', minutes: 60 } });
      expect((await claimDueRuns(at(HOUR + MIN))).filter((one) => one.userId === ivy.uuid)).toHaveLength(1);
      const kaiWatch = await set(kai, { kind: 'watch', words: 'k', condition: 'It changes', cadence: { type: 'every', minutes: 90 } });
      // A batch of one: if Ivy's held-back items were looked at first, Kai's would never come
      const batch = await claimDueRuns(at(2 * HOUR), 1);
      expect(batch.map((one) => one.itemId)).toContain(kaiWatch.id);
      expect(batch.filter((one) => one.userId === ivy.uuid && one.attempt === 1)).toEqual([]);
    } finally {
      await saveServerLimits({ bricks: { runsPerDay: 24 } }, ivy.id);
    }
  });

  it('a run that is handed out again while its server reports does not deadlock or lose what was claimed', async () => {
    const lou = await person('lou');
    const items: { id: string }[] = [];
    for (const name of ['a', 'b', 'c', 'd']) items.push(await set(lou, { kind: 'schedule', words: name, cadence: { type: 'every', minutes: 60 } }));
    const claimed = (await claimDueRuns(at(HOUR + MIN))).filter((one) => items.some((item) => item.id === one.itemId));
    expect(claimed).toHaveLength(4);
    // Every one reports at the very moment it is looked at again, after its lease
    const again = claimDueRuns(at(HOUR + 20 * MIN));
    const reports = claimed.map((one) => finishRun(one.runId, { attempt: one.attempt, state: 'done', outcome: 'quiet' }, at(HOUR + 20 * MIN)));
    const [handedOut, finished] = await Promise.all([again, Promise.all(reports)]);
    // Each run is either finished by its report, or handed out again first (then that try is told so, 409, and the newer try owns it):
    // never a deadlock, never both, never lost
    expect(finished.every((one) => one.ok || one.status === 409)).toBe(true);
    const states = await prisma.brickItemRun.findMany({ where: { id: { in: claimed.map((one) => one.runId) } }, select: { state: true, attempts: true } });
    expect(states.every((one) => (one.state === 'done' && one.attempts === 1) || (one.state === 'claimed' && one.attempts === 2))).toBe(true);
    expect(finished.filter((one) => one.ok)).toHaveLength(states.filter((one) => one.state === 'done').length);
    expect(handedOut.filter((one) => claimed.some((c) => c.runId === one.runId)).length).toBeLessThanOrEqual(4);
  });

  it('snoozes a reminder by the setting: a delivered one-off comes back, a briefing moves once, and a watch or a goal is not snoozed', async () => {
    const sami = await person('sami');
    const oneOff = await set(sami);
    const briefing = await set(sami, { kind: 'schedule', cadence: { type: 'daily', time: '07:30', days: [0, 1, 2, 3, 4, 5, 6] } });
    const watch = await set(sami, { kind: 'watch', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
    const [ran] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === oneOff.id);
    await finishRun(ran.runId, { attempt: ran.attempt, state: 'done', outcome: 'spoke', result: 'Reminded' }, at(HOUR + 2 * MIN));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: oneOff.id } })).toMatchObject({ state: 'done' });
    // Snooze on the message that was just delivered: back on, due an hour from the tap (the starting setting)
    const snoozed = await changeItem(sami.brickId, oneOff.id, { userId: sami.uuid, action: 'snooze' }, at(HOUR + 3 * MIN));
    expect(snoozed).toMatchObject({ ok: true, item: { state: 'on', nextDueAt: at(2 * HOUR + 3 * MIN).toISOString(), result: null, doneAt: null, cadence: { type: 'once', at: at(2 * HOUR + 3 * MIN).toISOString() } } });
    expect((await claimDueRuns(at(2 * HOUR))).filter((one) => one.itemId === oneOff.id)).toEqual([]);
    expect((await claimDueRuns(at(2 * HOUR + 4 * MIN))).filter((one) => one.itemId === oneOff.id)).toHaveLength(1);
    // A briefing moves once and carries on from there
    expect(await changeItem(sami.brickId, briefing.id, { userId: sami.uuid, action: 'snooze' }, at(MIN))).toMatchObject({ ok: true, item: { state: 'on', nextDueAt: at(HOUR + MIN).toISOString(), cadence: { type: 'daily' } } });
    expect(await changeItem(sami.brickId, watch.id, { userId: sami.uuid, action: 'snooze' }, at(MIN))).toMatchObject({ ok: false, status: 409 });
    // The same occurrence is snoozed once: asked again while it still waits (a double tap, even after the setting changed) is the item as it is
    await saveServerLimits({ bricks: { snooze: 15 } }, sami.id);
    try {
      expect(await changeItem(sami.brickId, briefing.id, { userId: sami.uuid, action: 'snooze' }, at(2 * MIN))).toMatchObject({ ok: true, item: { nextDueAt: at(HOUR + MIN).toISOString() } });
      // Another briefing, snoozed by the new setting
      const other = await set(sami, { kind: 'schedule', cadence: { type: 'daily', time: '07:30', days: [0, 1, 2, 3, 4, 5, 6] } });
      expect(await changeItem(sami.brickId, other.id, { userId: sami.uuid, action: 'snooze' }, at(MIN))).toMatchObject({ ok: true, item: { nextDueAt: at(16 * MIN).toISOString() } });
    } finally {
      await saveServerLimits({ bricks: { snooze: 60 } }, sami.id);
    }
  });

  it('keeps where a run’s message went, once, and gives it back to a run that is handed out again so it never sends twice', async () => {
    const wael = await person('wael');
    const item = await set(wael);
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === wael.brickId || one.itemId === item.id);
    expect(first).toMatchObject({ marker: `brick-run:${first.runId}`, deliveredEventId: null });
    expect(await markDelivered(first.runId, '$event-1', at(HOUR + 2 * MIN))).toEqual({ ok: true, eventId: '$event-1', first: true });
    // The same id again is fine, a different one is refused and the first stands
    expect(await markDelivered(first.runId, '$event-1')).toEqual({ ok: true, eventId: '$event-1', first: false });
    expect(await markDelivered(first.runId, '$event-2')).toMatchObject({ ok: false, status: 409 });
    expect(await markDelivered('nope', '$x')).toMatchObject({ ok: false, status: 404 });
    // The server stopped before it reported: the run comes back with its event id, same run id
    const again = (await claimDueRuns(at(HOUR + 20 * MIN))).filter((one) => one.runId === first.runId);
    expect(again).toMatchObject([{ attempt: 2, deliveredEventId: '$event-1', marker: first.marker }]);
    expect((await runsOf(item.id)).map((one) => one.deliveredEventId)).toEqual(['$event-1']);
  });

  it('keeps how a run was to be reported with where it went, and gives it back to a run handed out again', async () => {
    const wael = await person('wael-report');
    const item = await set(wael);
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    expect(first).toMatchObject({ deliveredReport: null });
    const report = { outcome: 'spoke' as const, result: 'The site shows Issued', headline: 'Told you it is issued', reached: true, progress: { statusLine: 'Done' } };
    expect(await markDelivered(first.runId, '$event-9', at(HOUR + 2 * MIN), report)).toEqual({ ok: true, eventId: '$event-9', first: true });
    // The first one stands: the same id again, with another report, changes nothing
    expect(await markDelivered(first.runId, '$event-9', undefined, { outcome: 'waiting', result: 'Other' })).toEqual({ ok: true, eventId: '$event-9', first: false });
    const again = (await claimDueRuns(at(HOUR + 20 * MIN))).filter((one) => one.runId === first.runId);
    expect(again).toMatchObject([{ attempt: 2, deliveredEventId: '$event-9', deliveredReport: report }]);
    // The few words are on the run, not in the kept report, which an earlier release reads with a closed list of keys
    const kept = await prisma.brickItemRun.findUniqueOrThrow({ where: { id: first.runId } });
    expect(kept.headline).toBe('Told you it is issued');
    expect(kept.deliveredReport).not.toHaveProperty('headline');
    // What the run saw and left out, and whether it looked at everything, come back with it
    const full = await set(await person('hessa-report'));
    const [third] = (await claimDueRuns(at(HOUR + 15 * MIN))).filter((one) => one.itemId === full.id);
    const whole = { outcome: 'spoke' as const, result: 'A payment failed.', held: [{ source: 'legacy', ref: 'inv_00044', state: 'failed' }], complete: true };
    await markDelivered(third.runId, '$event-11', at(HOUR + 16 * MIN), whole);
    const wholeBack = (await claimDueRuns(at(HOUR + 40 * MIN))).filter((one) => one.runId === third.runId);
    expect(wholeBack).toMatchObject([{ deliveredEventId: '$event-11', deliveredReport: { complete: true, held: [{ ref: 'inv_00044', state: 'failed' }] } }]);
    // A delivery kept without one (a reminder) hands back none
    const plain = await set(await person('noura-report'));
    const [second] = (await claimDueRuns(at(HOUR + 21 * MIN))).filter((one) => one.itemId === plain.id);
    await markDelivered(second.runId, '$event-10');
    const back = (await claimDueRuns(at(HOUR + 45 * MIN))).filter((one) => one.runId === second.runId);
    expect(back).toMatchObject([{ deliveredEventId: '$event-10', deliveredReport: null }]);
  });

  it('refuses a kept report that is not well formed', () => {
    expect(deliveredSchema.safeParse({ eventId: '$e', report: { outcome: 'spoke', result: 'ok' } }).success).toBe(true);
    expect(deliveredSchema.safeParse({ eventId: '$e', report: { outcome: 'quiet', result: 'ok' } }).success).toBe(false);
    expect(deliveredSchema.safeParse({ eventId: '$e', report: { outcome: 'spoke' } }).success).toBe(false);
    expect(deliveredSchema.safeParse({ eventId: '$e', report: { outcome: 'spoke', result: 'ok', extra: 1 } }).success).toBe(false);
    expect(deliveredSchema.safeParse({ eventId: '$e' }).success).toBe(true);
  });

  it('two tries of one run both reaching the destination leave one delivery: they share one marker and one event id', async () => {
    const nell = await person('nell');
    const item = await set(nell);
    const [try1] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    expect(await checkRun(try1.runId, try1.attempt, at(HOUR + 2 * MIN))).toEqual({ ok: true });
    // The first try goes quiet past its lease and the run is handed to a second one: same run, same marker, newer attempt
    const [try2] = (await claimDueRuns(at(HOUR + 20 * MIN))).filter((one) => one.runId === try1.runId);
    expect(try2).toMatchObject({ attempt: 2, marker: try1.marker });
    expect(await checkRun(try1.runId, try1.attempt, at(HOUR + 20 * MIN))).toMatchObject({ ok: false });
    // Both reach the destination before either one knows about the other; sending under one marker the destination answers with one event
    expect(await markDelivered(try1.runId, '$one-event', at(HOUR + 21 * MIN))).toEqual({ ok: true, eventId: '$one-event', first: true });
    expect(await markDelivered(try2.runId, '$one-event', at(HOUR + 21 * MIN))).toEqual({ ok: true, eventId: '$one-event', first: false });
    // A second event for this run (a destination that did not hold to the marker) is refused, never recorded beside the first
    expect(await markDelivered(try2.runId, '$other-event')).toMatchObject({ ok: false, status: 409 });
    expect((await runsOf(item.id)).map((one) => one.deliveredEventId)).toEqual(['$one-event']);
    // Only the latest try reports; the first one is told it can't
    expect(await finishRun(try1.runId, { attempt: try1.attempt, state: 'done', outcome: 'spoke' }, at(HOUR + 22 * MIN))).toMatchObject({ ok: false, status: 409 });
    expect(await finishRun(try2.runId, { attempt: try2.attempt, state: 'done', outcome: 'spoke' }, at(HOUR + 22 * MIN))).toMatchObject({ ok: true, applied: true });
    expect((await runsOf(item.id)).map((one) => one.deliveredEventId)).toEqual(['$one-event']);
  });

  it('snoozing a done one takes its place again under the same rules as Reopen: the most, and a check only while its goal is on', async () => {
    const ysolde = await person('ysolde');
    await saveServerLimits({ bricks: { itemsPerPerson: 2 } }, ysolde.id);
    try {
      const first = await set(ysolde);
      await set(ysolde);
      await changeItem(ysolde.brickId, first.id, { userId: ysolde.uuid, action: 'done' }, NOW);
      await set(ysolde);
      expect(await changeItem(ysolde.brickId, first.id, { userId: ysolde.uuid, action: 'snooze' }, at(MIN))).toMatchObject({ ok: false, status: 422, code: 'too_many', limit: 2 });
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ state: 'done' });
    } finally {
      await saveServerLimits({ bricks: { itemsPerPerson: 20 } }, ysolde.id);
    }
    const zuri = await person('zuri');
    const goal = await set(zuri, { kind: 'goal', words: 'Sell the car', outcome: 'Sold', cadence: { type: 'every', minutes: 60 } });
    const check = await createItem(zuri.brickId, { userId: zuri.uuid, kind: 'reminder', words: 'Ring the buyer', cadence: { type: 'once', at: at(HOUR).toISOString() }, parentId: goal.id }, NOW);
    if (!check.ok) throw new Error('expected the check');
    await changeItem(zuri.brickId, check.item.id, { userId: zuri.uuid, action: 'done' }, at(MIN));
    await changeItem(zuri.brickId, goal.id, { userId: zuri.uuid, action: 'done' }, at(2 * MIN));
    expect(await changeItem(zuri.brickId, check.item.id, { userId: zuri.uuid, action: 'snooze' }, at(3 * MIN))).toMatchObject({ ok: false, status: 409, code: 'needs_goal' });
    await changeItem(zuri.brickId, goal.id, { userId: zuri.uuid, action: 'reopen' }, at(4 * MIN));
    expect(await changeItem(zuri.brickId, check.item.id, { userId: zuri.uuid, action: 'snooze' }, at(5 * MIN))).toMatchObject({ ok: true, item: { state: 'on' } });
  });

  it('snoozing one that is not due yet only puts it later, never earlier', async () => {
    const ivo = await person('ivo');
    const far = await set(ivo, { cadence: { type: 'once', at: at(5 * HOUR).toISOString() } });
    const moved = await changeItem(ivo.brickId, far.id, { userId: ivo.uuid, action: 'snooze' }, at(MIN));
    // Due in five hours: snoozing by an hour makes it six, not one hour from the tap
    expect(moved).toMatchObject({ ok: true, item: { state: 'on', nextDueAt: at(6 * HOUR).toISOString() } });
    expect(moved.ok && moved.item.cadence).toEqual({ type: 'once', at: at(6 * HOUR).toISOString() });
    // One that was just delivered (done) is counted from the tap
    const sent = await set(ivo, { cadence: { type: 'once', at: at(HOUR).toISOString() } });
    const [run] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === sent.id);
    await finishRun(run.runId, { attempt: run.attempt, state: 'done', outcome: 'spoke' }, at(HOUR + 2 * MIN));
    expect(await changeItem(ivo.brickId, sent.id, { userId: ivo.uuid, action: 'snooze' }, at(HOUR + 3 * MIN))).toMatchObject({ ok: true, item: { state: 'on', nextDueAt: at(2 * HOUR + 3 * MIN).toISOString() } });
  });

  it('a repeating item the person marked Done is not brought back by Snooze, only a delivered one-off is', async () => {
    const ona = await person('ona');
    const daily = await set(ona, { kind: 'schedule', cadence: { type: 'daily', time: '07:30', days: [0, 1, 2, 3, 4, 5, 6] } });
    await changeItem(ona.brickId, daily.id, { userId: ona.uuid, action: 'done' }, at(MIN));
    expect(await changeItem(ona.brickId, daily.id, { userId: ona.uuid, action: 'snooze' }, at(2 * MIN))).toMatchObject({ ok: false, status: 409 });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: daily.id } })).toMatchObject({ state: 'done', nextDueAt: null });
    // Reopen is how it comes back
    expect(await changeItem(ona.brickId, daily.id, { userId: ona.uuid, action: 'reopen' }, at(3 * MIN))).toMatchObject({ ok: true, item: { state: 'on' } });
    // A one-off that was just delivered still comes back by Snooze
    const once = await set(ona);
    const [run] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === once.id);
    await finishRun(run.runId, { attempt: run.attempt, state: 'done', outcome: 'spoke' }, at(HOUR + 2 * MIN));
    expect(await changeItem(ona.brickId, once.id, { userId: ona.uuid, action: 'snooze' }, at(HOUR + 3 * MIN))).toMatchObject({ ok: true, item: { state: 'on' } });
  });

  it('a tell that failed is asked for again with the next failure; it is kept as told only when the bot server confirms it', async () => {
    const pru = await person('pru');
    const reminder = await set(pru, { kind: 'reminder', cadence: { type: 'daily', time: '07:30', days: [0, 1, 2, 3, 4, 5, 6] } });
    const fail = async (day: number) => {
      const [one] = (await claimDueRuns(at(day * DAY + 3 * HOUR))).filter((claimed) => claimed.itemId === reminder.id);
      const done = await finishRun(one.runId, { attempt: one.attempt, state: 'failed', error: 'Chat did not answer' }, at(day * DAY + 3 * HOUR + MIN));
      return { runId: one.runId, tell: done.ok ? done.tellPerson : null };
    };
    const first = await fail(1);
    expect(first.tell).toBe(true);
    // The bot server could not tell (it never calls markTold): the item is not kept as told, and the next failure asks again
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: reminder.id } })).toMatchObject({ failuresInRow: 1, failureTold: false });
    const second = await fail(2);
    expect(second.tell).toBe(true);
    // This time it told and says so; the third failure in the row does not tell again
    expect(await markTold(second.runId)).toEqual({ ok: true, told: true });
    expect(await markTold(second.runId)).toEqual({ ok: true, told: false });
    expect((await fail(3)).tell).toBe(false);
    expect(await markTold('nope')).toMatchObject({ ok: false, status: 404 });
    // A run that works starts the row over, and the next failure tells again
    const [good] = (await claimDueRuns(at(4 * DAY + 3 * HOUR))).filter((claimed) => claimed.itemId === reminder.id);
    await finishRun(good.runId, { attempt: good.attempt, state: 'done', outcome: 'spoke' }, at(4 * DAY + 3 * HOUR + MIN));
    const asked = await fail(5);
    expect(asked.tell).toBe(true);
    // A late confirmation from an earlier row (its run is not the one asked now) marks nothing, so the new row is still told
    expect(await markTold(second.runId)).toEqual({ ok: true, told: false });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: reminder.id } })).toMatchObject({ failureTold: false, tellRunId: asked.runId });
    expect(await markTold(asked.runId)).toEqual({ ok: true, told: true });
    expect((await fail(6)).tell).toBe(false);
  });

  it('two successive runs failing before either notice is confirmed are each asked correctly: only the latest asked can confirm, and the row is told once it does', async () => {
    const quin = await person('quin');
    const watch = await set(quin, { kind: 'schedule', cadence: { type: 'every', minutes: 30 } });
    const [one] = (await claimDueRuns(at(HOUR))).filter((claimed) => claimed.itemId === watch.id);
    // The next occurrence stays due until the first one reports. Their failure notices can still race.
    const recovered = (await claimDueRuns(at(2 * HOUR))).filter((claimed) => claimed.itemId === watch.id);
    expect(recovered).toMatchObject([{ runId: one.runId, attempt: 2 }]);
    const [first] = recovered;
    const a = await finishRun(first.runId, { attempt: first.attempt, state: 'failed', error: 'No answer' }, at(2 * HOUR + MIN));
    const [other] = (await claimDueRuns(at(2 * HOUR + MIN))).filter((claimed) => claimed.itemId === watch.id);
    expect(other.runId).not.toBe(first.runId);
    const b = await finishRun(other.runId, { attempt: other.attempt, state: 'failed', error: 'No answer' }, at(2 * HOUR + 2 * MIN));
    expect(a).toMatchObject({ ok: true, tellPerson: true });
    expect(b).toMatchObject({ ok: true, tellPerson: true });
    // Both were asked before either confirmed. The first one's confirmation arrives: it is not the run on record, so it marks nothing
    expect(await markTold(first.runId)).toEqual({ ok: true, told: false });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ failureTold: false, tellRunId: other.runId });
    // The one on record confirms: the row is told, and nothing asks again
    expect(await markTold(other.runId)).toEqual({ ok: true, told: true });
    const [later] = (await claimDueRuns(at(3 * HOUR))).filter((claimed) => claimed.itemId === watch.id);
    expect(await finishRun(later.runId, { attempt: later.attempt, state: 'failed', error: 'No answer' }, at(3 * HOUR + MIN))).toMatchObject({ ok: true, tellPerson: false });
  });

  it('a run given up without a report counts in the failures in a row, and the next reported failure still tells the person, once', async () => {
    const olga = await person('olga');
    const reminder = await set(olga, { kind: 'reminder', cadence: { type: 'daily', time: '07:30', days: [0, 1, 2, 3, 4, 5, 6] } });
    // Day 1: handed out three times and never reported, so given up
    const base = DAY + 3 * HOUR;
    const [lost] = (await claimDueRuns(at(base))).filter((one) => one.itemId === reminder.id);
    for (let step = 1; step <= 3; step++) await claimDueRuns(at(base + step * 11 * MIN));
    expect((await runsOf(reminder.id)).map((one) => one.state)).toEqual(['failed']);
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: reminder.id } })).toMatchObject({ failuresInRow: 1, failureTold: false });
    expect(lost).toBeDefined();
    // Day 2: it fails and is reported: failures in a row is 2, past the "first failure", and the person is told
    const told: boolean[] = [];
    for (const day of [2, 3]) {
      const [one] = (await claimDueRuns(at(day * DAY + 3 * HOUR))).filter((claimed) => claimed.itemId === reminder.id);
      const done = await finishRun(one.runId, { attempt: one.attempt, state: 'failed', error: 'Chat did not answer' }, at(day * DAY + 3 * HOUR + MIN));
      if (done.ok) told.push(done.tellPerson);
      if (done.ok && done.tellPerson) await markTold(one.runId);
    }
    expect(told).toEqual([true, false]);
    // One that works starts the count over: the next failure tells again
    const [good] = (await claimDueRuns(at(4 * DAY + 3 * HOUR))).filter((claimed) => claimed.itemId === reminder.id);
    await finishRun(good.runId, { attempt: good.attempt, state: 'done', outcome: 'spoke' }, at(4 * DAY + 3 * HOUR + MIN));
    const [bad] = (await claimDueRuns(at(5 * DAY + 3 * HOUR))).filter((claimed) => claimed.itemId === reminder.id);
    expect(await finishRun(bad.runId, { attempt: bad.attempt, state: 'failed', error: 'Again' }, at(5 * DAY + 3 * HOUR + MIN))).toMatchObject({ ok: true, tellPerson: true });
  });

  it('tells the person on the first failure of a reminder or briefing, and for a watch only when failures in a row reach the setting', async () => {
    const huda = await person('huda');
    const reminder = await set(huda, { kind: 'reminder', cadence: { type: 'daily', time: '07:30', days: [0, 1, 2, 3, 4, 5, 6] } });
    const watch = await set(huda, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
    const tells: Record<string, boolean[]> = { [reminder.id]: [], [watch.id]: [] };
    for (let day = 1; day <= 4; day++) {
      const when = at(day * DAY + 3 * HOUR);
      const claimed = (await claimDueRuns(when)).filter((one) => one.itemId === reminder.id || one.itemId === watch.id);
      for (const one of claimed) {
        const done = await finishRun(one.runId, { attempt: one.attempt, state: 'failed', error: 'Chat did not answer' }, at(day * DAY + 3 * HOUR + MIN));
        if (done.ok) tells[one.itemId].push(done.tellPerson);
        if (done.ok && done.tellPerson) await markTold(one.runId);
      }
    }
    // Once, on the first failure, never again for each one after it
    expect(tells[reminder.id]).toEqual([true, false, false, false]);
    // The third in a row, once
    expect(tells[watch.id]).toEqual([false, false, true, false]);
  });

  it('a change to a one-off while its run is in flight drops that run and makes it due again with the new words, never stranded', async () => {
    const pia = await person('pia');
    const item = await set(pia, { words: 'Call the dentist' });
    const [inFlight] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'on', nextDueAt: null });
    await changeItem(pia.brickId, item.id, { userId: pia.uuid, action: 'change', change: { words: 'Call the dentist about the crown' } }, at(HOUR + 2 * MIN));
    expect(await checkRun(inFlight.runId, inFlight.attempt, at(HOUR + 2 * MIN))).toEqual({ ok: false, reason: 'changed' });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'on', nextDueAt: at(HOUR + 2 * MIN) });
    const again = (await claimDueRuns(at(HOUR + 3 * MIN))).filter((one) => one.itemId === item.id && one.runId !== inFlight.runId);
    expect(again).toMatchObject([{ words: 'Call the dentist about the crown', revision: 2, attempt: 1 }]);
  });

  it('resuming a goal brings back its one-off check even when its moment passed while the goal was paused', async () => {
    const rue = await person('rue');
    const goal = await set(rue, { kind: 'goal', words: 'Sell the car', outcome: 'Sold', cadence: { type: 'every', minutes: 60 } });
    const check = await createItem(rue.brickId, { userId: rue.uuid, kind: 'reminder', words: 'Post the ad', cadence: { type: 'once', at: at(2 * HOUR).toISOString() }, parentId: goal.id }, NOW);
    if (!check.ok) throw new Error('expected the check');
    await changeItem(rue.brickId, goal.id, { userId: rue.uuid, action: 'pause' }, at(MIN));
    await changeItem(rue.brickId, goal.id, { userId: rue.uuid, action: 'resume' }, at(3 * HOUR));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: check.item.id } })).toMatchObject({ state: 'on', nextDueAt: at(3 * HOUR) });
    expect((await claimDueRuns(at(3 * HOUR + MIN))).filter((one) => one.itemId === check.item.id)).toHaveLength(1);
  });

  it('resuming a goal brings back only the checks its own pause stopped, not one the person paused themselves', async () => {
    const sol = await person('sol');
    const goal = await set(sol, { kind: 'goal', words: 'Plan the trip', outcome: 'Booked', cadence: { type: 'every', minutes: 60 } });
    const make = async (words: string) => {
      const made = await createItem(sol.brickId, { userId: sol.uuid, kind: 'watch', words, condition: 'It changes', cadence: { type: 'every', minutes: 60 }, parentId: goal.id }, NOW);
      if (!made.ok) throw new Error('expected the check');
      return made.item.id;
    };
    const mine = await make('Flights');
    const theirs = await make('Hotels');
    await changeItem(sol.brickId, theirs, { userId: sol.uuid, action: 'pause' }, at(MIN));
    await changeItem(sol.brickId, goal.id, { userId: sol.uuid, action: 'pause' }, at(2 * MIN));
    await changeItem(sol.brickId, goal.id, { userId: sol.uuid, action: 'resume' }, at(HOUR));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: mine } })).toMatchObject({ state: 'on', pausedBy: null });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: theirs } })).toMatchObject({ state: 'paused', pausedBy: 'owner' });
  });

  it('keeps the checks of one goal to the same most as goals and tasks, and a timerless goal always says what it waits for', async () => {
    const tam = await person('tam');
    await saveServerLimits({ bricks: { itemsPerPerson: 2 } }, tam.id);
    try {
      const goal = await set(tam, { kind: 'goal', words: 'Find a flat', outcome: 'Keys in hand', cadence: { type: 'every', minutes: 60 } });
      const check = (words: string) => createItem(tam.brickId, { userId: tam.uuid, kind: 'watch', words, condition: 'It changes', cadence: { type: 'every', minutes: 60 }, parentId: goal.id }, NOW);
      expect((await check('a')).ok).toBe(true);
      expect((await check('b')).ok).toBe(true);
      expect(await check('c')).toMatchObject({ ok: false, status: 422, code: 'too_many', limit: 2 });
    } finally {
      await saveServerLimits({ bricks: { itemsPerPerson: 20 } }, tam.id);
    }
    const sam = await person('sam');
    const waits = await set(sam, { kind: 'goal', words: 'Hear from the bank', outcome: 'A loan', cadence: { type: 'none' }, waitingFor: 'The bank to answer' });
    expect(await changeItem(sam.brickId, waits.id, { userId: sam.uuid, action: 'change', change: { waitingFor: null } }, NOW)).toMatchObject({ ok: false, status: 422, code: 'needs_wait' });
    expect(await changeItem(sam.brickId, waits.id, { userId: sam.uuid, action: 'change', change: { waitingFor: 'The embassy' } }, NOW)).toMatchObject({ ok: true, item: { waitingFor: 'The embassy' } });
  });

  it('reopening keeps to the same limits as setting one: the most goals and tasks, and a check only while its goal is on', async () => {
    const lorenzo = await person('lorenzo');
    await saveServerLimits({ bricks: { itemsPerPerson: 2 } }, lorenzo.id);
    try {
      const first = await set(lorenzo);
      await set(lorenzo);
      await changeItem(lorenzo.brickId, first.id, { userId: lorenzo.uuid, action: 'done' }, NOW);
      await set(lorenzo);
      // Two are on again, so the done one cannot come back
      expect(await changeItem(lorenzo.brickId, first.id, { userId: lorenzo.uuid, action: 'reopen' }, at(MIN))).toMatchObject({ ok: false, status: 422, code: 'too_many', limit: 2 });
    } finally {
      await saveServerLimits({ bricks: { itemsPerPerson: 20 } }, lorenzo.id);
    }
    const kiran = await person('kiran');
    const goal = await set(kiran, { kind: 'goal', words: 'Sell the car', outcome: 'Sold', cadence: { type: 'every', minutes: 60 } });
    const check = await createItem(kiran.brickId, { userId: kiran.uuid, kind: 'watch', words: 'Messages', condition: 'A buyer', cadence: { type: 'every', minutes: 60 }, parentId: goal.id }, NOW);
    if (!check.ok) throw new Error('expected the check');
    await changeItem(kiran.brickId, check.item.id, { userId: kiran.uuid, action: 'done' }, at(MIN));
    await changeItem(kiran.brickId, goal.id, { userId: kiran.uuid, action: 'done' }, at(2 * MIN));
    expect(await changeItem(kiran.brickId, check.item.id, { userId: kiran.uuid, action: 'reopen' }, at(3 * MIN))).toMatchObject({ ok: false, status: 409, code: 'needs_goal' });
    await changeItem(kiran.brickId, goal.id, { userId: kiran.uuid, action: 'reopen' }, at(4 * MIN));
    expect(await changeItem(kiran.brickId, check.item.id, { userId: kiran.uuid, action: 'reopen' }, at(5 * MIN))).toMatchObject({ ok: true, item: { state: 'on' } });
  });

  it('a check cannot be resumed on its own while its goal is paused', async () => {
    const xia = await person('xia');
    const goal = await set(xia, { kind: 'goal', words: 'Plan the trip', outcome: 'Booked', cadence: { type: 'every', minutes: 60 } });
    const check = await createItem(xia.brickId, { userId: xia.uuid, kind: 'watch', words: 'Flights', condition: 'It drops', cadence: { type: 'every', minutes: 60 }, parentId: goal.id }, NOW);
    if (!check.ok) throw new Error('expected the check');
    await changeItem(xia.brickId, goal.id, { userId: xia.uuid, action: 'pause' }, at(MIN));
    expect(await changeItem(xia.brickId, check.item.id, { userId: xia.uuid, action: 'resume' }, at(2 * MIN))).toMatchObject({ ok: false, status: 409, code: 'needs_goal' });
    expect((await claimDueRuns(at(3 * HOUR))).filter((one) => one.itemId === check.item.id)).toEqual([]);
    await changeItem(xia.brickId, goal.id, { userId: xia.uuid, action: 'resume' }, at(3 * MIN));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: check.item.id } })).toMatchObject({ state: 'on' });
  });

  it('a new time zone alone changes nothing for a one-off, even one that is done, and moves a time of day to the new clock', async () => {
    const zoe = await person('zoe');
    const once = await set(zoe, { cadence: { type: 'once', at: at(HOUR).toISOString() } });
    const [run] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === once.id);
    await finishRun(run.runId, { attempt: run.attempt, state: 'done', outcome: 'spoke' }, at(HOUR + 2 * MIN));
    expect(await changeItem(zoe.brickId, once.id, { userId: zoe.uuid, action: 'change', change: { timeZone: 'Europe/London' } }, at(2 * HOUR))).toMatchObject({ ok: true, item: { state: 'done', timeZone: 'Europe/London' } });
    const daily = await set(zoe, { kind: 'schedule', words: 'My day', cadence: { type: 'daily', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] } });
    const moved = await changeItem(zoe.brickId, daily.id, { userId: zoe.uuid, action: 'change', change: { timeZone: 'UTC' } }, at(MIN));
    expect(moved).toMatchObject({ ok: true, item: { timeZone: 'UTC' } });
    expect(moved.ok && moved.item.nextDueAt).not.toBe(daily.nextDueAt);
  });

  it('a run handed out again belongs to the newer try: the older try is told stale and cannot report it', async () => {
    const ash = await person('ash');
    const item = await set(ash, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const [first] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    const [second] = (await claimDueRuns(at(HOUR + 20 * MIN))).filter((one) => one.runId === first.runId);
    expect([first.attempt, second.attempt]).toEqual([1, 2]);
    expect(await checkRun(first.runId, first.attempt, at(HOUR + 21 * MIN))).toEqual({ ok: false, reason: 'stale' });
    expect(await finishRun(first.runId, { attempt: first.attempt, state: 'done' }, at(HOUR + 21 * MIN))).toMatchObject({ ok: false, status: 409 });
    expect(await checkRun(second.runId, second.attempt, at(HOUR + 21 * MIN))).toEqual({ ok: true });
    expect(await finishRun(second.runId, { attempt: second.attempt, state: 'done', outcome: 'quiet' }, at(HOUR + 22 * MIN))).toMatchObject({ ok: true, applied: true });
  });

  it('a try past its lease takes no new outside step, but its report is still taken while it is the latest try', async () => {
    const ula = await person('ula');
    const item = await set(ula, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const [run] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === item.id);
    expect(await checkRun(run.runId, run.attempt, at(HOUR + 5 * MIN))).toEqual({ ok: true });
    expect(await checkRun(run.runId, run.attempt, at(HOUR + 12 * MIN))).toEqual({ ok: false, reason: 'expired' });
    expect(await finishRun(run.runId, { attempt: run.attempt, state: 'done', outcome: 'quiet' }, at(HOUR + 13 * MIN))).toMatchObject({ ok: true, applied: true });
  });

  it('a run lost while its Brick was off is not handed out again, and a one-off comes back due now', async () => {
    const bea = await person('bea');
    const once = await set(bea, { cadence: { type: 'once', at: at(HOUR).toISOString() } });
    const [run] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === once.id);
    await prisma.bot.update({ where: { id: bea.brickId }, data: { enabled: false } });
    expect((await claimDueRuns(at(HOUR + 20 * MIN))).filter((one) => one.itemId === once.id)).toEqual([]);
    expect((await runsOf(once.id))[0]).toMatchObject({ id: run.runId, state: 'dropped' });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: once.id } })).toMatchObject({ state: 'on', nextDueAt: at(HOUR + 20 * MIN) });
    await prisma.bot.update({ where: { id: bea.brickId }, data: { enabled: true } });
    expect((await claimDueRuns(at(HOUR + 25 * MIN))).filter((one) => one.itemId === once.id)).toHaveLength(1);
  });

  it('nothing is set on a Brick that is deleted, even when the two happen together', async () => {
    const col = await person('col');
    const second = await makeBrick(col.id, { name: 'Busy Brick' });
    const via = { uuid: col.uuid, brickId: second.id };
    const [made] = await Promise.all([createItem(second.id, { ...remind(), userId: col.uuid }, NOW), deleteBrick(second.id, col.id, NOW)]);
    const rows = await prisma.brickItem.findMany({ where: { botId: second.id } });
    // Whichever came first, nothing is left on for a deleted Brick
    expect(rows.filter((one) => one.state === 'on')).toEqual([]);
    expect(rows).toHaveLength(made.ok ? 1 : 0);
    expect(await createItem(second.id, { ...remind(), userId: via.uuid }, NOW)).toMatchObject({ ok: false });
  });

  it('keeps to the runs a day for watches and goals, but never for reminders', async () => {
    const jo = await person('jo');
    await saveServerLimits({ bricks: { runsPerDay: 2 } }, jo.id);
    try {
      const watches = [] as string[];
      for (const name of ['a', 'b', 'c']) watches.push((await set(jo, { kind: 'watch', words: name, condition: 'It changes', cadence: { type: 'every', minutes: 60 } })).id);
      const reminders = [] as string[];
      for (const name of ['x', 'y', 'z']) reminders.push((await set(jo, { words: name })).id);
      const claimed = await claimDueRuns(at(HOUR + MIN));
      expect(claimed.filter((one) => watches.includes(one.itemId))).toHaveLength(2);
      expect(claimed.filter((one) => reminders.includes(one.itemId))).toHaveLength(3);
    } finally {
      await saveServerLimits({ bricks: { runsPerDay: 24 } }, jo.id);
    }
  });

  it('a found outcome asks its person, and only their "done" closes the goal and the checks it set; a reminder of theirs stays', async () => {
    const noor = await person('noor');
    const goal = await set(noor, { kind: 'goal', words: 'Get my visa', outcome: 'The visa is issued', cadence: { type: 'every', minutes: 60 } });
    const check = await createItem(noor.brickId, { userId: noor.uuid, kind: 'watch', words: 'Look at the embassy page', condition: 'It says approved', cadence: { type: 'every', minutes: 120 }, parentId: goal.id }, NOW);
    const reminder = await set(noor, { words: 'Bring my passport', cadence: { type: 'once', at: at(10 * HOUR).toISOString() } });
    expect(check).toMatchObject({ ok: true, item: { setBy: 'brick', parentId: goal.id } });
    // A check is set by a goal of this person that is on, never someone else's and never a missing one
    expect(await createItem(noor.brickId, { userId: noor.uuid, kind: 'watch', words: 'x', condition: 'y', cadence: { type: 'every', minutes: 120 }, parentId: 'nope' }, NOW)).toMatchObject({ ok: false, code: 'needs_goal' });
    const [started] = (await claimDueRuns(at(HOUR + MIN))).filter((one) => one.itemId === goal.id);
    const ended = await finishRun(started.runId, { attempt: started.attempt, state: 'done', outcome: 'spoke', result: 'The visa is issued', reached: true, progress: { statusLine: 'Visa issued' } }, at(HOUR + 2 * MIN));
    expect(ended).toMatchObject({ ok: true, applied: true, askPerson: 'unsure', item: { state: 'on', asking: 'unsure' } });
    expect(await prisma.brickItem.findUnique({ where: { id: (check as { item: { id: string } }).item.id } })).toMatchObject({ state: 'on' });
    expect(await changeItem(noor.brickId, goal.id, { userId: noor.uuid, action: 'done' }, at(HOUR + 3 * MIN))).toMatchObject({ ok: true, item: { state: 'done', result: 'The visa is issued', asking: null } });
    expect(await prisma.brickItem.findUnique({ where: { id: (check as { item: { id: string } }).item.id } })).toMatchObject({ state: 'done', nextDueAt: null });
    expect(await prisma.brickItem.findUnique({ where: { id: reminder.id } })).toMatchObject({ state: 'on' });
    // Pausing a goal pauses its checks; resuming brings them back
    const goal2 = await set(noor, { kind: 'goal', words: 'Sell the car', outcome: 'The car is sold', cadence: { type: 'every', minutes: 60 } });
    const check2 = await createItem(noor.brickId, { userId: noor.uuid, kind: 'watch', words: 'Messages', condition: 'A buyer', cadence: { type: 'every', minutes: 60 }, parentId: goal2.id }, NOW);
    if (!check2.ok) throw new Error('expected the check');
    await changeItem(noor.brickId, goal2.id, { userId: noor.uuid, action: 'pause' }, NOW);
    expect(await prisma.brickItem.findUnique({ where: { id: check2.item.id } })).toMatchObject({ state: 'paused', nextDueAt: null });
    await changeItem(noor.brickId, goal2.id, { userId: noor.uuid, action: 'resume' }, at(HOUR));
    expect(await prisma.brickItem.findUnique({ where: { id: check2.item.id } })).toMatchObject({ state: 'on', nextDueAt: at(2 * HOUR) });
  });

  describe('a goal that is not sure, or whose date has passed, asks its person once', () => {
    it('keeps the question about a found outcome when a later check is only unsure', async () => {
      const { goal } = await newGoal('askfound');
      const found = await check(goal, 1, { state: 'done', outcome: 'waiting', result: 'The visa is issued', ask: 'unsure', askAgain: true });
      expect(found.askPerson).toBe('unsure');
      expect((await check(goal, 2, unsure)).askPerson).toBeNull();
      expect(await itemRow(goal.id)).toMatchObject({ askRunId: found.runId, askKept: 'found' });
      expect(await markAsked(found.runId)).toEqual({ ok: true, asked: true });
    });

    it('asks a plain question over a found one that was never said for a day', async () => {
      const { goal } = await newGoal('askstale');
      await check(goal, 1, { state: 'done', outcome: 'waiting', result: 'The visa is issued', ask: 'unsure', askAgain: true });
      expect((await check(goal, 26, unsure)).askPerson).toBe('unsure');
    });

    async function newGoal(name: string) {
      const who = await person(name);
      const goal = await set(who, { kind: 'goal', words: 'Get my visa', outcome: 'The visa is issued', cadence: { type: 'every', minutes: 60 } });
      return { who, goal };
    }
    // One check of the goal, at the given hour, reported as the bot server would
    async function check(goal: { id: string }, hour: number, report: Omit<z.infer<typeof runReportSchema>, 'attempt'>) {
      const [one] = (await claimDueRuns(at(hour * HOUR + MIN))).filter((run) => run.itemId === goal.id);
      if (!one) throw new Error('no run was due');
      const done = await finishRun(one.runId, { ...report, attempt: one.attempt }, at(hour * HOUR + 2 * MIN));
      if (!done.ok) throw new Error(done.error);
      return { ...done, runId: one.runId };
    }
    const unsure = { state: 'done' as const, outcome: 'waiting' as const, result: 'Not sure the visa is issued yet', ask: 'unsure' as const };
    const itemRow = (id: string) => prisma.brickItem.findUniqueOrThrow({ where: { id } });

    it('asks once: owed until the bot server confirms, never again while it is open, and the same question is asked again only while unconfirmed', async () => {
      const { goal } = await newGoal('askone');
      const first = await check(goal, 1, unsure);
      expect(first.askPerson).toBe('unsure');
      expect(first.item.asking).toBe('unsure');
      // The question never went out (no confirm): the next run that asks it is told to ask it again, with its own run as the one to confirm
      const second = await check(goal, 2, unsure);
      expect(second.askPerson).toBe('unsure');
      // A late confirm from the first run marks nothing; the newest run's confirm does, once
      expect(await markAsked(first.runId)).toEqual({ ok: true, asked: false });
      expect(await markAsked('00000000-0000-4000-8000-000000000000')).toMatchObject({ ok: false, status: 404 });
      expect(await markAsked(second.runId)).toEqual({ ok: true, asked: true });
      expect(await markAsked(second.runId)).toEqual({ ok: true, asked: false });
      // Open and asked: later checks add nothing, whatever they find, and a different question waits behind it
      const third = await check(goal, 3, unsure);
      expect(third.askPerson).toBeNull();
      expect((await check(goal, 4, { ...unsure, ask: 'date_passed' })).askPerson).toBeNull();
      expect((await itemRow(goal.id)).askKind).toBe('unsure');
    });

    it('an answer that names its question lands only while that question is the open one', async () => {
      const { who, goal } = await newGoal('askwhich');
      const first = await check(goal, 1, unsure);
      await markAsked(first.runId);
      const tap = (action: 'keep' | 'done', askRun: string, when: number) => changeItem(who.brickId, goal.id, { userId: who.uuid, action, askRun }, at(when));
      expect(await tap('keep', first.runId, HOUR + 5 * MIN)).toMatchObject({ ok: true, item: { asking: null } });
      // A different question is open now: the old message's buttons change nothing
      const next = await check(goal, 3, { ...unsure, ask: 'date_passed', result: 'The date has passed' });
      for (const action of ['keep', 'done'] as const) expect(await tap(action, first.runId, 3 * HOUR + 5 * MIN)).toMatchObject({ ok: false, status: 409, code: 'wrong_state' });
      expect(await itemRow(goal.id)).toMatchObject({ state: 'on', askKind: 'date_passed', askRunId: next.runId });
      expect(await tap('done', next.runId, 3 * HOUR + 10 * MIN)).toMatchObject({ ok: true, item: { state: 'done' } });
    });

    it('keep going answers it: the goal carries on untouched and that question is never asked of this goal again', async () => {
      const { who, goal } = await newGoal('askkeep');
      const asked = await check(goal, 1, unsure);
      await markAsked(asked.runId);
      const before = await itemRow(goal.id);
      const kept = await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'keep' }, at(HOUR + 5 * MIN));
      expect(kept).toMatchObject({ ok: true, item: { state: 'on', asking: null } });
      // Nothing it runs changed: same revision, still due as before
      expect(await itemRow(goal.id)).toMatchObject({ revision: before.revision, nextDueAt: before.nextDueAt, askKind: null, askKept: 'unsure' });
      expect((await check(goal, 2, unsure)).askPerson).toBeNull();
      // Another kind of question is still its to ask, once
      const date = await check(goal, 3, { ...unsure, ask: 'date_passed', result: 'The date has passed' });
      expect(date.askPerson).toBe('date_passed');
      // Keep going with nothing open does nothing, and only a goal asks
      expect(await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'keep' }, at(4 * HOUR))).toMatchObject({ ok: true });
      expect(await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'keep' }, at(4 * HOUR))).toMatchObject({ ok: true, item: { asking: null } });
      const reminder = await set(who, { words: 'Call mum' });
      expect(await changeItem(who.brickId, reminder.id, { userId: who.uuid, action: 'keep' }, at(4 * HOUR))).toMatchObject({ ok: false, code: 'wrong_state' });
    });

    it('keep going does not silence a goal that finds its outcome later, which asks again once a day at most', async () => {
      const { who, goal } = await newGoal('asknew');
      await markAsked((await check(goal, 1, unsure)).runId);
      await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'keep' }, at(HOUR + 5 * MIN));
      expect((await check(goal, 2, unsure)).askPerson).toBeNull();
      const askedAt = (when: Date) => prisma.brickItem.update({ where: { id: goal.id }, data: { askToldAt: when } });
      // Asked an hour ago: not yet
      await askedAt(at(2 * HOUR));
      expect((await check(goal, 3, { ...unsure, askAgain: true })).askPerson).toBeNull();
      await askedAt(at(-2 * DAY));
      expect((await check(goal, 4, { ...unsure, askAgain: true })).askPerson).toBe('unsure');
    });

    it('a found outcome replaces an earlier question nobody answered, once, and closing on it keeps its line', async () => {
      const { who, goal } = await newGoal('askunanswered');
      await markAsked((await check(goal, 1, unsure)).runId);
      const found = { ...unsure, result: 'Your visa is issued.', askAgain: true };
      const askedAt = (when: Date) => prisma.brickItem.update({ where: { id: goal.id }, data: { askToldAt: when } });
      await askedAt(at(HOUR));
      expect((await check(goal, 2, found)).askPerson).toBeNull();
      await askedAt(at(-2 * DAY));
      const asked = await check(goal, 3, found);
      expect(asked.askPerson).toBe('unsure');
      await markAsked(asked.runId);
      // The found question is open: it is not put again, however long it waits
      await askedAt(at(-2 * DAY));
      expect((await check(goal, 4, found)).askPerson).toBeNull();
      expect(await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'done' }, at(5 * HOUR))).toMatchObject({ ok: true, item: { state: 'done', result: 'Your visa is issued.' } });
    });

    it('holds a found question to the day whatever it is asked as', async () => {
      const { who, goal } = await newGoal('asktwice');
      const found = { ...unsure, result: 'Your visa is issued.', askAgain: true };
      await markAsked((await check(goal, 1, unsure)).runId);
      await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'keep' }, at(HOUR + 5 * MIN));
      await prisma.brickItem.update({ where: { id: goal.id }, data: { askToldAt: at(HOUR) } });
      expect((await check(goal, 2, { ...found, ask: 'date_passed' })).askPerson).toBeNull();
      // A plain question about the date was never asked, and still is
      expect((await check(goal, 3, { ...unsure, ask: 'date_passed' })).askPerson).toBe('date_passed');
    });

    it('keep going before the question was confirmed still counts the day from the answer', async () => {
      const { who, goal } = await newGoal('askearly');
      await check(goal, 1, unsure);
      await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'keep' }, at(HOUR + 5 * MIN));
      expect((await itemRow(goal.id)).askToldAt).toEqual(at(HOUR + 5 * MIN));
      expect((await check(goal, 2, { ...unsure, askAgain: true })).askPerson).toBeNull();
    });

    it('closing it or changing it answers it too, and a changed or reopened goal can ask afresh', async () => {
      const closing = await newGoal('askclose');
      await check(closing.goal, 1, unsure);
      expect(await changeItem(closing.who.brickId, closing.goal.id, { userId: closing.who.uuid, action: 'done', result: 'No longer needed' }, at(HOUR + 5 * MIN))).toMatchObject({ ok: true, item: { state: 'done', asking: null } });
      expect(await itemRow(closing.goal.id)).toMatchObject({ askKind: null, askRunId: null, askToldAt: null });

      const changing = await newGoal('askchange');
      const asked = await check(changing.goal, 1, unsure);
      await markAsked(asked.runId);
      await changeItem(changing.who.brickId, changing.goal.id, { userId: changing.who.uuid, action: 'keep' }, at(HOUR + 3 * MIN));
      expect(await itemRow(changing.goal.id)).toMatchObject({ askKept: 'unsure' });
      // New terms are a new goal as far as its questions go: what was kept no longer applies, and it can ask again
      await changeItem(changing.who.brickId, changing.goal.id, { userId: changing.who.uuid, action: 'change', change: { outcome: 'A visa for two years is issued' } }, at(HOUR + 4 * MIN));
      expect(await itemRow(changing.goal.id)).toMatchObject({ askKept: null, askKind: null });
      expect((await check(changing.goal, 2, unsure)).askPerson).toBe('unsure');
      // Closing and reopening starts over as well
      await changeItem(changing.who.brickId, changing.goal.id, { userId: changing.who.uuid, action: 'done' }, at(2 * HOUR + 5 * MIN));
      await changeItem(changing.who.brickId, changing.goal.id, { userId: changing.who.uuid, action: 'reopen' }, at(3 * HOUR));
      expect(await itemRow(changing.goal.id)).toMatchObject({ askKind: null, askKept: null });
    });

    it('a "reached" report needs the evidence, asks over an open question, and never closes the goal', async () => {
      const { goal } = await newGoal('askreach');
      await check(goal, 1, unsure);
      // A goal says so with the result, and is never done and asking at once
      expect(runReportSchema.safeParse({ state: 'done', attempt: 1, reached: true }).success).toBe(false);
      expect(runReportSchema.safeParse({ state: 'done', attempt: 1, reached: true, result: '  ' }).success).toBe(false);
      expect(runReportSchema.safeParse({ state: 'done', attempt: 1, reached: true, result: 'Issued', ask: 'unsure' }).success).toBe(false);
      expect(runReportSchema.safeParse({ state: 'done', attempt: 1, reached: true, result: 'Visa issued on 12 Nov' }).success).toBe(true);
      const ended = await check(goal, 2, { state: 'done', outcome: 'spoke', result: 'The visa was issued on 12 Nov', reached: true });
      expect(ended).toMatchObject({ askPerson: 'unsure', item: { state: 'on', asking: 'unsure' } });
      expect(await itemRow(goal.id)).toMatchObject({ state: 'on', askKind: 'unsure', askRunId: ended.runId, askKept: 'found' });
    });

    it('asks nothing from a check that began before the owner\u2019s Forget, whichever way it words what it found', async () => {
      for (const report of [{ ...unsure, askAgain: true }, unsure, { state: 'done' as const, outcome: 'spoke' as const, result: 'Issued', reached: true }]) {
        const who = await person(`askforgot${Object.keys(report).join('')}`);
        const goal = await set(who, { kind: 'goal', words: 'Visa', outcome: 'Issued', cadence: { type: 'every', minutes: 60 } });
        const [one] = (await claimDueRuns(at(HOUR + MIN))).filter((run) => run.itemId === goal.id);
        await prisma.brickItem.update({ where: { id: goal.id }, data: { recordsClearedAt: at(HOUR + 2 * MIN) } });
        expect(await finishRun(one.runId, { ...report, attempt: one.attempt }, at(HOUR + 3 * MIN))).toMatchObject({ ok: true, askPerson: null, item: { state: 'on', asking: null } });
      }
    });

    it('asks only for a goal, only while its run is still the item, and never for a failed run', async () => {
      const who = await person('askonly');
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect((await check(watch, 1, unsure)).askPerson).toBeNull();
      const goal = await set(who, { kind: 'goal', words: 'Visa', outcome: 'Issued', cadence: { type: 'every', minutes: 60 } });
      expect((await check(goal, 1, { state: 'failed', error: 'The site did not answer', ask: 'unsure' })).askPerson).toBeNull();
      // Changed after the run was claimed: nothing of what it reports is applied, and nothing is asked
      const [one] = (await claimDueRuns(at(2 * HOUR + MIN))).filter((run) => run.itemId === goal.id);
      await changeItem(who.brickId, goal.id, { userId: who.uuid, action: 'change', change: { words: 'Get my work visa' } }, at(2 * HOUR + 2 * MIN));
      const late = await finishRun(one.runId, { ...unsure, attempt: one.attempt }, at(2 * HOUR + 3 * MIN));
      expect(late).toMatchObject({ ok: true, applied: false, askPerson: null });
      expect((await itemRow(goal.id)).askKind).toBeNull();
    });
  });

  it('an account that never asked for one has nothing: no items, no runs, whatever the clock says', async () => {
    const quiet = await person('quiet');
    // Every claim hands out the work of EVERYONE in the database: the goals and tasks the tests above left behind come due every day, so
    // seven claims over 7 days made 50 to 90 runs each (about 1.2 s a claim, 8 to 9 s in all) against jest's 10 s limit, and the time grew
    // with every test added to this file. Only the work these tests left is cleared (never anyone else's rows): what is checked is that
    // asking for work, again and again, makes nothing for an account that never asked
    await prisma.brickItem.deleteMany({ where: { ownerId: { in: people.filter((id) => id !== quiet.id) } } });
    // One controlled due item of someone else stays, so every claim really has work to hand out: a fault that makes something for the quiet
    // account only while it is handing out another person's work cannot pass on an empty database
    const busy = await person('busy');
    const busyItem = await set(busy);
    const claimed = [];
    for (let day = 1; day <= 7; day++) claimed.push(...(await claimDueRuns(at(day * DAY))));
    expect(claimed.some((one) => one.itemId === busyItem.id && one.userId === busy.uuid)).toBe(true);
    expect(await runsOf(busyItem.id)).toHaveLength(1);
    expect(await prisma.brickItem.count({ where: { ownerId: quiet.id } })).toBe(0);
    expect(await prisma.brickItemRun.count({ where: { item: { ownerId: quiet.id } } })).toBe(0);
    expect(await prisma.bot.count({ where: { ownerId: quiet.id } })).toBe(1);
    expect(await prisma.botsAiUsage.count({ where: { botId: quiet.brickId } })).toBe(0);
  });

  describe('usage: goals and tasks use their owner’s Universe AI inside a share, and wait with their work saved when it is used up', () => {
    // The first reply of the person's window was at NOW; it lasts 5 hours, so it ends at 11:00 UTC
    const WINDOW_ENDS = at(5 * HOUR);

    async function usage(who: { id: string; brickId: string }, count: number, channel: 'dm' | 'task', brickRunId: string | null = null) {
      await prisma.botsAiProvider.upsert({ where: { providerId: 'universe-ai' }, create: { providerId: 'universe-ai', name: 'Universe AI', type: 'universe-ai', enabled: true }, update: {} });
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: count }, () => ({ botId: who.brickId, providerId: 'universe-ai', talkedPersonId: who.id, channel, brickRunId, timestamp: at(MIN) })) });
      await prisma.replyWindow.upsert({ where: { key: `ua:person:${who.id}` }, create: { key: `ua:person:${who.id}`, startedAt: NOW }, update: { startedAt: NOW } });
    }
    const mineIn = (work: { runs: { itemId: string }[] }, ...ids: string[]) => work.runs.filter((one) => ids.includes(one.itemId));

    it('runs a watch while goals and tasks are inside their share, and leaves live chat its room', async () => {
      const gsabel = await person('gsabel');
      const watch = await set(gsabel, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      // 8 of the 9 replies goals and tasks may use (30% of 30) are used
      await usage(gsabel, 8, 'task');
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), watch.id)).toHaveLength(1);
      // Chat is far from its limit and still allowed
      expect(await checkReplyAllowance(gsabel.brickId, { userId: gsabel.uuid, isGuest: false, source: 'universe-ai' }, at(HOUR + 2 * MIN))).toEqual({ allowed: true });
    });

    it('a check that keeps to hours names a time inside them, and a lost notice is not sent again outside them', async () => {
      const nora = await person('gsnora-hours');
      const watch = await set(nora, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 60, from: '08:00', to: '10:05' } });
      await usage(nora, 9, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      // The usage is back at 2 PM, after its hours: it carries on at 8 the next morning
      expect(first.held.find((one) => one.itemId === watch.id)).toMatchObject({ resumesAt: at(23 * HOUR).toISOString() });
      // 10:13, never confirmed: outside its hours, so nothing is said
      expect((await claimWork(at(HOUR + 13 * MIN))).held.filter((one) => one.itemId === watch.id)).toEqual([]);
      expect(mineIn(await claimWork(at(23 * HOUR + MIN)), watch.id)).toHaveLength(1);
    });

    it('a notice kept back outside its hours never keeps another from being sent again', async () => {
      // Only this test's waits, so the batch of one below is decided by them alone
      await prisma.brickItem.deleteMany({ where: { ownerId: { in: people } } });
      const rima = await person('gsrima-hours');
      const night = await set(rima, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 60, from: '08:00', to: '10:05' } });
      const plain = await set(rima, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(rima, 9, 'task');
      await claimWork(at(HOUR + 2 * MIN));
      // The one with hours has waited longest
      await prisma.brickItem.update({ where: { id: plain.id }, data: { heldSince: at(HOUR + 3 * MIN) } });
      expect((await claimWork(at(HOUR + 13 * MIN), 1, 1)).held.map((one) => one.itemId)).toEqual([plain.id]);
      expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: night.id } })).heldSince).not.toBeNull();
    });

    it('holds a watch once its share is used, says so once with when it carries on, runs nothing meanwhile and carries on when the usage is back', async () => {
      const gsbea = await person('gsbea');
      const watch = await set(gsbea, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const briefing = await set(gsbea, { kind: 'schedule', words: 'Morning', cadence: { type: 'every', minutes: 60 } });
      const reminder = await set(gsbea, { words: 'Call mum' });
      await usage(gsbea, 9, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      expect(mineIn(first, watch.id, briefing.id)).toEqual([]);
      // A reminder is fixed text with no AI: it still comes
      expect(mineIn(first, reminder.id)).toHaveLength(1);
      expect(first.held.filter((one) => one.userId === gsbea.uuid).map((one) => one.itemId).sort()).toEqual([watch.id, briefing.id].sort());
      expect(first.held.find((one) => one.itemId === watch.id)).toMatchObject({ kind: 'watch', brickId: gsbea.brickId, resumesAt: WINDOW_ENDS.toISOString(), timeZone: expect.any(String) });
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ state: 'on', nextDueAt: WINDOW_ENDS });
      expect(await runsOf(watch.id)).toHaveLength(0);
      // Asked again soon, before anything confirmed it: nothing runs and the same notice is not handed out twice in a row
      const soon = await claimWork(at(HOUR + 5 * MIN));
      expect(mineIn(soon, watch.id, briefing.id)).toEqual([]);
      expect(soon.held.filter((one) => one.userId === gsbea.uuid)).toEqual([]);
      // The answer never reached the bot server and nothing was confirmed: after the retry interval it is handed out again, never lost
      const retry = await claimWork(at(HOUR + 13 * MIN));
      expect(retry.held.filter((one) => one.userId === gsbea.uuid).map((one) => one.itemId).sort()).toEqual([watch.id, briefing.id].sort());
      expect(mineIn(retry, watch.id, briefing.id)).toEqual([]);
      const offered = retry.held.find((one) => one.itemId === watch.id)!;
      // The resent notice carries the item's time zone too (the retry path reads it again)
      expect(offered.timeZone).toBe(first.held.find((one) => one.itemId === watch.id)!.timeZone);
      expect(offered.waitId).toBe(first.held.find((one) => one.itemId === watch.id)!.waitId);
      // Those handed out together name one message, and a notice handed out again keeps that name
      const named = (work: typeof first) => new Set(work.held.filter((one) => one.userId === gsbea.uuid).map((one) => one.delivery));
      expect(named(first).size).toBe(1);
      expect(named(retry)).toEqual(named(first));
      // A confirm for another wait marks nothing; the right one keeps it, and it is not handed out again for this wait
      expect(await markHeldTold(watch.id, new Date(0).toISOString())).toEqual({ ok: true, told: false });
      expect(await markHeldTold('00000000-0000-4000-8000-000000000000', offered.waitId)).toMatchObject({ ok: false, status: 404 });
      expect(await markHeldTold(watch.id, offered.waitId)).toEqual({ ok: true, told: true });
      expect(await markHeldTold(watch.id, offered.waitId)).toEqual({ ok: true, told: false });
      const after = await claimWork(at(2 * HOUR));
      expect(mineIn(after, watch.id, briefing.id)).toEqual([]);
      expect(after.held.filter((one) => one.userId === gsbea.uuid).map((one) => one.itemId)).toEqual([briefing.id]);
      // Only one of the two was confirmed: the other is still the same message, so the chat does not notify again
      expect(after.held.find((one) => one.itemId === briefing.id)!.delivery).toBe(offered.delivery);
      // The window ends: they carry on, as ordinary runs, and nothing is marked late
      const back = await claimWork(at(5 * HOUR + MIN));
      expect(mineIn(back, watch.id, briefing.id)).toHaveLength(2);
      expect(mineIn(back, watch.id)[0]).toMatchObject({ late: false, fresh: false });
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldSince: null, heldToldAt: null, heldNoticeAt: null });
    });

    it('makes a person’s waiting items due at once when they are given room, and looks again before running them', async () => {
      const gsdana = await person('gsdana');
      const watch = await set(gsdana, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsdana, 9, 'task');
      await claimWork(at(HOUR + 2 * MIN));
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ nextDueAt: WINDOW_ENDS });
      await wakeWaitingItems((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).ownerId, at(HOUR + 3 * MIN));
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ nextDueAt: at(HOUR + 3 * MIN) });
      // Still no room here (nothing was really given): it goes back to waiting and nothing runs
      const work = await claimWork(at(HOUR + 4 * MIN), 1000, 0);
      expect(mineIn(work, watch.id)).toEqual([]);
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ nextDueAt: WINDOW_ENDS });
    });

    it('holds a goal while the person’s whole window is used up, even before goals and tasks used their share', async () => {
      const gscy = await person('gscy');
      const goal = await set(gscy, { kind: 'goal', words: 'Visa', outcome: 'Issued', cadence: { type: 'every', minutes: 60 } });
      await usage(gscy, 30, 'dm');
      const work = await claimWork(at(HOUR + 2 * MIN));
      expect(mineIn(work, goal.id)).toEqual([]);
      expect(work.held.map((one) => one.itemId)).toContain(goal.id);
      expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: goal.id } })).heldSince).not.toBeNull();
    });

    it('a wait ends when the item is paused, resumed or changed: nothing is owed and nothing stale is handed out, and a new wait is told afresh', async () => {
      const gspau = await person('gspau');
      const watch = await set(gspau, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gspau, 9, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      expect(first.held.map((one) => one.itemId)).toContain(watch.id);
      // Paused and resumed while the notice was never confirmed: nothing is left owing, so no notice for a wait that is not there
      await changeItem(gspau.brickId, watch.id, { userId: gspau.uuid, action: 'pause' }, at(HOUR + 3 * MIN));
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldSince: null, heldToldAt: null, heldNoticeAt: null });
      await changeItem(gspau.brickId, watch.id, { userId: gspau.uuid, action: 'resume' }, at(HOUR + 4 * MIN));
      const quiet = await claimWork(at(HOUR + 30 * MIN));
      expect(quiet.held.filter((one) => one.itemId === watch.id)).toEqual([]);
      // Still used up when it comes due: a new wait, told afresh with its own wait id
      const again = await claimWork(at(2 * HOUR + 10 * MIN));
      const fresh = again.held.find((one) => one.itemId === watch.id);
      expect(fresh).toBeDefined();
      expect(fresh!.waitId).not.toBe(first.held.find((one) => one.itemId === watch.id)!.waitId);
    });

    it('a goal or task that is the first use of a window starts it, so what goals and tasks use is counted and held against their share', async () => {
      const gswin = await person('gswin');
      const watch = await set(gswin, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect(await prisma.replyWindow.findUnique({ where: { key: `ua:person:${gswin.id}` } })).toBeNull();
      const started = (await claimWork(at(HOUR + 2 * MIN))).runs.find((one) => one.itemId === watch.id)!;
      expect(started).toBeDefined();
      await finishRun(started.runId, { attempt: started.attempt, state: 'done', outcome: 'quiet' }, at(HOUR + 3 * MIN));
      expect((await prisma.replyWindow.findUniqueOrThrow({ where: { key: `ua:person:${gswin.id}` } })).startedAt).toEqual(at(HOUR + 2 * MIN));
      // The model calls of those runs are counted from the start of that window: 9 is their whole share
      await prisma.botsAiProvider.upsert({ where: { providerId: 'universe-ai' }, create: { providerId: 'universe-ai', name: 'Universe AI', type: 'universe-ai', enabled: true }, update: {} });
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: 9 }, () => ({ botId: gswin.brickId, providerId: 'universe-ai', talkedPersonId: gswin.id, channel: 'task', timestamp: at(HOUR + 3 * MIN) })) });
      const next = await claimWork(at(2 * HOUR + 5 * MIN));
      expect(mineIn(next, watch.id)).toEqual([]);
      expect(next.held.map((one) => one.itemId)).toContain(watch.id);
    });

    it('counts the runs already handed out, so a batch that falls due together is held to the room there is', async () => {
      const gsbat = await person('gsbat');
      const first = await set(gsbat, { kind: 'watch', words: 'One', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const second = await set(gsbat, { kind: 'watch', words: 'Two', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const third = await set(gsbat, { kind: 'watch', words: 'Three', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      // 7 of the 9 calls goals and tasks may use are used: room for two more, not three
      await usage(gsbat, 7, 'task');
      const work = await claimWork(at(HOUR + 2 * MIN));
      expect(mineIn(work, first.id, second.id, third.id)).toHaveLength(2);
      expect(work.held.filter((one) => one.userId === gsbat.uuid)).toHaveLength(1);
    });

    it('a run on the owner’s own key is not counted against the Universe AI room of their other Bricks', async () => {
      const gsmix = await person('gsmix');
      const own = await makeBrick(gsmix.id, { name: 'Own key Brick' });
      await prisma.bot.update({ where: { id: own.id }, data: { aiProviderRef: 'my-own-key' } });
      // 8 of the 9 calls goals and tasks may use are used; the room is one more
      await usage(gsmix, 8, 'task');
      const onOwnKey = await set({ uuid: gsmix.uuid, brickId: own.id }, { kind: 'watch', words: 'Mine', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const onUniverse = await set(gsmix, { kind: 'watch', words: 'Ours', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      // The own-key run is handed out first (it is never held) and takes none of the room: the Universe AI one still runs
      const work = await claimWork(at(HOUR + 2 * MIN));
      expect(mineIn(work, onOwnKey.id, onUniverse.id)).toHaveLength(2);
      expect(work.held.filter((one) => one.userId === gsmix.uuid)).toEqual([]);
    });

    it('a run that has written a call holds no place more, so nothing is counted twice', async () => {
      const gspast = await person('gspast');
      const first = await set(gspast, { kind: 'watch', words: 'One', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      // Set a little later, so it falls due after the first one's run has been handed out
      const second = await set(gspast, { kind: 'watch', words: 'Two', condition: 'It drops', cadence: { type: 'every', minutes: 60 } }, at(3 * MIN));
      // 7 of the 9 calls goals and tasks may use are used
      await usage(gspast, 7, 'task');
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), first.id)).toHaveLength(1);
      // The run writes one call, naming itself, while it is still open: 8 are counted, and it holds no place more
      const started = await prisma.brickItemRun.findFirstOrThrow({ where: { itemId: first.id } });
      await prisma.botsAiUsage.create({ data: { botId: gspast.brickId, providerId: 'universe-ai', talkedPersonId: gspast.id, channel: 'task', brickRunId: started.id, timestamp: at(HOUR + 3 * MIN) } });
      const work = await claimWork(at(HOUR + 5 * MIN));
      expect(mineIn(work, second.id)).toHaveLength(1);
      expect(work.held.filter((one) => one.userId === gspast.uuid)).toEqual([]);
    });

    it('lets a waiting item carry on before its window ends when room comes back: extra usage, or its Brick moved to its own key', async () => {
      const gsstays = await person('gsstays');
      const watch = await set(gsstays, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsstays, 9, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      expect(first.held.map((one) => one.itemId)).toContain(watch.id);
      // Still used up: nothing changes, it keeps waiting
      expect(mineIn(await claimWork(at(HOUR + 20 * MIN)), watch.id)).toEqual([]);
      // No limit is given: the next ask carries it on, and what it was waiting for is cleared
      await recordGrant({ personId: gsstays.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: gsstays.id, grantKey: `gsstays-none-${randomUUID()}`, noLimit: true });
      expect(mineIn(await claimWork(at(HOUR + 25 * MIN)), watch.id)).toHaveLength(1);
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldSince: null, heldToldAt: null, heldNoticeAt: null });
    });

    it('looks again at every waiting item, so ones that stay held never keep a later one from carrying on', async () => {
      const stay = [await person('gsstay1'), await person('gsstay2'), await person('gsstay3')];
      const later = await person('gslater');
      const owners = [...stay, later];
      const watches: Awaited<ReturnType<typeof set>>[] = [];
      for (const one of owners) {
        await usage(one, 9, 'task');
        watches.push(await set(one, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } }));
      }
      await claimWork(at(HOUR + 2 * MIN));
      for (const watch of watches) expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).heldSince).not.toBeNull();
      // Room comes back only for the owner of the item with the highest id, with a page of two: the pages before it are all still held, so the
      // item that can carry on is surely on a later page
      const byId = [...watches].sort((a, b) => a.id.localeCompare(b.id));
      const lastItem = byId[byId.length - 1];
      const lastOwner = owners[watches.indexOf(lastItem)];
      await recordGrant({ personId: lastOwner.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: lastOwner.id, grantKey: `gslater-none-${randomUUID()}`, noLimit: true });
      // Each ask looks at two, and the next one carries on after them: the last is reached after enough asks
      const seen: string[] = [];
      for (let ask = 0; ask < 100 && !seen.includes(lastItem.id); ask++) seen.push(...mineIn(await claimWork(at(HOUR + 25 * MIN), 50, 2), ...byId.map((one) => one.id)).map((run) => run.itemId));
      expect(seen).toEqual([lastItem.id]);
    });

    it('lets room that fits only some of a person’s waiting items carry on only those: the rest keep their wait and are not told again', async () => {
      const gspart = await person('gspart');
      const items = [];
      for (const words of ['A', 'B', 'C']) items.push(await set(gspart, { kind: 'watch', words, condition: 'It drops', cadence: { type: 'every', minutes: 60 } }));
      await usage(gspart, 9, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      expect(first.held.filter((one) => one.userId === gspart.uuid)).toHaveLength(3);
      // The bot server told them all
      for (const note of first.held.filter((one) => one.userId === gspart.uuid)) expect(await markHeldTold(note.itemId, note.waitId)).toEqual({ ok: true, told: true });
      const before = await prisma.brickItem.findMany({ where: { id: { in: items.map((one) => one.id) } } });
      // One place comes free: only one of the three can carry on
      const row = await prisma.botsAiUsage.findFirstOrThrow({ where: { talkedPersonId: gspart.id } });
      await prisma.botsAiUsage.delete({ where: { id: row.id } });
      const work = await claimWork(at(HOUR + 10 * MIN));
      expect(mineIn(work, ...items.map((one) => one.id))).toHaveLength(1);
      expect(work.held.filter((one) => one.userId === gspart.uuid)).toEqual([]);
      const ranId = mineIn(work, ...items.map((one) => one.id))[0].itemId;
      for (const was of before) {
        const now = await prisma.brickItem.findUniqueOrThrow({ where: { id: was.id } });
        if (was.id === ranId) expect(now).toMatchObject({ heldSince: null, heldToldAt: null, heldNoticeAt: null });
        else expect(now).toMatchObject({ heldSince: was.heldSince, heldToldAt: was.heldToldAt, heldNoticeAt: was.heldNoticeAt });
      }
    });

    it('lets extra usage with no limit carry on all of a person’s waiting items and clear their waits', async () => {
      const gsall = await person('gsall');
      const items = [];
      for (const words of ['A', 'B', 'C']) items.push(await set(gsall, { kind: 'watch', words, condition: 'It drops', cadence: { type: 'every', minutes: 60 } }));
      await usage(gsall, 9, 'task');
      await claimWork(at(HOUR + 2 * MIN));
      await recordGrant({ personId: gsall.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: gsall.id, grantKey: `gsall-none-${randomUUID()}`, noLimit: true });
      const work = await claimWork(at(HOUR + 10 * MIN));
      expect(mineIn(work, ...items.map((one) => one.id))).toHaveLength(3);
      for (const one of items) expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: one.id } })).toMatchObject({ heldSince: null, heldToldAt: null, heldNoticeAt: null });
    });

    it('a call that is not counted (a failed one) leaves its run holding its place, so a retry is never crowded out', async () => {
      const gsfail = await person('gsfail');
      const a = await set(gsfail, { kind: 'watch', words: 'A', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const b = await set(gsfail, { kind: 'watch', words: 'B', condition: 'It drops', cadence: { type: 'every', minutes: 60 } }, at(3 * MIN));
      // 8 of the 9 calls goals and tasks may use are used: room for one run
      await usage(gsfail, 8, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      expect(mineIn(first, a.id)).toHaveLength(1);
      expect(mineIn(first, b.id)).toEqual([]);
      const runA = first.runs.find((one) => one.itemId === a.id)!;
      // A's call failed: it is not counted, so A still holds its place and B keeps waiting
      await prisma.botsAiUsage.create({ data: { botId: gsfail.brickId, providerId: 'universe-ai', talkedPersonId: gsfail.id, channel: 'task', error: true, brickRunId: runA.runId, timestamp: at(HOUR + 3 * MIN) } });
      const next = await claimWork(at(HOUR + 5 * MIN));
      expect(mineIn(next, b.id)).toEqual([]);
      // The retry succeeds and is counted: the place is now used by a real call, and still nothing is free for B
      await prisma.botsAiUsage.create({ data: { botId: gsfail.brickId, providerId: 'universe-ai', talkedPersonId: gsfail.id, channel: 'task', brickRunId: runA.runId, timestamp: at(HOUR + 6 * MIN) } });
      expect(mineIn(await claimWork(at(HOUR + 7 * MIN)), b.id)).toEqual([]);
    });

    it('a call that names a run but is not a task call does not release the run’s place', async () => {
      const gsdm = await person('gsdm');
      const a = await set(gsdm, { kind: 'watch', words: 'A', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const b = await set(gsdm, { kind: 'watch', words: 'B', condition: 'It drops', cadence: { type: 'every', minutes: 60 } }, at(3 * MIN));
      await usage(gsdm, 8, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      const runA = first.runs.find((one) => one.itemId === a.id)!;
      await prisma.botsAiUsage.create({ data: { botId: gsdm.brickId, providerId: 'universe-ai', talkedPersonId: gsdm.id, channel: 'dm', brickRunId: runA.runId, timestamp: at(HOUR + 3 * MIN) } });
      expect(mineIn(await claimWork(at(HOUR + 5 * MIN)), b.id)).toEqual([]);
    });

    const OLD_SERVER = { itemReminder: false, noUsageNotice: false };
    const NEW_SERVER = { itemReminder: true, noUsageNotice: true };
    /** A super admin's exception: this person's Universe AI replies are `amount`, or none. */
    async function ownNumber(who: { id: string }, amount: number | null) {
      await saveException({ categoryId: 'universe_ai', ...(amount === null ? { schedule: 'none' as const } : { amount, schedule: 'once' as const }), recipients: { kind: 'people', userIds: [who.id] } }, { userId: who.id, superAdmin: true }, NOW);
    }
    async function ownKey(who: { id: string; brickId: string }, data: { downSince?: Date; ifDown?: 'universe-ai' | 'stop'; model?: string; settings?: object }, keyId = `key-${who.id}`) {
      await prisma.botsAiProvider.create({ data: { providerId: keyId, name: 'Mine', type: 'openai', enabled: true, ownerId: who.id, ...data } });
      await prisma.bot.update({ where: { id: who.brickId }, data: { aiProviderRef: keyId } });
    }

    it('a wait picked up late, outside the check’s hours, is the same wait and is not said again', async () => {
      const lina = await person('gslina-late');
      await ownNumber(lina, null);
      const watch = await set(lina, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 60, from: '08:00', to: '10:05' } });
      const told = (work: { held: { itemId: string; waitId: string }[] }) => work.held.filter((one) => one.itemId === watch.id);
      const [said] = told(await claimWork(at(HOUR + 2 * MIN), 20, undefined, undefined, NEW_SERVER));
      expect(await markHeldTold(watch.id, said.waitId)).toEqual({ ok: true, told: true });
      // The bot server is away, and asks again after the next day's hours
      expect(told(await claimWork(at(26 * HOUR), 20, undefined, undefined, NEW_SERVER))).toEqual([]);
      expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).heldSince?.toISOString()).toBe(said.waitId);
      expect(told(await claimWork(at(47 * HOUR + 2 * MIN), 20, undefined, undefined, NEW_SERVER))).toEqual([]);
    });

    it('a wait for the owner’s go-ahead on their own account is not ended by the check’s hours', async () => {
      const gsgohours = await person('gsgohours');
      await ownNumber(gsgohours, null);
      const watch = await set(gsgohours, { kind: 'watch', words: 'My inbox', condition: 'An email needs me', cadence: { type: 'every', minutes: 60, from: '08:00', to: '10:05' } });
      await claimWork(at(HOUR + 2 * MIN), 20, undefined, undefined, NEW_SERVER);
      // The Brick is moved to the owner's own account, and they have not said go on
      await ownKey(gsgohours, {});
      for (const when of [26 * HOUR, 47 * HOUR + 2 * MIN]) {
        expect(mineIn(await claimWork(at(when), 20, undefined, undefined, NEW_SERVER), watch.id)).toEqual([]);
      }
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldSince: at(HOUR + 2 * MIN) });
      expect(await runsOf(watch.id)).toHaveLength(0);
    });

    it('a person with no usage: nothing runs, the words for it go only to a server that has them, and Run now says so without a time', async () => {
      const gsnone = await person('gsnone');
      await ownNumber(gsnone, null);
      const watch = await set(gsnone, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const told = (work: { held: { itemId: string }[] }) => work.held.filter((one) => one.itemId === watch.id);
      expect(await goalsRoom(gsnone.id, at(HOUR))).toMatchObject({ ok: false, noUsage: true });
      const old = await claimWork(at(HOUR + 2 * MIN), 20, undefined, undefined, OLD_SERVER);
      expect(mineIn(old, watch.id)).toEqual([]);
      expect(told(old)).toEqual([]);
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldNoticeAt: null, heldSince: at(HOUR + 2 * MIN) });
      const after = await claimWork(at(HOUR + 20 * MIN), 20, undefined, undefined, NEW_SERVER);
      expect(mineIn(after, watch.id)).toEqual([]);
      expect(told(after)).toEqual([expect.objectContaining({ noUsage: true })]);
      // Never confirmed: offered again later, still only to a server that can word it
      expect(told(await claimWork(at(HOUR + 40 * MIN), 20, undefined, undefined, OLD_SERVER))).toEqual([]);
      expect(told(await claimWork(at(HOUR + 60 * MIN), 20, undefined, undefined, NEW_SERVER))).toEqual([expect.objectContaining({ noUsage: true })]);
      expect(await runsOf(watch.id)).toHaveLength(0);
      // The list says so too, so the screen does not say it carries on
      expect(await listItems(gsnone.brickId, gsnone.uuid)).toMatchObject({ ok: true, items: [{ id: watch.id, noUsage: true, nextDueAt: null, nextRegularAt: null }] });
      expect(await itemsForScreen(gsnone.id)).toMatchObject([{ id: watch.id, noUsage: true, nextDueAt: null }]);
      const asked = await changeItem(gsnone.brickId, watch.id, { userId: gsnone.uuid, action: 'run' }, at(2 * HOUR));
      expect(asked).toMatchObject({ ok: false, status: 409, code: 'no_usage' });
      expect(asked).not.toHaveProperty('until');
    });

    it('holds to the number the person really has, when a super admin gave them more', async () => {
      const gsmore = await person('gsmore');
      await ownNumber(gsmore, 100);
      const watch = await set(gsmore, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      // Past the 9 the signed-in number would give, inside the 30 their own number gives
      await usage(gsmore, 12, 'task');
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), watch.id)).toHaveLength(1);
    });

    it.each([
      ['Down and set to use Universe AI', 'universe-ai', true, false],
      ['Down and set to stop', 'stop', true, true],
      ['working', 'universe-ai', false, true],
    ] as const)('checks usage for a Brick on an own key that is %s', async (_name, ifDown, down, runs) => {
      const who = await person(`gskey-${ifDown}-${down}`);
      await ownKey(who, { ifDown, ...(down ? { downSince: NOW } : {}) });
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(who, 9, 'task');
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), watch.id)).toHaveLength(runs ? 1 : 0);
    });

    const mark = NOW.toISOString();
    it.each([
      ['whose only model is marked', 'universe-ai', { refusedModels: { one: mark } }, false],
      ['whose only model is marked, set to stop', 'stop', { refusedModels: { one: mark } }, true],
      ['with another model marked', 'universe-ai', { refusedModels: { other: mark } }, true],
    ] as const)('checks usage for a Brick on a working own key %s', async (name, ifDown, settings, runs) => {
      const who = await person(`gsmark-${ifDown}-${name.length}`);
      await ownKey(who, { ifDown, model: 'one', settings });
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(who, 9, 'task');
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), watch.id)).toHaveLength(runs ? 1 : 0);
    });

    it('names the same payer in code and in SQL for marked models', async () => {
      const who = await person('gspayer');
      await ownKey(who, { model: 'one' });
      const keyId = `key-${who.id}`;
      const noTools = { modelFacts: { one: { tools: false } } };
      for (const [aiModel, model, settings] of [
        [null, 'one', {}],
        [null, 'one', { refusedModels: { one: mark } }],
        ['two', 'one', { refusedModels: { two: mark } }],
        ['two', 'one', { refusedModels: { two: mark, one: mark } }],
        ['two', 'one', { refusedModels: { two: mark }, ...noTools }],
        ['two', 'one', { refusedModels: { two: mark }, caps: { tools: false } }],
        ['two', null, { refusedModels: { two: mark } }],
        ['models/two', 'one', { kind: 'gemini', refusedModels: { two: mark, one: mark } }],
        [null, null, { refusedModels: { one: mark } }],
        [null, 'one', { refusedModels: { one: mark }, standIn: 'three' }],
        [null, 'one', { refusedModels: { one: mark, three: mark }, standIn: 'three' }],
        ['two', 'one', { refusedModels: { two: mark, one: mark }, standIn: 'three' }],
        [null, null, { refusedModels: { one: mark }, standIn: 'three' }],
        [null, 'one', { refusedModels: { one: mark }, standIn: 'three', modelFacts: { three: { tools: false } } }],
        // Where a provider has no long names, "models/two" is a model of its own
        ['models/two', 'one', { kind: 'lmstudio', refusedModels: { two: mark, one: mark } }],
        ['models/two', 'models/one', { kind: 'lmstudio', refusedModels: { 'models/two': mark, one: mark } }],
      ] as const) {
        await prisma.botsAiProvider.update({ where: { providerId: keyId }, data: { model, settings } });
        const bot = await prisma.bot.update({ where: { id: who.brickId }, data: { aiModel } });
        const [inSql] = await prisma.$queryRaw<{ paid: boolean }[]>(Prisma.sql`SELECT COALESCE(${PAID_BY_UNIVERSE_SQL}, false) AS "paid" FROM "bots" b WHERE b."id" = ${who.brickId}`);
        expect([aiModel, model, settings, inSql.paid]).toEqual([aiModel, model, settings, await paidByUniverse(prisma, bot)]);
      }
    });

    it('reaches every marked key of waiting items in turn, past one page of them', async () => {
      const mine: string[] = [];
      for (let n = 0; n < 55; n += 1) {
        const who = await person(`gsmany-${n}`);
        await ownNumber(who, null);
        await ownKey(who, { model: 'one', settings: { refusedModels: { one: mark } } });
        await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        mine.push(`key-${who.id}`);
      }
      jest.mocked(askRefusedModelsIfDue).mockClear();
      for (let poll = 0; poll < 8; poll += 1) await claimWork(at(HOUR + (2 + poll * 6) * MIN));
      const asked = new Set(jest.mocked(askRefusedModelsIfDue).mock.calls.map(([key]) => key.providerId));
      expect(mine.filter((id) => !asked.has(id))).toEqual([]);
      // Their waiting items would crowd the pages the tests after this one claim from
      await prisma.brickItem.deleteMany({ where: { bot: { aiProviderRef: { in: mine } } } });
      await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: mine } } });
    }, 120_000);

    it('asks the marked models of a waiting item\u2019s key again, as a Brick asking for the key does', async () => {
      const who = await person('gsask');
      await ownNumber(who, null);
      await ownKey(who, { model: 'one', settings: { refusedModels: { one: mark } } });
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await claimWork(at(HOUR + 2 * MIN));
      jest.mocked(askRefusedModelsIfDue).mockClear();
      await claimWork(at(HOUR + 10 * MIN));
      expect(jest.mocked(askRefusedModelsIfDue).mock.calls.map(([key]) => key.providerId)).toContain(`key-${who.id}`);
      // The model answered again: its own key pays, and the item runs without any usage of Universe AI
      await prisma.botsAiProvider.update({ where: { providerId: `key-${who.id}` }, data: { settings: {} } });
      expect(mineIn(await claimWork(at(HOUR + 12 * MIN)), watch.id)).toHaveLength(1);
    });

    it('looks again at the Down key of a waiting item, so it runs once the key works', async () => {
      const gsdown = await person('gsdown');
      await ownNumber(gsdown, null);
      await ownKey(gsdown, { downSince: NOW });
      const watch = await set(gsdown, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await claimWork(at(HOUR + 2 * MIN));
      jest.mocked(recheckIfDue).mockClear();
      await claimWork(at(HOUR + 10 * MIN));
      expect(jest.mocked(recheckIfDue).mock.calls.map(([key]) => key.providerId)).toContain(`key-${gsdown.id}`);
      // The check found it working
      await prisma.botsAiProvider.update({ where: { providerId: `key-${gsdown.id}` }, data: { downSince: null } });
      expect(mineIn(await claimWork(at(HOUR + 12 * MIN)), watch.id)).toHaveLength(1);
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldSince: null, heldNoUsage: false });
    });

    it('does not carry a wait over to another of the owner’s accounts until they say go on', async () => {
      const gsswap = await person('gsswap');
      await ownNumber(gsswap, null);
      await ownKey(gsswap, { downSince: NOW });
      const watch = await set(gsswap, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await claimWork(at(HOUR + 2 * MIN));
      await ownKey(gsswap, {}, `key2-${gsswap.id}`);
      expect(mineIn(await claimWork(at(7 * DAY)), watch.id)).toEqual([]);
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldSince: at(HOUR + 2 * MIN), heldGoOnRef: `key-${gsswap.id}` });
      expect(await changeItem(gsswap.brickId, watch.id, { action: 'run', userId: gsswap.uuid, key: randomUUID() })).toMatchObject({ ok: true });
      expect(mineIn(await claimWork(new Date(Date.now() + MIN)), watch.id)).toHaveLength(1);
    });

    it('says which account a waiting item waits for their word on, and takes “Go on” for that account only', async () => {
      const gsword = await person('gsword');
      const watch = await set(gsword, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsword, 9, 'task');
      await claimWork(at(HOUR + 2 * MIN));
      const shown = async () => {
        const listed = await listItems(gsword.brickId, gsword.uuid);
        return listed.ok ? listed.items.find((one) => one.id === watch.id)?.goOn : undefined;
      };
      // On Universe AI it goes on by itself when there is room: nothing is asked of them
      expect(await shown()).toBeUndefined();
      await ownKey(gsword, { settings: { kind: 'openai' } });
      expect(await shown()).toEqual({ account: 'OpenAI', key: `key-${gsword.id}` });
      // Only a task that runs one time is marked so: anything else keeps running on the account after their word, a goal included
      const own = { account: 'OpenAI', key: 'k' };
      const once = { type: 'once', at: at(HOUR).toISOString() };
      expect(wordFor(own, { kind: 'schedule', cadence: once })).toEqual({ ...own, once: true });
      expect(wordFor(own, { kind: 'goal', cadence: once })).toEqual(own);
      expect(wordFor(own, { kind: 'watch', cadence: { type: 'every', minutes: 60 } })).toEqual(own);
      await ownKey(gsword, {}, `key2-${gsword.id}`);
      // The card still names the first account: nothing is taken for the second
      const goOn = (onKey: string) => changeItem(gsword.brickId, watch.id, { action: 'run', userId: gsword.uuid, key: randomUUID(), onKey });
      expect(await goOn(`key-${gsword.id}`)).toMatchObject({ ok: false, code: 'account_changed' });
      expect(await shown()).toEqual({ account: 'Mine', key: `key2-${gsword.id}` });
      expect(await goOn(`key2-${gsword.id}`)).toMatchObject({ ok: true });
      // Said: it is about to run, so it no longer waits for them
      expect(await shown()).toBeUndefined();
    });

    it('brings a wait from before these columns across: said once, and ending by itself only where the account is known to be the same', async () => {
      const gsoldwait = await person('gsoldwait');
      const gsmovedwait = await person('gsmovedwait');
      const waits: { item: string; since: Date }[] = [];
      for (const who of [gsoldwait, gsmovedwait]) {
        await ownKey(who, {});
        const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        waits.push({ item: watch.id, since: at(HOUR) });
        await prisma.brickItem.update({ where: { id: watch.id }, data: { heldSince: at(HOUR), heldToldAt: at(HOUR), nextDueAt: at(5 * HOUR) } });
      }
      // The first Brick was last changed before its wait began; the second one since, so its account may be another one
      await prisma.bot.update({ where: { id: gsoldwait.brickId }, data: { updatedAt: at(0) } });
      await prisma.bot.update({ where: { id: gsmovedwait.brickId }, data: { updatedAt: at(2 * HOUR) } });
      const updates = readFileSync('prisma/migrations/20270105100600_brick_item_held_again/migration.sql', 'utf8')
        .replace(/^--.*$/gm, '')
        .split(';')
        .map((one) => one.trim())
        .filter((one) => one.startsWith('UPDATE'));
      expect(updates).toHaveLength(2);
      const undo = new Error('undo');
      let rows: { heldTimes: number; heldToldUntil: Date | null; heldGoOnRef: string | null }[] = [];
      // Rolled back, so the rows other tests made stay as they were
      await expect(
        prisma.$transaction(async (tx) => {
          for (const one of updates) await tx.$executeRawUnsafe(one);
          rows = await Promise.all(waits.map(({ item }) => tx.brickItem.findUniqueOrThrow({ where: { id: item } })));
          throw undo;
        }),
      ).rejects.toBe(undo);
      expect(rows[0]).toMatchObject({ heldTimes: 1, heldToldUntil: at(5 * HOUR), heldGoOnRef: `key-${gsoldwait.id}` });
      expect(rows[1]).toMatchObject({ heldTimes: 1, heldToldUntil: at(5 * HOUR), heldGoOnRef: null });
    });

    it('answers the same “Go on” again without a second run, also after what it let go on has run', async () => {
      const gsagaintap = await person('gsagaintap');
      await ownNumber(gsagaintap, null);
      await ownKey(gsagaintap, { downSince: NOW });
      const watch = await set(gsagaintap, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await claimWork(at(HOUR + 2 * MIN));
      await ownKey(gsagaintap, {}, `key2-${gsagaintap.id}`);
      const tap = { action: 'run' as const, userId: gsagaintap.uuid, key: randomUUID(), onKey: `key2-${gsagaintap.id}` };
      expect(await changeItem(gsagaintap.brickId, watch.id, tap)).toMatchObject({ ok: true });
      expect(mineIn(await claimWork(new Date(Date.now() + MIN)), watch.id)).toHaveLength(1);
      const runs = () => prisma.brickItemRun.count({ where: { itemId: watch.id } });
      const before = await runs();
      expect(await changeItem(gsagaintap.brickId, watch.id, tap)).toMatchObject({ ok: true });
      expect(await runs()).toBe(before);
    });

    it('keeps a confirm for one telling from marking the next one', async () => {
      const gsdupsay = await person('gsdupsay');
      const watch = await set(gsdupsay, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsdupsay, 9, 'task');
      const mine = (work: Awaited<ReturnType<typeof claimWork>>) => work.held.filter((one) => one.itemId === watch.id);
      const [first] = mine(await claimWork(at(HOUR + 2 * MIN), 1000));
      expect(await markHeldTold(watch.id, first.waitId, '$first', first.delivery)).toEqual({ ok: true, told: true });
      await usage(gsdupsay, 9, 'task');
      await prisma.botsAiUsage.updateMany({ where: { talkedPersonId: gsdupsay.id }, data: { timestamp: at(5 * HOUR + MIN) } });
      await prisma.replyWindow.update({ where: { key: `ua:person:${gsdupsay.id}` }, data: { startedAt: at(5 * HOUR) } });
      const [second] = mine(await claimWork(at(5 * HOUR + 2 * MIN), 1000));
      expect(second.delivery).not.toBe(first.delivery);
      expect(await markHeldTold(watch.id, first.waitId, '$first', first.delivery)).toEqual({ ok: true, told: false });
      expect(await markHeldTold(watch.id, second.waitId, '$second', second.delivery)).toEqual({ ok: true, told: true });
    });

    it('changes a daily hold to no usage and back without starting a run or keeping a stale time', async () => {
      const owner = await person('gsdayturn');
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, owner.id);
      try {
        const watch = await set(owner, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        const other = await set(owner, { kind: 'watch', words: 'Other', condition: 'It drops', cadence: { type: 'every', minutes: 600 } });
        await prisma.brickItemRun.create({ data: { itemId: other.id, dueAt: at(MIN), claimedAt: at(HOUR), leaseUntil: at(2 * HOUR), revision: 1, state: 'done' } });
        const poll = async (minutes: number) => {
          const work = await claimWork(at(HOUR + minutes * MIN), 1000);
          expect(mineIn(work, watch.id)).toEqual([]);
          return work.held.find(one => one.itemId === watch.id)!;
        };
        const daily = await poll(2);
        expect(daily.resumesAt).toBe(at(25 * HOUR).toISOString());
        await markHeldTold(watch.id, daily.waitId);
        await ownNumber(owner, null);
        const none = await poll(5);
        expect(none).toMatchObject({ noUsage: true, waitId: at(HOUR + 5 * MIN).toISOString() });
        await markHeldTold(watch.id, none.waitId);
        await recordGrant({ personId: owner.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: owner.id, grantKey: randomUUID(), noLimit: true });
        const again = await poll(10);
        expect(again).toMatchObject({ resumesAt: daily.resumesAt, waitId: at(HOUR + 10 * MIN).toISOString(), facts: { reason: 'day_full' } });
        expect(again.noUsage).toBeUndefined();
        expect(await runsOf(watch.id)).toHaveLength(0);
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, owner.id);
      }
    });

    it('a wait that turns from used up to none is a new one, said again without a time', async () => {
      const gsturn = await person('gsturn');
      const watch = await set(gsturn, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsturn, 9, 'task');
      const mine = (work: { held: { itemId: string; waitId: string; noUsage?: true }[] }) => work.held.filter((one) => one.itemId === watch.id);
      const [first] = mine(await claimWork(at(HOUR + 2 * MIN)));
      expect(first.noUsage).toBeUndefined();
      expect(await markHeldTold(watch.id, first.waitId)).toEqual({ ok: true, told: true });
      await ownNumber(gsturn, null);
      const [second] = mine(await claimWork(at(HOUR + 10 * MIN)));
      expect(second.noUsage).toBe(true);
      expect(second.waitId).not.toBe(first.waitId);
    });

    it('notices an old server cannot word never fill the page ahead of the others', async () => {
      const gspage = await person('gspage');
      const gsnone2 = await person('gsnone2');
      await ownNumber(gsnone2, null);
      for (const words of ['A', 'B', 'C']) await set(gsnone2, { kind: 'watch', words, condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const mine = await set(gspage, { kind: 'watch', words: 'Mine', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gspage, 9, 'task');
      await claimWork(at(HOUR + 2 * MIN), 100, undefined, undefined, OLD_SERVER);
      // Held long before anything else in this file, so they come first by age
      await prisma.brickItem.updateMany({ where: { ownerId: gsnone2.id }, data: { heldSince: at(-30 * DAY) } });
      await prisma.brickItem.update({ where: { id: mine.id }, data: { heldSince: at(-29 * DAY), heldNoticeAt: null } });
      const work = await claimWork(at(HOUR + 40 * MIN), 3, undefined, undefined, OLD_SERVER);
      expect(work.held.map((one) => one.itemId)).toContain(mine.id);
    });

    it('a run handed out again after its own key went Down is checked like a new one', async () => {
      const gstwice = await person('gstwice');
      await ownKey(gstwice, {});
      const watch = await set(gstwice, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), watch.id)).toHaveLength(1);
      await ownNumber(gstwice, null);
      await prisma.botsAiProvider.update({ where: { providerId: `key-${gstwice.id}` }, data: { downSince: at(HOUR + 3 * MIN) } });
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'dropped', universeAi: false });
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldNoUsage: true });
    });

    it('looks again at the Down key of a check the runs a day hold back, on a poll and on Run now', async () => {
      const gsday = await person('gsday');
      await ownKey(gsday, { downSince: NOW });
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, gsday.id);
      try {
        const first = await set(gsday, { kind: 'watch', words: 'A', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        const second = await set(gsday, { kind: 'watch', words: 'B', condition: 'It drops', cadence: { type: 'every', minutes: 60 } }, at(3 * MIN));
        expect(mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), first.id)).toHaveLength(1);
        const looked = () => jest.mocked(recheckIfDue).mock.calls.map(([key]) => key.providerId);
        jest.mocked(recheckIfDue).mockClear();
        expect(mineIn(await claimWork(at(HOUR + 5 * MIN), 1000), second.id)).toEqual([]);
        expect(looked()).toContain(`key-${gsday.id}`);
        jest.mocked(recheckIfDue).mockClear();
        expect(await changeItem(gsday.brickId, second.id, { userId: gsday.uuid, action: 'run' }, at(HOUR + 6 * MIN))).toMatchObject({ ok: false, code: 'runs_a_day' });
        expect(looked()).toContain(`key-${gsday.id}`);
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, gsday.id);
      }
    });

    it('another try of a run on Universe AI is checked again, and not handed out to a person who has none now', async () => {
      const gsretry = await person('gsretry');
      const watch = await set(gsretry, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id)).toHaveLength(1);
      await ownNumber(gsretry, null);
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'dropped' });
    });

    it('another try of a run let in under the share goes out though its own calls have since filled it', async () => {
      const gsmid = await person('gsmid');
      const watch = await set(gsmid, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const first = mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id);
      expect(first).toHaveLength(1);
      await usage(gsmid, 9, 'task', (await runsOf(watch.id))[0].id);
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toHaveLength(1);
    });

    it('another try waits when the usage was spent since the run was let in', async () => {
      const gsspent = await person('gsspent');
      const watch = await set(gsspent, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id)).toHaveLength(1);
      await usage(gsspent, 30, 'dm');
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'dropped' });
    });

    it('a run handed out on its owner\u2019s own key is checked against their usage if Universe AI ends up paying', async () => {
      const gslate = await person('gslate');
      await ownKey(gslate, {});
      const watch = await set(gslate, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gslate, 30, 'dm');
      const [run] = mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id) as { itemId: string; runId: string; attempt: number }[];
      // Its own key pays: nothing of Universe AI's is checked
      expect(await checkRun(run.runId, run.attempt, at(HOUR + 3 * MIN))).toEqual({ ok: true });
      expect(await checkRun(run.runId, run.attempt, at(HOUR + 3 * MIN), 'universe')).toEqual({ ok: false, reason: 'no_room' });
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'dropped', universeAi: false });
      expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).nextDueAt).toEqual(at(HOUR + 8 * MIN));
    });

    it('takes such a run on as Universe AI\u2019s when there is room, and counts it from then', async () => {
      const gsroom = await person('gsroom');
      await ownKey(gsroom, {});
      const watch = await set(gsroom, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const [run] = mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id) as { itemId: string; runId: string; attempt: number }[];
      expect(await checkRun(run.runId, run.attempt, at(HOUR + 3 * MIN), 'universe')).toEqual({ ok: true });
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'claimed', universeAi: true });
    });

    it('a run that used Universe AI stays counted when its own key works again before the next try', async () => {
      const gsprior = await person('gsprior');
      await ownKey(gsprior, { downSince: NOW });
      const watch = await set(gsprior, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id)).toHaveLength(1);
      await prisma.botsAiProvider.update({ where: { providerId: `key-${gsprior.id}` }, data: { downSince: null } });
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toHaveLength(1);
      expect((await runsOf(watch.id))[0]).toMatchObject({ attempts: 2, universeAi: true });
    });

    it('checks each try for itself: one let in on Universe AI earlier does not cover a later try whose own key stops serving', async () => {
      const gseach = await person('gseach');
      await ownKey(gseach, { downSince: NOW });
      const watch = await set(gseach, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id)).toHaveLength(1);
      await prisma.botsAiProvider.update({ where: { providerId: `key-${gseach.id}` }, data: { downSince: null } });
      const [second] = mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id) as { itemId: string; runId: string; attempt: number }[];
      await usage(gseach, 30, 'dm');
      expect(await checkRun(second.runId, second.attempt, at(HOUR + 31 * MIN), 'universe')).toEqual({ ok: false, reason: 'no_room' });
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'dropped', universeAi: true });
    });

    it('a try admitted late finishes past the limit, and a run counted already is not counted again', async () => {
      const gsfinish = await person('gsfinish');
      await ownKey(gsfinish, { downSince: NOW });
      const watch = await set(gsfinish, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id)).toHaveLength(1);
      await prisma.botsAiProvider.update({ where: { providerId: `key-${gsfinish.id}` }, data: { downSince: null } });
      const [second] = mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id) as { itemId: string; runId: string; attempt: number }[];
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, gsfinish.id);
      try {
        expect(await checkRun(second.runId, second.attempt, at(HOUR + 31 * MIN), 'universe')).toEqual({ ok: true });
        await usage(gsfinish, 30, 'dm');
        expect(await checkRun(second.runId, second.attempt, at(HOUR + 32 * MIN), 'universe')).toEqual({ ok: true });
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, gsfinish.id);
      }
    });

    it('takes a try refused for usage back as the same run, so a message it may have sent is not sent twice', async () => {
      const gssame = await person('gssame');
      const watch = await set(gssame, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const [first] = mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id) as { itemId: string; runId: string }[];
      await usage(gssame, 30, 'dm');
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
      await recordGrant({ personId: gssame.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: gssame.id, grantKey: `gssame-${randomUUID()}`, noLimit: true });
      // Hours later: it says it is late, by the time it was first due
      await wakeWaitingItems(gssame.id, at(3 * HOUR));
      expect(mineIn(await claimWork(at(3 * HOUR + MIN), 1000), watch.id)).toMatchObject([{ runId: first.runId, attempt: 2, fresh: true }]);
    });

    /** A watch whose run of today was refused for usage, with usage given back afterwards. */
    const refused = async (name: string) => {
      const owner = await person(name);
      const watch = await set(owner, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const [first] = mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id) as { itemId: string; runId: string; attempt: number }[];
      await usage(owner, 30, 'dm');
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
      const giveBack = async () => {
        await recordGrant({ personId: owner.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: owner.id, grantKey: `${name}-${randomUUID()}`, noLimit: true });
        await wakeWaitingItems(owner.id, at(3 * HOUR));
      };
      return { owner, watch, first, giveBack };
    };

    it('takes such a run back at the runs a day, since it is in that count already', async () => {
      const { owner, watch, first, giveBack } = await refused('gsfull');
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, owner.id);
      try {
        await giveBack();
        expect(mineIn(await claimWork(at(3 * HOUR + MIN), 1000), watch.id)).toMatchObject([{ runId: first.runId, attempt: 2 }]);
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, owner.id);
      }
    });

    it('gives no place in a batch to a check whose refused run is not its latest one, at the runs a day', async () => {
      const { owner, watch, first, giveBack } = await refused('gsstale');
      // A later run of the same check ran and finished: the refused one is not the run the claim would take back
      await prisma.brickItemRun.create({ data: { itemId: watch.id, dueAt: at(2 * HOUR), claimedAt: at(2 * HOUR), leaseUntil: at(2 * HOUR + 10 * MIN), revision: 1, state: 'done', attempts: 1 } });
      await giveBack();
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, owner.id);
      try {
        // Everything else that is waiting is taken first, so a batch of one below looks at what is due and nothing before it
        await claimWork(at(3 * HOUR + MIN), 1000);
        const other = await person('gsnext');
        const next = await set(other, { kind: 'watch', words: 'Other', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        await prisma.brickItem.update({ where: { id: watch.id }, data: { nextDueAt: at(-10 * DAY) } });
        await prisma.brickItem.update({ where: { id: next.id }, data: { nextDueAt: at(-9 * DAY) } });
        const work = await claimWork(at(3 * HOUR + MIN + 1000), 1);
        expect(mineIn(work, watch.id)).toEqual([]);
        expect(mineIn(work, next.id)).toHaveLength(1);
        expect((await runsOf(watch.id)).find((one) => one.id === first.runId)).toMatchObject({ state: 'dropped' });
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, owner.id);
      }
    });

    it('takes back a run without counting its own calls against it, also when it waits and room returns', async () => {
      const gsown = await person('gsown');
      const watch = await set(gsown, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const [first] = mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id) as { itemId: string; runId: string }[];
      // Its own nine and nine others: with its own counted, the raised share (18) would still be full
      await usage(gsown, 9, 'task', first.runId);
      await usage(gsown, 9, 'task');
      expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'dropped' });
      // Held by the claim, so it waits for its window
      expect(mineIn(await claimWork(at(HOUR + 31 * MIN), 1000), watch.id)).toEqual([]);
      await recordGrant({ personId: gsown.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: gsown.id, grantKey: `gsown-${randomUUID()}`, multiplier: 2 });
      expect(mineIn(await claimWork(at(HOUR + 40 * MIN), 1000), watch.id)).toMatchObject([{ runId: first.runId, attempt: 2 }]);
    });

    it('only reports a run whose message went out before a late check of its usage, never drops it', async () => {
      const gssent = await person('gssent');
      await ownKey(gssent, {});
      const watch = await set(gssent, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gssent, 30, 'dm');
      const [only] = mineIn(await claimWork(at(HOUR + 2 * MIN), 1000), watch.id) as { itemId: string; runId: string; attempt: number }[];
      // The delivery commits between the first look at the run and the locks the admission takes
      const read = prisma.brickItemRun.findUnique.bind(prisma.brickItemRun);
      const spy = jest.spyOn(prisma.brickItemRun, 'findUnique').mockImplementationOnce(((args: Parameters<typeof read>[0]) =>
        read(args).then(async (row) => {
          await markDelivered(only.runId, 'event-meanwhile', at(HOUR + 3 * MIN), { outcome: 'spoke', result: 'It dropped' });
          return row;
        })) as never);
      try {
        expect(await checkRun(only.runId, only.attempt, at(HOUR + 3 * MIN), 'universe')).toEqual({ ok: true });
      } finally {
        spy.mockRestore();
      }
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'claimed', deliveredEventId: 'event-meanwhile' });
    });

    it('does not take back a run claimed before a Forget: a new one is made', async () => {
      const { watch, first, giveBack } = await refused('gsforgot');
      await prisma.brickItem.update({ where: { id: watch.id }, data: { recordsClearedAt: at(2 * HOUR) } });
      await giveBack();
      const [again] = mineIn(await claimWork(at(3 * HOUR + MIN), 1000), watch.id) as unknown as { runId: string; attempt: number }[];
      expect(again.runId).not.toBe(first.runId);
      expect(again.attempt).toBe(1);
    });

    it('opens a run again when its message is heard to have gone out after it was refused, so it can be reported', async () => {
      const { watch, first } = await refused('gsheard');
      expect(await markDelivered(first.runId, 'event-late', at(HOUR + 31 * MIN), { outcome: 'spoke', result: 'It dropped' })).toMatchObject({ ok: true, first: true });
      expect((await runsOf(watch.id))[0]).toMatchObject({ state: 'claimed', error: null });
      expect(await finishRun(first.runId, runReportSchema.parse({ state: 'done', attempt: first.attempt, outcome: 'spoke', result: 'It dropped' }), at(HOUR + 32 * MIN))).toMatchObject({ ok: true, applied: true, item: { state: 'done', result: 'It dropped' } });
    });

    it('stops saying there is no usage when more was given past the runs a day, with the check already due', async () => {
      const gswoke = await person('gswoke');
      await ownNumber(gswoke, null);
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, gswoke.id);
      try {
        const watch = await set(gswoke, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        await claimWork(at(HOUR + 2 * MIN), 1000);
        const other = await set(gswoke, { kind: 'watch', words: 'Other', condition: 'It drops', cadence: { type: 'every', minutes: 600 } });
        await prisma.brickItemRun.create({ data: { itemId: other.id, dueAt: at(MIN), claimedAt: at(HOUR), leaseUntil: at(2 * HOUR), revision: 1, state: 'done', attempts: 1 } });
        await recordGrant({ personId: gswoke.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: gswoke.id, grantKey: `gswoke-${randomUUID()}`, noLimit: true });
        await wakeWaitingItems(gswoke.id, at(HOUR + 20 * MIN));
        expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
        expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldNoUsage: false });
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, gswoke.id);
      }
    });

    it('stops saying there is no usage once there is some, even while the runs a day still hold the check back', async () => {
      const gsgiven = await person('gsgiven');
      await ownNumber(gsgiven, null);
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, gsgiven.id);
      try {
        const watch = await set(gsgiven, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        await claimWork(at(HOUR + 2 * MIN), 1000);
        expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldNoUsage: true });
        const other = await set(gsgiven, { kind: 'watch', words: 'Other', condition: 'It drops', cadence: { type: 'every', minutes: 600 } });
        await prisma.brickItemRun.create({ data: { itemId: other.id, dueAt: at(MIN), claimedAt: at(HOUR), leaseUntil: at(2 * HOUR), revision: 1, state: 'done', attempts: 1 } });
        await recordGrant({ personId: gsgiven.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: gsgiven.id, grantKey: `gsgiven-${randomUUID()}`, noLimit: true });
        expect(mineIn(await claimWork(at(HOUR + 30 * MIN), 1000), watch.id)).toEqual([]);
        const kept = await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } });
        expect(kept.heldNoUsage).toBe(false);
        // A new wait, now for the runs a day: what was said of having none is no longer on record, and this one is told
        expect(kept).toMatchObject({ heldSince: at(HOUR + 30 * MIN), heldToldAt: null, heldNoticeAt: at(HOUR + 30 * MIN), heldTimes: 0 });
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, gsgiven.id);
      }
    });

    it('tells a check with hours that the runs a day are used up only inside them, and names a time inside them', async () => {
      const gshours = await person('gshours');
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, gshours.id);
      try {
        // 9 AM to 5 PM in Kuwait: NOW is 9 AM there
        const watch = await set(gshours, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60, from: '09:00', to: '17:00' } });
        await prisma.brickItemRun.create({ data: { itemId: watch.id, dueAt: at(MIN), claimedAt: at(10 * HOUR), leaseUntil: at(11 * HOUR), revision: 1, state: 'done', attempts: 1 } });
        const mine = (work: { held: { itemId: string; resumesAt: string }[] }) => work.held.filter((one) => one.itemId === watch.id);
        // 9 PM: nothing is said, and it is looked at again when its hours start
        expect(mine(await claimWork(at(12 * HOUR), 1000))).toEqual([]);
        expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ nextDueAt: at(24 * HOUR), heldSince: null });
        // A run is free again at 7 PM, after its hours: the time said is the next morning
        expect(mine(await claimWork(at(24 * HOUR + MIN), 1000))).toEqual([expect.objectContaining({ resumesAt: at(48 * HOUR).toISOString() })]);
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, gshours.id);
      }
    });

    it('says that a check waits when the runs a day are used up, once, with the figures of the card', async () => {
      const gsday2 = await person('gsday2');
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, gsday2.id);
      try {
        const watch = await set(gsday2, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
        const other = await set(gsday2, { kind: 'watch', words: 'Other', condition: 'It drops', cadence: { type: 'every', minutes: 600 } });
        await prisma.brickItemRun.create({ data: { itemId: other.id, dueAt: at(MIN), claimedAt: at(HOUR), leaseUntil: at(2 * HOUR), revision: 1, state: 'done', attempts: 1, universeAi: true } });
        const first = await claimWork(at(HOUR + 2 * MIN), 1000);
        expect(mineIn(first, watch.id)).toEqual([]);
        const told = first.held.filter((one) => one.itemId === watch.id);
        expect(told).toMatchObject([{ resumesAt: at(25 * HOUR).toISOString(), facts: { reason: 'day_full', used: 1, share: 1, eligibleAt: at(25 * HOUR).toISOString() } }]);
        expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ nextDueAt: at(25 * HOUR), heldToldUntil: at(25 * HOUR) });
        expect(await markHeldTold(watch.id, told[0].waitId)).toEqual({ ok: true, told: true });
        const later = await claimWork(at(2 * HOUR), 1000);
        expect(later.held.filter((one) => one.itemId === watch.id)).toEqual([]);
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, gsday2.id);
      }
    });

    it('says nothing more when the named time passes and it still waits, and only asks for the card to change', async () => {
      const gsonemore = await person('gsonemore');
      const watch = await set(gsonemore, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      // The window starts at NOW and is 5 hours long; each window below is used up again before it is looked at
      const full = async (from: number) => {
        await usage(gsonemore, 9, 'task');
        await prisma.botsAiUsage.updateMany({ where: { talkedPersonId: gsonemore.id }, data: { timestamp: at(from + MIN) } });
        await prisma.replyWindow.update({ where: { key: `ua:person:${gsonemore.id}` }, data: { startedAt: at(from) } });
      };
      const notices = async (when: number) => (await claimWork(at(when), 1000)).held.filter((one) => one.itemId === watch.id);
      await full(0);
      const [first] = await notices(HOUR + 2 * MIN);
      expect(first.again).toBeUndefined();
      expect(await markHeldTold(watch.id, first.waitId, '$first')).toEqual({ ok: true, told: true });
      await full(5 * HOUR);
      const [second] = await notices(5 * HOUR + 2 * MIN);
      expect(second).toMatchObject({ again: 'card', eventId: '$first', waitId: first.waitId, resumesAt: at(10 * HOUR).toISOString() });
      expect(await markHeldTold(watch.id, second.waitId)).toEqual({ ok: true, told: true });
      expect(await notices(6 * HOUR)).toEqual([]);
      await full(10 * HOUR);
      const [third] = await notices(10 * HOUR + 2 * MIN);
      expect(third).toMatchObject({ again: 'card', eventId: '$first' });
      expect(await markHeldTold(watch.id, third.waitId)).toEqual({ ok: true, told: true });
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldTimes: 3, heldEventId: '$first' });
    });

    it.each([['another person’s', true], ['a server provider', false]] as const)('checks usage for a Brick on %s key, which the server pays for', async (_name, personal) => {
      const who = await person(`gspays-${personal}`);
      const owner = personal ? await person('gspays-owner') : null;
      const providerId = `${personal ? 'key-other' : 'server'}-${who.id}`;
      await prisma.botsAiProvider.create({ data: { providerId, name: 'Theirs', type: 'openai', enabled: true, ...(owner ? { ownerId: owner.id } : {}) } });
      await prisma.bot.update({ where: { id: who.brickId }, data: { aiProviderRef: providerId } });
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(who, 9, 'task');
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN), 100), watch.id)).toEqual([]);
      if (!owner) await prisma.botsAiProvider.delete({ where: { providerId } });
    });

    it('checks usage for a Brick whose own key is gone, which Universe AI will serve', async () => {
      const gsgone = await person('gsgone');
      await prisma.bot.update({ where: { id: gsgone.brickId }, data: { aiProviderRef: `key-gone-${gsgone.id}` } });
      const watch = await set(gsgone, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsgone, 9, 'task');
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), watch.id)).toEqual([]);
    });

    it('a picked reminder being sent holds no place in the usage, since it asks no AI', async () => {
      const gsrem = await person('gsrem');
      const watch = await set(gsrem, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsrem, 8, 'task');
      const sent = await prisma.brickItemRun.create({ data: { itemId: watch.id, dueAt: at(MIN), claimedAt: at(MIN), leaseUntil: at(2 * HOUR), revision: 1, itemReminder: true } });
      expect(await goalsRoom(gsrem.id, at(HOUR))).toEqual({ ok: true });
      await prisma.brickItemRun.delete({ where: { id: sent.id } });
    });

    it('the room check and the window start use only the client they are given, never another connection', async () => {
      const gstx = await person('gstx');
      const settings = { signedIn: 30, windowHours: 5, goalsShare: 30 };
      // A stand-in for the claim's transaction that records every read and write made through it
      const seen: string[] = [];
      const db = {
        $queryRaw: async (query: { strings?: readonly string[] }) => {
          const text = (query.strings ?? []).join('');
          seen.push(text.includes('reply_windows') ? 'window start' : 'usage');
          return text.includes('reply_windows') ? [{ started_at: at(HOUR) }] : [{ counted: BigInt(3), counted_tasks: BigInt(3), in_flight: BigInt(0) }];
        },
        replyWindow: { findUnique: async () => (seen.push('window') as unknown, { startedAt: at(0) }) },
        meterGrant: { findMany: async () => (seen.push('extra usage') as unknown, []) },
        limitExtra: { aggregate: async () => (seen.push('extra replies') as unknown, { _sum: { amount: BigInt(0) } }) },
        grantRule: { findMany: async () => (seen.push('own number') as unknown, []) },
      };
      // The global client must not be touched by either
      const spies = [jest.spyOn(prisma, '$queryRaw'), jest.spyOn(prisma.replyWindow, 'findUnique'), jest.spyOn(prisma.meterGrant, 'findMany'), jest.spyOn(prisma.limitExtra, 'aggregate'), jest.spyOn(prisma.botsAiUsage, 'count'), jest.spyOn(prisma.grantRule, 'findMany')];
      try {
        expect(await goalsRoom(gstx.id, at(HOUR), db as never, settings)).toEqual({ ok: true });
        expect(await windowStart(`ua:person:${gstx.id}`, 5, at(HOUR), db as never)).toEqual(at(HOUR));
        expect(seen.sort()).toEqual(['extra replies', 'extra usage', 'own number', 'usage', 'window', 'window start']);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    it('a call of one run never takes the place another still-open run holds', async () => {
      const gsover = await person('gsover');
      const a = await set(gsover, { kind: 'watch', words: 'A', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const b = await set(gsover, { kind: 'watch', words: 'B', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const c = await set(gsover, { kind: 'watch', words: 'C', condition: 'It drops', cadence: { type: 'every', minutes: 60 } }, at(3 * MIN));
      // 7 of the 9 calls goals and tasks may use are used: room for two runs
      await usage(gsover, 7, 'task');
      const first = await claimWork(at(HOUR + 2 * MIN));
      expect(mineIn(first, a.id, b.id)).toHaveLength(2);
      // B writes its call and finishes; A has written nothing yet and still holds its place
      const runB = first.runs.find((one) => one.itemId === b.id)!;
      await prisma.botsAiUsage.create({ data: { botId: gsover.brickId, providerId: 'universe-ai', talkedPersonId: gsover.id, channel: 'task', brickRunId: runB.runId, timestamp: at(HOUR + 3 * MIN) } });
      await finishRun(runB.runId, { attempt: runB.attempt, state: 'done', outcome: 'quiet' }, at(HOUR + 4 * MIN));
      // 8 counted plus A's place is the whole share: C waits
      const next = await claimWork(at(HOUR + 5 * MIN));
      expect(mineIn(next, c.id)).toEqual([]);
      expect(next.held.map((one) => one.itemId)).toContain(c.id);
    });

    it('lets extra usage raise the room goals and tasks have, as it does for chat: a multiple raises it, no limit lifts it, and it is back to the usual when it ends', async () => {
      const gsext = await person('gsext');
      const watch = await set(gsext, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      // 9 replies by goals and tasks is their whole share (30% of 30), 30 is the whole window
      await usage(gsext, 9, 'task');
      const grant = { personId: gsext.id, settlement: 'gift' as const, startsAt: at(0), endsAt: at(4 * HOUR), givenById: gsext.id };
      await recordGrant({ ...grant, grantKey: `gsext-double-${randomUUID()}`, multiplier: 2 });
      // Twice the window: twice the share (18), so 9 used is room still
      expect(mineIn(await claimWork(at(HOUR + 2 * MIN)), watch.id)).toHaveLength(1);
      // The whole raised window (60) used up holds the next one
      await usage(gsext, 60, 'dm');
      const full = await set(gsext, { kind: 'watch', words: 'Rate', condition: 'It moves', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(2 * HOUR + 2 * MIN)), full.id)).toEqual([]);
      // No limit lifts it whatever is used
      await recordGrant({ ...grant, grantKey: `gsext-none-${randomUUID()}`, noLimit: true });
      const free = await set(gsext, { kind: 'watch', words: 'Gold', condition: 'It rises', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(3 * HOUR + 2 * MIN)), free.id)).toHaveLength(1);
      // When extra usage has ended the usual room applies again, with the work waiting
      const later = await set(gsext, { kind: 'watch', words: 'Oil', condition: 'It falls', cadence: { type: 'every', minutes: 60 } });
      expect(mineIn(await claimWork(at(4 * HOUR + 2 * MIN)), later.id)).toEqual([]);
    });

    it('keeps the original account through a second hold while another account is down', async () => {
      const who = await person('reheld-account');
      await ownNumber(who, null);
      await ownKey(who, { downSince: NOW });
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      const first = at(HOUR + MIN);
      await claimWork(first);
      const other = `key2-${who.id}`;
      await ownKey(who, { downSince: NOW }, other);
      await wakeWaitingItems(who.id, at(HOUR + 2 * MIN));
      await claimWork(at(HOUR + 2 * MIN));
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ heldSince: first, heldGoOnRef: `key-${who.id}` });
      await prisma.botsAiProvider.update({ where: { providerId: other }, data: { downSince: null } });
      expect(mineIn(await claimWork(at(HOUR + 3 * MIN)), watch.id)).toEqual([]);
      expect(await changeItem(who.brickId, watch.id, { action: 'run', userId: who.uuid, key: randomUUID(), onKey: other }, at(HOUR + 4 * MIN))).toMatchObject({ ok: true });
      expect(mineIn(await claimWork(at(HOUR + 5 * MIN)), watch.id)).toHaveLength(1);
    });

    it('reports runs over a lowered limit and waits for the first check hours after enough runs expire', async () => {
      const who = await person('lowered-day');
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60, from: '08:00', to: '10:05' } });
      const other = await set(who, { kind: 'watch', words: 'Other', condition: 'It drops', cadence: { type: 'every', minutes: 600 } });
      await prisma.brickItemRun.createMany({ data: [-5, -2].map((h) => ({
        itemId: other.id, dueAt: at(h * HOUR), claimedAt: at(h * HOUR), leaseUntil: at((h + 1) * HOUR), revision: 1, state: 'done', attempts: 1, universeAi: true,
      })) });
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, who.id);
      try {
        const first = await claimWork(at(HOUR + MIN), 1000);
        // Both runs must expire. The last expires at 07:00 in Kuwait, before the 08:00 opening.
        const resumesAt = at(23 * HOUR);
        expect(first.held.find((one) => one.itemId === watch.id)).toMatchObject({
          resumesAt: resumesAt.toISOString(), facts: { reason: 'day_full', used: 2, share: 1, eligibleAt: resumesAt.toISOString() },
        });
        expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).toMatchObject({ nextDueAt: resumesAt, heldToldUntil: resumesAt });
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, who.id);
      }
    });

    it('also respects check hours when another claim takes the last run in the same poll', async () => {
      const who = await person('same-poll-day');
      const first = await set(who, { kind: 'watch', words: 'Other', condition: 'It drops', cadence: { type: 'every', minutes: 30 } });
      const watch = await set(who, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60, from: '08:00', to: '10:01' } });
      await saveServerLimits({ bricks: { runsPerDay: 1 } }, who.id);
      try {
        // The 10:00 occurrence is still within the two-minute grace period. The slot frees tomorrow at 10:02.
        const work = await claimWork(at(HOUR + 2 * MIN), 1000);
        expect(mineIn(work, first.id)).toHaveLength(1);
        const resumesAt = at(47 * HOUR).toISOString();
        expect(work.held.find((one) => one.itemId === watch.id)).toMatchObject({ resumesAt, facts: { reason: 'day_full', eligibleAt: resumesAt } });
      } finally {
        await saveServerLimits({ bricks: { runsPerDay: 24 } }, who.id);
      }
    });

    it('never holds a Brick that runs on its owner’s own key, and never counts a run against the Universe AI bar for it', async () => {
      const gsdev = await person('gsdev');
      await prisma.bot.update({ where: { id: gsdev.brickId }, data: { aiProviderRef: 'my-own-key' } });
      const watch = await set(gsdev, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
      await usage(gsdev, 30, 'dm');
      const work = await claimWork(at(HOUR + 2 * MIN));
      expect(mineIn(work, watch.id)).toHaveLength(1);
      expect(work.held.filter((one) => one.userId === gsdev.uuid)).toEqual([]);
    });
  });

  it('hands a bot server only the kinds it can run: a watch or goal it cannot run is never claimed, handed out again, tried or counted as failed', async () => {
    const kira = await person('kinds-kira');
    const reminder = await set(kira);
    const watch = await set(kira, { kind: 'watch', words: 'Flight', condition: 'It drops', cadence: { type: 'every', minutes: 60 } });
    const schedule = await set(kira, { kind: 'schedule', cadence: { type: 'every', minutes: 60 } });
    const mine = <T extends { itemId: string }>(runs: T[]) => runs.filter((one) => [reminder.id, watch.id, schedule.id].includes(one.itemId));
    // Asked for reminders only: the reminder is handed out, the watch and the schedule are not even claimed
    expect(mine(await claimDueRuns(at(HOUR + MIN), undefined, ['reminder'])).map((one) => one.itemId)).toEqual([reminder.id]);
    expect(await runsOf(watch.id)).toEqual([]);
    expect(await runsOf(schedule.id)).toEqual([]);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } })).nextDueAt?.toISOString()).toBe(at(HOUR).toISOString());
    // Asked for nothing: nothing
    expect(await claimWork(at(HOUR + MIN), undefined, undefined, [])).toEqual({ runs: [], held: [], failed: [] });
    // Without kinds, everything that fell due, as before
    const claimedAll = mine(await claimDueRuns(at(HOUR + MIN)));
    expect(claimedAll.map((one) => one.itemId).sort()).toEqual([watch.id, schedule.id].sort());
    // Handed out and never reported, but of a kind this server does not run: its lease passes, and it is not handed out again, not
    // given a try and not failed (nothing tried it). Another asker that does run it can still be handed it.
    for (const minutes of [20, 40, 60, 80]) {
      expect(mine(await claimDueRuns(at(HOUR + minutes * MIN), undefined, ['reminder'])).filter((one) => one.itemId !== reminder.id)).toEqual([]);
    }
    expect(await runsOf(schedule.id)).toMatchObject([{ state: 'claimed', attempts: 1 }]);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: schedule.id } })).failuresInRow).toBe(0);
    const again = mine(await claimDueRuns(at(HOUR + 90 * MIN), undefined, ['schedule', 'watch'])).filter((one) => claimedAll.some((first) => first.runId === one.runId));
    expect(again.map((one) => one.runId).sort()).toEqual(claimedAll.map((one) => one.runId).sort());
  });

  // Last: it claims every run that is due, so tests after it would find theirs already taken
  it('a claimed run names where Brick speaks to its owner: their Matrix user id, or null when they have none', async () => {
    const withChat = await person('chatid-yes');
    const noChat = await person('chatid-none');
    await prisma.user.update({ where: { id: withChat.id }, data: { matrixChatId: `@chatid-yes-${tag}:matrix.example.test` } });
    const a = await set(withChat);
    const b = await set(noChat);
    const claimed = await claimDueRuns(at(HOUR + MIN));
    expect(claimed.find((one) => one.itemId === a.id)).toMatchObject({ userId: withChat.uuid, matrixUserId: `@chatid-yes-${tag}:matrix.example.test` });
    expect(claimed.find((one) => one.itemId === b.id)).toMatchObject({ userId: noChat.uuid, matrixUserId: null });
  });
});
