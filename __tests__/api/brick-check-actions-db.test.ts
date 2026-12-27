/** Run only against disposable, migrated PostgreSQL with ROLES_DB_TEST=yes. No mail or live senders. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(), finishConnectionNotices: jest.fn() }));

import { DELETE as deleteServer } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';
import { DELETE as forget, PATCH as say } from '@/app/api/bots/[id]/brick-items/[itemId]/records/route';
import { GET as delivered } from '@/app/api/bots/[id]/brick-items/delivered/route';
import { GET as page, PATCH as tap } from '@/app/api/bricks/[id]/items/[itemId]/records/route';
import { createConnection, disconnect, grantToBrick, removeGrant } from '@/lib/app-connections';
import { forgetMyEverything } from '@/lib/bot-memory-person';
import { createBrick } from '@/lib/brick-create';
import { MAX_HANDED_RECORDS } from '@/lib/brick-check-records';
import { checkRun, claimDueRuns, claimWork, markDelivered, finishRun, type DeliveredReport } from '@/lib/brick-items';
import { prisma } from '@/lib/db';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const token = randomUUID();
const original = process.env.BOT_SERVICE_TOKEN;
const params = (id: string, itemId: string) => ({ params: Promise.resolve({ id, itemId }) });
const request = (body?: object, auth = false, query = '', method = body ? 'PATCH' : 'GET') =>
  new NextRequest(`http://localhost/api/records?${query}`, {
    method, headers: auth ? { authorization: `Bearer ${token}` } : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

const people: string[] = [];
async function person() {
  const uuid = randomUUID();
  const { id } = await prisma.user.create({ data: { name: 'Noor', uuid, email: `${uuid}@example.test` } });
  people.push(id);
  const bot = await createBrick({ ownerId: id, name: 'Cloud' });
  return { id, uuid, botId: bot.id };
}
type Owner = Awaited<ReturnType<typeof person>>;
const earlier = (offset: number) => new Date(Date.now() - 60_000 + offset);
const later = () => new Date(Date.now() + 86_400_000).toISOString();
const item = (who: Owner) => prisma.brickItem.create({
  data: { botId: who.botId, ownerId: who.id, kind: 'schedule', words: 'My inbox', timeZone: 'Asia/Kuwait', cadence: { type: 'daily', time: '09:00' } },
});
const occurrence = (itemId: string, at: Date) => ({
  itemId, dueAt: at, claimedAt: at, leaseUntil: at, revision: 1,
});
const message: DeliveredReport = {
  outcome: 'spoke', result: 'Your parcel arrived',
  raised: [{ source: 'mail', ref: 'item-77', state: 'sent' }, { source: 'calendar', ref: 'item-88', state: 'due' }],
};
async function sample(who: Owner, report = message) {
  const { id: itemId } = await item(who);
  const { id: runId } = await prisma.brickItemRun.create({ data: occurrence(itemId, earlier(0)) });
  const event = '$' + randomUUID();
  await markDelivered(runId, event, earlier(1), report);
  const ctx = params(who.botId, itemId);
  const { records } = await (await page(request(), ctx)).json();
  const first = records.find((row: { index: number }) => row.index === 0);
  const target = { recordId: first.id, version: first.version, runId };
  const choice = { ...target, lastActionId: null };
  return { itemId, runId, event, ctx, first, target, choice };
}

run('owner check items, actions and on-demand delivery history', () => {
  let owner: Owner;
  let other: Owner;
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = token;
    owner = await person();
    other = await person();
  });
  beforeEach(() => { mockUser.current = owner; });
  afterAll(async () => {
    if (original) process.env.BOT_SERVICE_TOKEN = original;
    else delete process.env.BOT_SERVICE_TOKEN;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('shows only delivered item positions and times, with no reference or text', async () => {
    const { ctx, first, runId, event, itemId } = await sample(owner);
    await prisma.brickCheckRecord.create({ data: { itemId, ownerId: owner.id, botId: owner.botId, source: 'mail', ref: 'item-99' } });
    const { records } = await (await page(request(), ctx)).json();
    expect(records).toHaveLength(2);
    expect(first).toMatchObject({ settlement: 'open', since: first.toldAt, toldEventId: event, toldRunId: runId, lastActionId: null, canUndo: false });
    expect(JSON.stringify(records)).not.toMatch(/mail|calendar|item-|parcel|sent/);
  });

  it('rejects forged identities, other people, another Brick of the same person, another check and stale versions', async () => {
    const { ctx, choice, itemId } = await sample(owner);
    const body = { ...choice, action: 'done' };
    const said = { ...body, userId: owner.uuid };
    const sibling = await createBrick({ ownerId: owner.id, name: 'Lake' });
    const siblingItem = await item(owner);
    expect((await say(request(said), ctx)).status).toBe(401);
    expect((await say(request({ ...said, userId: other.uuid }, true), ctx)).status).toBe(404);
    expect((await say(request(said, true), params(sibling.id, itemId))).status).toBe(404);
    expect((await say(request(said, true), params(owner.botId, siblingItem.id))).status).toBe(404);
    expect((await tap(request(said), ctx)).status).toBe(400);
    expect((await say(request({ ...said, via: 'tap' }, true), ctx)).status).toBe(400);
    expect((await forget(request({ ...choice, userId: owner.uuid }, true), params(owner.botId, siblingItem.id))).status).toBe(400);
    expect((await tap(request({ ...body, via: 'words' }), ctx)).status).toBe(400);
    expect((await tap(request({ ...body, version: 2 }), ctx)).status).toBe(404);
    expect((await tap(request({ ...body, runId: randomUUID() }), ctx)).status).toBe(404);
    const old = await prisma.brickItemRun.create({
      data: { ...occurrence(itemId, earlier(-10)), deliveredEventId: '$old', deliveredAt: earlier(-9), deliveredReport: message },
    });
    expect((await tap(request({ ...body, runId: old.id }), ctx)).status).toBe(404);
    mockUser.current = other;
    expect((await page(request(), ctx)).status).toBe(404);
    expect((await tap(request(body), ctx)).status).toBe(404);
    mockUser.current = null;
    expect((await tap(request(body), ctx)).status).toBe(401);
    expect(await prisma.brickCheckAction.count({ where: { recordId: choice.recordId } })).toBe(0);
  });

  it('refuses stale or mismatched delivered positions, switched-off Bricks and deleted checks', async () => {
    const who = await person();
    mockUser.current = who;
    const { itemId, ctx, choice, runId } = await sample(who);
    const body = { ...choice, action: 'done' };
    await prisma.bot.update({ where: { id: who.botId }, data: { enabled: false } });
    expect((await tap(request(body), ctx)).status).toBe(404);
    expect((await forget(request({ userId: who.uuid }, true), ctx)).status).toBe(404);
    await prisma.bot.update({ where: { id: who.botId }, data: { enabled: true } });
    await prisma.brickItemRun.update({ where: { id: runId }, data: { deliveredReport: { raised: [] } } });
    expect((await tap(request(body), ctx)).status).toBe(404);
    expect((await (await page(request(), ctx)).json()).records).toEqual([]);
    await prisma.brickItem.update({ where: { id: itemId }, data: { state: 'deleted' } });
    expect((await page(request(), ctx)).status).toBe(404);
    expect((await forget(request({ userId: who.uuid }, true), ctx)).status).toBe(404);
  });

  it('records tap and words separately, restores the exact prior choice on Undo and refuses a replay', async () => {
    const { ctx, choice, target, first } = await sample(owner);
    const got = (await (await tap(request({ ...choice, action: 'got_it' }), ctx)).json()).record;
    expect(got).toMatchObject({ settlement: 'got_it', canUndo: true });
    const done = (await (await say(request({ ...target, userId: owner.uuid, lastActionId: got.lastActionId, action: 'done' }, true), ctx)).json()).record;
    expect(done.settlement).toBe('done');
    const undo = { ...target, lastActionId: done.lastActionId, action: 'undo' };
    const restored = (await (await tap(request(undo), ctx)).json()).record;
    // The value a request names advances on Undo too, so nothing made before it is accepted after it
    expect(restored.lastActionId).not.toBe(got.lastActionId);
    expect(restored).toEqual({ ...got, lastActionId: restored.lastActionId });
    expect((await tap(request(undo), ctx)).status).toBe(409);
    const undone = (await (await tap(request({ ...undo, lastActionId: restored.lastActionId }), ctx)).json()).record;
    expect(undone).toEqual({ ...first, lastActionId: undone.lastActionId });
    expect((await tap(request({ ...choice, action: 'undo' }), ctx)).status).toBe(409);
    const log = await prisma.brickCheckAction.findMany({ where: { recordId: first.id } });
    expect(log).toHaveLength(4);
    // Each action names the delivery it was made on
    expect(log.every((row) => row.runId === target.runId)).toBe(true);
    expect(log.every((row) => row.actorId === owner.id && row.version === 1)).toBe(true);
    expect(log.map((row) => [row.via, row.action])).toEqual(expect.arrayContaining([['tap', 'got_it'], ['words', 'done'], ['tap', 'undo']]));
    expect(log.filter((row) => row.undoneAt)).toHaveLength(2);
  });

  it.each(['tap', 'forget', 'all', 'disconnect'] as const)('takes the check lock first for %s', async (action) => {
    const who = await person();
    mockUser.current = who;
    const app = await createConnection(who.id, { name: 'Parcel', serverUrl: 'https://example.test', authType: 'none', source: 'link' });
    const grant = await grantToBrick(who.id, app.id, who.botId);
    const { ctx, itemId, choice } = await sample(who, { ...message, raised: [{ source: grant!.id, ref: 'lock-34' }] });
    const write = {
      tap: () => tap(request({ ...choice, action: 'got_it' }), ctx).then((answer) => answer.ok),
      forget: () => forget(request({ userId: who.uuid }, true), ctx).then((answer) => answer.ok),
      all: () => forgetMyEverything(who.botId, { userId: who.id, refs: [who.uuid] }).then(() => true),
      disconnect: () => disconnect(who.id, app.id),
    };
    let pending: Promise<boolean> | undefined;
    const waiting = await prisma.$transaction(async (tx) => {
      const [{ locker }] = await tx.$queryRaw<{ locker: number }[]>`SELECT pg_backend_pid() AS locker FROM brick_items WHERE id = ${itemId} FOR UPDATE`;
      let finished = false;
      pending = write[action]().finally(() => { finished = true; });
      // Observe the actual blocked SQL on a separate database connection, with no timing assumption.
      while (!finished) {
        const blocked = await prisma.$queryRaw<{ query: string }[]>`SELECT query FROM pg_stat_activity WHERE ${locker} = ANY(pg_blocking_pids(pid))`;
        if (blocked.length) return blocked[0].query;
      }
      return null;
    });
    expect(await pending).toBe(true);
    expect(waiting).toMatch(/SELECT[\s\S]*brick_items[\s\S]*FOR UPDATE/i);
  });

  it.each(['all', 'disconnect'] as const)('%s locks a goal before its checks, so a goal that finishes at the same moment cannot deadlock with it', async (action) => {
    const who = await person();
    const app = await createConnection(who.id, { name: 'Parcel', serverUrl: 'https://example.test', authType: 'none', source: 'link' });
    await grantToBrick(who.id, app.id, who.botId);
    // The check's id sorts before its goal's: ordering by id alone would take the check first, the opposite of a goal finishing
    const [checkId, goalId] = [randomUUID(), randomUUID()].sort();
    const base = { botId: who.botId, ownerId: who.id, timeZone: 'Asia/Kuwait', cadence: { type: 'daily', time: '09:00' } };
    await prisma.brickItem.create({ data: { ...base, id: goalId, kind: 'goal', words: 'Settle invoices' } });
    await prisma.brickItem.create({ data: { ...base, id: checkId, kind: 'schedule', words: 'My inbox', parentId: goalId } });
    const write = {
      all: () => forgetMyEverything(who.botId, { userId: who.id, refs: [who.uuid] }).then(() => true),
      disconnect: () => disconnect(who.id, app.id),
    };
    let pending: Promise<boolean> | undefined;
    await prisma.$transaction(async (tx) => {
      const [{ locker }] = await tx.$queryRaw<{ locker: number }[]>`SELECT pg_backend_pid() AS locker FROM brick_items WHERE id = ${goalId} FOR UPDATE`;
      let finished = false;
      pending = write[action]().finally(() => { finished = true; });
      while (!finished) {
        const blocked = await prisma.$queryRaw<{ query: string }[]>`SELECT query FROM pg_stat_activity WHERE ${locker} = ANY(pg_blocking_pids(pid))`;
        if (blocked.length) break;
      }
      // The goal finishing now takes its checks next
      await tx.$queryRaw`SELECT id FROM brick_items WHERE id = ${checkId} FOR UPDATE`;
    });
    expect(await pending).toBe(true);
  });

  it('disconnecting one App tells the other App\'s items of a message whose records were never written', async () => {
    const who = await person();
    const app = await createConnection(who.id, { name: 'Parcel', serverUrl: 'https://example.test', authType: 'none', source: 'link' });
    const grant = await grantToBrick(who.id, app.id, who.botId);
    const { id: itemId } = await item(who);
    const { id: runId } = await prisma.brickItemRun.create({ data: occurrence(itemId, earlier(0)) });
    // Delivered, in flight, and the separate record write never happened
    await prisma.brickItemRun.update({
      where: { id: runId },
      data: { deliveredEventId: '$' + randomUUID(), deliveredAt: earlier(1), deliveredReport: { outcome: 'spoke', result: 'Two parcels', raised: [{ source: grant!.id, ref: 'parcel-1' }, { source: 'mail', ref: 'mail-2' }] } },
    });
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(0);
    expect(await disconnect(who.id, app.id)).toBe(true);
    const kept = await prisma.brickCheckRecord.findMany({ where: { itemId } });
    expect(kept).toEqual([expect.objectContaining({ source: 'mail', ref: 'mail-2', toldRunId: runId, toldIndex: 1, toldState: 'seen' })]);
    // The run's own late report cannot add anything: the cutoff stands
    await finishRun(runId, { attempt: 1, state: 'done', outcome: 'spoke', raised: [{ source: grant!.id, ref: 'parcel-1' }] });
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(1);
  });

  it('makes a concurrent action choose one winner under the item lock', async () => {
    const { ctx, choice } = await sample(owner);
    const replies = await Promise.all(['got_it', 'done'].map((action) => tap(request({ ...choice, action }), ctx)));
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(await prisma.brickCheckAction.count({ where: { recordId: choice.recordId } })).toBe(1);
  });

  it('requires an explicit future date and time, restores that choice on undo and drops the unsent old occurrence', async () => {
    const { ctx, choice, itemId } = await sample(owner);
    const ask = { ...choice, action: 'remind' };
    const remindAt = later();
    for (const bad of [ask, { ...ask, remindAt: earlier(0).toISOString() }, { ...ask, remindAt: 'tomorrow' }, { ...ask, action: 'done', remindAt }]) {
      expect((await tap(request(bad), ctx)).status).toBe(400);
    }
    const picked = (await (await tap(request({ ...ask, remindAt }), ctx)).json()).record;
    expect(picked).toMatchObject({ remindAt, settlement: 'remind' });
    const waiting = await prisma.brickItemRun.create({ data: { ...occurrence(itemId, new Date(remindAt)), itemReminder: true } });
    const done = (await (await tap(request({ ...choice, action: 'done', lastActionId: picked.lastActionId }), ctx)).json()).record;
    expect((await prisma.brickItemRun.findUniqueOrThrow({ where: { id: waiting.id } })).state).toBe('dropped');
    const undone = await tap(request({ ...choice, action: 'undo', lastActionId: done.lastActionId }), ctx);
    expect((await undone.json()).record).toEqual({ ...picked, lastActionId: expect.any(String) });
  });

  it('refuses a request made before an Undo even when Undo restores the value it named', async () => {
    const { ctx, choice, target, itemId } = await sample(owner);
    const delayed = { ...target, userId: owner.uuid, lastActionId: null, action: 'done' };
    const done = (await (await tap(request({ ...choice, action: 'done' }), ctx)).json()).record;
    const undone = (await (await tap(request({ ...choice, lastActionId: done.lastActionId, action: 'undo' }), ctx)).json()).record;
    expect(undone).toMatchObject({ settlement: 'open', canUndo: false });
    expect((await say(request(delayed, true), ctx)).status).toBe(409);
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId, id: target.recordId } })).toMatchObject({ settlement: 'open' });
    expect(await prisma.brickCheckAction.count({ where: { recordId: target.recordId } })).toBe(2);
  });

  it('refuses a reminder for a check whose goal is over and never lets one fill the scheduler\'s page', async () => {
    const stuck = await sample(owner);
    const goal = await prisma.brickItem.create({
      data: { botId: owner.botId, ownerId: owner.id, kind: 'goal', words: 'Settle invoices', timeZone: 'Asia/Kuwait', cadence: { type: 'daily', time: '09:00' } },
    });
    await prisma.brickItem.update({ where: { id: stuck.itemId }, data: { parentId: goal.id } });
    await prisma.brickItem.update({ where: { id: goal.id }, data: { state: 'done', doneAt: new Date() } });
    expect((await tap(request({ ...stuck.choice, action: 'remind', remindAt: later() }), stuck.ctx)).status).toBe(409);
    expect(await prisma.brickCheckRecord.count({ where: { itemId: stuck.itemId, settlement: 'remind' } })).toBe(0);
    // A reminder saved while the goal was on and due before another check's stays unspendable, and must not take the only slot of the page
    await prisma.brickItem.update({ where: { id: goal.id }, data: { state: 'on', doneAt: null } });
    expect((await tap(request({ ...stuck.choice, action: 'remind', remindAt: later() }), stuck.ctx)).status).toBe(200);
    await prisma.brickItem.update({ where: { id: goal.id }, data: { state: 'done', doneAt: new Date() } });
    const ready = await sample(owner);
    expect((await tap(request({ ...ready.choice, action: 'remind', remindAt: later() }), ready.ctx)).status).toBe(200);
    await prisma.brickCheckRecord.updateMany({ where: { itemId: stuck.itemId, settlement: 'remind' }, data: { remindAt: new Date(Date.now() + 1000) } });
    await prisma.brickCheckRecord.updateMany({ where: { itemId: ready.itemId, settlement: 'remind' }, data: { remindAt: new Date(Date.now() + 2000) } });
    // The deliveries above are over: only the reminders are waiting
    await prisma.brickItemRun.updateMany({ where: { itemId: { in: [stuck.itemId, ready.itemId] } }, data: { state: 'done', finishedAt: new Date() } });
    const claimed = (await claimDueRuns(new Date(Date.now() + 60_000), 1)).filter((run) => run.itemReminder);
    expect(claimed.map((run) => run.itemId)).toEqual([ready.itemId]);
  });

  it('gives the chat Brick only the newest page of real deliveries, plus exact replies even beyond that page', async () => {
    const { itemId, runId, ctx, event } = await sample(owner);
    const list = async (query = '', who = owner.uuid, bot = owner.botId) =>
      delivered(request(undefined, true, `userId=${who}${query}`), params(bot, itemId));
    const exact = `&eventId=${encodeURIComponent(event)}`;
    expect((await delivered(request(undefined, false, 'userId=someone'), ctx)).status).toBe(401);
    expect((await list('', other.uuid)).status).toBe(404);
    expect((await (await list(exact, other.uuid, other.botId)).json()).messages).toEqual([]);
    expect((await list('&eventId=')).status).toBe(400);
    expect((await (await list(exact)).json()).messages[0]).toMatchObject({
      runId, deliveredEventId: event, current: true, result: message.result, pendingApproval: false, raisedCount: 2,
      records: [{ index: 0 }, { index: 1 }],
    });
    await prisma.botActionRequest.create({ data: {
      botId: owner.botId, requesterKey: owner.uuid, conversationKey: `task:${itemId}`, proposalKey: randomUUID(),
      toolName: 'confirm', heading: 'changesThings', toolFingerprint: 'sample', policyRevision: 1, arguments: 'sample',
      argumentsDigest: 'sample', reviewExpiresAt: new Date(later()),
    } });
    await prisma.brickItemRun.createMany({ data: Array.from({ length: MAX_HANDED_RECORDS + 1 }, (_, index) => ({
      ...occurrence(itemId, earlier(1000 + index)), deliveredAt: earlier(1000 + index), deliveredEventId: `$test-${index}`, result: 'Private fallback',
    })) });
    await prisma.brickItemRun.create({ data: { ...occurrence(itemId, new Date()), result: 'Never sent' } });
    const { messages } = await (await list()).json();
    expect(messages).toHaveLength(MAX_HANDED_RECORDS);
    expect(messages[0].deliveredEventId).toBe(`$test-${MAX_HANDED_RECORDS}`);
    expect(messages.some((one: { runId: string }) => one.runId === runId)).toBe(false);
    expect(JSON.stringify(messages)).not.toMatch(/Private fallback|Never sent|item-77/);
    expect((await (await list(exact)).json()).messages).toEqual([expect.objectContaining({ runId, current: false, pendingApproval: true })]);
    // What was delivered is what comes back, not the finish report's text
    await prisma.brickItemRun.update({ where: { id: runId }, data: { result: 'A different finish line' } });
    expect((await (await list(`&runId=${runId}`)).json()).messages[0].result).toBe(message.result);
    await prisma.brickItemRun.update({ where: { id: runId }, data: { deliveredReport: { ...message, result: 'test_' + 'Aa3sample' } } });
    expect((await (await list(`&runId=${runId}`)).json()).messages[0].result).toBe('[hidden]');
  });

  it('forgets one source under lock, keeps a mixed delivery’s other index and blocks a late report resurrecting it', async () => {
    const { target, ctx, itemId, runId, choice } = await sample(owner);
    expect((await tap(request({ ...choice, action: 'done' }), ctx)).status).toBe(200);
    const body = { ...target, userId: owner.uuid };
    expect((await forget(request(body), ctx)).status).toBe(401);
    const sibling = await item(owner);
    expect((await forget(request(body, true), params(owner.botId, sibling.id))).status).toBe(404);
    expect((await forget(request({ ...body, userId: other.uuid }, true), ctx)).status).toBe(404);
    expect((await forget(request({ ...body, source: 'mail' }, true), ctx)).status).toBe(400);
    expect((await forget(request(body, true), ctx)).status).toBe(200);
    expect(await prisma.brickCheckAction.count({ where: { recordId: target.recordId } })).toBe(0);
    await finishRun(runId, { attempt: 1, state: 'done', outcome: 'spoke', raised: message.raised });
    expect((await (await page(request(), ctx)).json()).records).toEqual([expect.objectContaining({ index: 1 })]);
    expect(JSON.stringify(await prisma.brickItemRun.findFirst({ where: { id: runId } }))).not.toContain('item-77');
    const old = await delivered(request(undefined, true, `userId=${owner.uuid}&runId=${runId}`), ctx);
    expect((await old.json()).messages[0]).toMatchObject({ current: false, result: null });
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(1);
    expect((await forget(request({ userId: owner.uuid }, true), ctx)).status).toBe(200);
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(0);
    expect(JSON.stringify(await prisma.brickItemRun.findFirst({ where: { id: runId } }))).not.toContain('item-88');
  });

  it('gives a picked reminder only to a bot server that sends it without a model, and gives up one a rolled-back server was handed', async () => {
    const OLD_SERVER = { itemReminder: false, noUsageNotice: false, slowNotice: false };
    const { ctx, choice, itemId, runId } = await sample(owner);
    await prisma.brickItemRun.update({ where: { id: runId }, data: { state: 'done', finishedAt: new Date() } });
    const remindAt = later();
    expect((await tap(request({ ...choice, action: 'remind', remindAt }), ctx)).status).toBe(200);
    const after = new Date(new Date(remindAt).getTime() + 1000);
    const reminders = (work: { runs: { itemId: string; itemReminder?: unknown }[] }) => work.runs.filter((one) => one.itemId === itemId && one.itemReminder);
    expect(reminders(await claimWork(after, 20, undefined, undefined, OLD_SERVER))).toEqual([]);
    expect(await prisma.brickItemRun.count({ where: { itemId, itemReminder: true } })).toBe(0);
    expect(reminders(await claimWork(after))).toHaveLength(1);
    // Handed out, then the server is rolled back before it sends
    const past = new Date(after.getTime() + 60 * 60_000);
    expect(reminders(await claimWork(past, 1000, undefined, undefined, OLD_SERVER))).toEqual([]);
    const given = await prisma.brickItemRun.findFirstOrThrow({ where: { itemId, itemReminder: true } });
    expect(given.state).toBe('dropped');
    expect(await prisma.brickCheckRecord.count({ where: { itemId, settlement: 'remind' } })).toBe(1);
    // A server that can send it takes the same run back, so a message that did go out is never sent twice
    // A new try of it, so the server it was taken from can no longer report
    expect(reminders(await claimWork(new Date(past.getTime() + 1000), 1000))).toMatchObject([{ runId: given.id, attempt: 2 }]);
  });

  it('takes a given-up reminder run back only for a reminder its message would have carried, else makes a new one', async () => {
    const OLD_SERVER = { itemReminder: false, noUsageNotice: false, slowNotice: false };
    const { ctx, choice, itemId, runId } = await sample(owner);
    await prisma.brickItemRun.update({ where: { id: runId }, data: { state: 'done', finishedAt: new Date() } });
    const remindAt = later();
    expect((await tap(request({ ...choice, action: 'remind', remindAt }), ctx)).status).toBe(200);
    const after = new Date(new Date(remindAt).getTime() + 60_000);
    expect((await claimWork(after, 1000)).runs.filter((one) => one.itemId === itemId && one.itemReminder)).toHaveLength(1);
    await claimWork(new Date(after.getTime() + 60 * 60_000), 1000, undefined, undefined, OLD_SERVER);
    const given = await prisma.brickItemRun.findFirstOrThrow({ where: { itemId, itemReminder: true, state: 'dropped' } });
    // The reminder that is due now was picked for after the given-up run's own time, though before it was claimed
    await prisma.brickCheckRecord.updateMany({ where: { itemId, settlement: 'remind' }, data: { remindAt: new Date(given.dueAt.getTime() + 1000) } });
    const again = (await claimWork(new Date(after.getTime() + 61 * 60_000), 1000)).runs.filter((one) => one.itemId === itemId && one.itemReminder);
    expect(again).toHaveLength(1);
    expect(again[0].runId).not.toBe(given.id);
    expect(await checkRun(again[0].runId, again[0].attempt, new Date(after.getTime() + 61 * 60_000))).toEqual({ ok: true });
  });

  it('never takes back a given-up reminder run from before a Forget or a disconnect', async () => {
    const OLD_SERVER = { itemReminder: false, noUsageNotice: false, slowNotice: false };
    const { ctx, choice, itemId, runId } = await sample(owner);
    await prisma.brickItemRun.update({ where: { id: runId }, data: { state: 'done', finishedAt: new Date() } });
    const remindAt = later();
    expect((await tap(request({ ...choice, action: 'remind', remindAt }), ctx)).status).toBe(200);
    const after = new Date(new Date(remindAt).getTime() + 60_000);
    expect((await claimWork(after, 1000)).runs.filter((one) => one.itemId === itemId && one.itemReminder)).toHaveLength(1);
    await claimWork(new Date(after.getTime() + 60 * 60_000), 1000, undefined, undefined, OLD_SERVER);
    const given = await prisma.brickItemRun.findFirstOrThrow({ where: { itemId, itemReminder: true, state: 'dropped' } });
    // Another source was forgotten since: this reminder is still due
    await prisma.brickItem.update({ where: { id: itemId }, data: { recordsClearedAt: new Date(after.getTime() + 1000) } });
    const again = (await claimWork(new Date(after.getTime() + 61 * 60_000), 1000)).runs.filter((one) => one.itemId === itemId && one.itemReminder);
    expect(again).toHaveLength(1);
    expect(again[0].runId).not.toBe(given.id);
  });

  it('forgetting also drops what a kept report holds back beside what it raised', async () => {
    const held = [{ source: 'mail', ref: 'held-31', state: 'sent' }];
    const { ctx, target, runId } = await sample(owner, { ...message, held });
    expect((await forget(request({ ...target, userId: owner.uuid }, true), ctx)).status).toBe(200);
    expect(JSON.stringify(await prisma.brickItemRun.findUniqueOrThrow({ where: { id: runId } }))).not.toContain('held-31');
  });

  it.each(['disconnect', 'remove'] as const)('%s also drops that App\'s held-back references and keeps another App\'s', async (action) => {
    const app = await createConnection(owner.id, { name: 'Parcel', serverUrl: 'https://example.test', authType: 'none', source: 'link' });
    const grant = await grantToBrick(owner.id, app.id, owner.botId);
    const held = [{ source: grant!.id, ref: 'held-51', state: 'sent' }, { source: 'calendar', ref: 'held-52', state: 'due' }];
    const beside = await sample(owner, { ...message, held });
    // One whose only trace of the App is what was held back
    const onlyHeld = await sample(owner, { ...message, raised: [message.raised![1]], held: [held[0]] });
    expect(await (action === 'disconnect' ? disconnect(owner.id, app.id) : removeGrant(owner.id, app.id, owner.botId))).toBe(true);
    const kept = async (id: string) => (await prisma.brickItemRun.findUniqueOrThrow({ where: { id } })).deliveredReport as DeliveredReport;
    expect((await kept(beside.runId)).held?.map((one) => one.ref)).toEqual(['held-52']);
    expect((await kept(onlyHeld.runId)).held).toEqual([]);
  });

  it.each(['disconnect', 'remove'] as const)('%s removes the exact App and preserves another App and its reminder', async (action) => {
    const app = await createConnection(owner.id, { name: 'Parcel', serverUrl: 'https://example.test', authType: 'none', source: 'link' });
    const grant = await grantToBrick(owner.id, app.id, owner.botId);
    const mixed = await sample(owner, { ...message, raised: [{ source: grant!.id, ref: 'delivery-81' }, message.raised![1]] });
    const separate = await sample(owner);
    const remindAt = later();
    await tap(request({ ...separate.choice, action: 'remind', remindAt }), separate.ctx);
    const pending = await prisma.brickItemRun.create({ data: { ...occurrence(separate.itemId, new Date(remindAt)), itemReminder: true } });
    expect(await (action === 'disconnect' ? disconnect(owner.id, app.id) : removeGrant(owner.id, app.id, owner.botId))).toBe(true);
    expect((await (await page(request(), mixed.ctx)).json()).records).toEqual([expect.objectContaining({ index: 1 })]);
    expect(JSON.stringify(await prisma.brickItemRun.findFirst({ where: { id: mixed.runId } }))).not.toContain('delivery-81');
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: separate.itemId } })).recordsClearedAt).toBeNull();
    expect((await prisma.brickItemRun.findUniqueOrThrow({ where: { id: pending.id } })).state).toBe('claimed');
  });

  it('deleting the App directly also erases its records and prevents a stale grant coming back', async () => {
    const server = await prisma.botMcpServer.create({ data: { botId: owner.botId, name: 'Mailbox', serverUrl: 'https://example.test' } });
    const report = { ...message, raised: [{ source: server.id, ref: 'mail-23' }] };
    const { itemId } = await sample(owner, report);
    const reply = await deleteServer(request(undefined, false, '', 'DELETE'), { params: Promise.resolve({ id: owner.botId, serverId: server.id }) });
    expect(reply.status).toBe(204);
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(0);
    const next = await prisma.brickItemRun.create({ data: occurrence(itemId, new Date(later())) });
    await markDelivered(next.id, '$gone', new Date(later()), report);
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(0);
    expect(JSON.stringify(await prisma.brickItemRun.findUnique({ where: { id: next.id } }))).not.toContain('mail-23');
  });

  it('also clears references when the owner asks the Brick to forget everything, never for another person', async () => {
    const { itemId } = await sample(owner);
    await forgetMyEverything(owner.botId, { userId: other.id, refs: [other.uuid] });
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(2);
    await forgetMyEverything(owner.botId, { userId: owner.id, refs: [owner.uuid] });
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(0);
  });

  it('keeps every choice through the documented rollback, and puts back only what nothing has changed since', async () => {
    const doc = readFileSync(join(process.cwd(), 'docs/RELEASE-0.5.0-MIGRATIONS.md'), 'utf8');
    const sqlOf = (name: string) => doc.split(`<!-- ${name}:start -->`)[1].split(`<!-- ${name}:end -->`)[0].replace(/```(sql)?/g, '');
    const { id: itemId } = await item(owner);
    const past = new Date(Date.now() - 3_600_000);
    const future = new Date(Date.now() + 86_400_000);
    const make = (ref: string, data: object) =>
      prisma.brickCheckRecord.create({ data: { itemId, ownerId: owner.id, botId: owner.botId, source: 'mail', ref, ...data } });
    const gotIt = await make('keep-1', { settlement: 'got_it', settledAt: past, lastActionId: 'action-1', undoId: 'undo-1' });
    const reminder = await make('keep-2', { settlement: 'remind', settledAt: past, remindAt: future, lastActionId: 'action-2' });
    const changed = await make('skip-changed', { settlement: 'done', settledAt: past });
    const told = await make('skip-told', { settlement: 'remind', settledAt: past, remindAt: past });
    const chosen = await make('skip-chosen', { settlement: 'got_it', settledAt: past });
    const { id: runId } = await prisma.brickItemRun.create({ data: { ...occurrence(itemId, past), itemReminder: true } });
    // A reminder whose message went out but whose run was not reported yet: the earlier Orbit must not take it for a check
    const before = new Date(past.getTime() - 60_000);
    const sentOnly = await make('skip-sent', { settlement: 'remind', settledAt: before, remindAt: before });
    const { id: sentRun } = await prisma.brickItemRun.create({
      data: { ...occurrence(itemId, new Date(past.getTime() - 30_000)), itemReminder: true, deliveredEventId: '$sent', deliveredAt: past },
    });

    // Two picked for one time, and a reminder sent late that carried only one of them: the other is still to be sent
    const picked = new Date(past.getTime() - 120_000);
    const carried = await make('late-carried', { settlement: 'remind', settledAt: picked, remindAt: new Date(past.getTime() + 60_000) });
    const omitted = await make('late-omitted', { settlement: 'remind', settledAt: picked, remindAt: new Date(past.getTime() + 60_000) });
    await prisma.brickItemRun.create({
      data: {
        ...occurrence(itemId, picked), itemReminder: true, deliveredEventId: '$late', deliveredAt: new Date(past.getTime() + 120_000),
        deliveredReport: { outcome: 'spoke', result: 'Reminder', raised: [{ source: 'mail', ref: 'late-carried' }] },
      },
    });

    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(sqlOf('check-choices-backup'));
      expect(await prisma.brickCheckRecord.count({ where: { itemId, OR: [{ settlement: { not: 'open' } }, { remindAt: { not: null } }, { lastActionId: { not: null } }] } })).toBe(0);
      expect((await prisma.brickItemRun.findUniqueOrThrow({ where: { id: runId } })).state).toBe('dropped');
      expect(await prisma.brickItemRun.findUniqueOrThrow({ where: { id: sentRun } })).toMatchObject({ state: 'done', deliveredEventId: '$sent' });
      // Run twice, the copy is not overwritten
      await expect(client.query(sqlOf('check-choices-backup'))).rejects.toThrow(/already exists/);
      await client.query('ROLLBACK');

      // What can happen before the roll-forward: a new version, the person told after the picked time, a new choice
      await prisma.brickCheckRecord.update({ where: { id: changed.id }, data: { version: { increment: 1 } } });
      await prisma.brickCheckRecord.update({ where: { id: told.id }, data: { toldState: 'seen', toldAt: new Date() } });
      await prisma.brickCheckRecord.update({ where: { id: chosen.id }, data: { settlement: 'done', lastActionId: 'action-3' } });
      await client.query(sqlOf('check-choices-restore'));

      const now = async (id: string) => prisma.brickCheckRecord.findUniqueOrThrow({ where: { id } });
      expect(await now(gotIt.id)).toMatchObject({ settlement: 'got_it', settledAt: past, lastActionId: 'action-1', undoId: 'undo-1' });
      expect(await now(reminder.id)).toMatchObject({ settlement: 'remind', remindAt: future, lastActionId: 'action-2' });
      expect(await now(changed.id)).toMatchObject({ settlement: 'open' });
      expect(await now(told.id)).toMatchObject({ settlement: 'open', remindAt: null });
      expect(await now(chosen.id)).toMatchObject({ settlement: 'done', lastActionId: 'action-3' });
      expect(await now(sentOnly.id)).toMatchObject({ settlement: 'open', remindAt: null });
      // Judged by when the message went out, not the time its run was due
      expect(await now(carried.id)).toMatchObject({ settlement: 'open', remindAt: null });
      expect(await now(omitted.id)).toMatchObject({ settlement: 'remind', remindAt: new Date(past.getTime() + 60_000) });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.query('DROP TABLE IF EXISTS "brick_check_choices_backup_yyyymmdd"');
      await client.end();
    }
  });
});
