/** Made-up inboxes and owners, real transactions. Run only with ROLES_DB_TEST=yes on a migrated throwaway database. */
import { createHash, randomUUID } from 'node:crypto';
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

jest.mock('@/lib/brick-check-records', () => {
  const actual = jest.requireActual('@/lib/brick-check-records');
  return { ...actual, checkpointsOf: jest.fn(actual.checkpointsOf), historiesOf: jest.fn(actual.historiesOf) };
});

import { prisma } from '@/lib/db';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { changeItem, checkRun, claimDueRuns, createItem, finishRun, markDelivered } from '@/lib/brick-items';
import { checkpointsOf, historiesOf, MAX_HANDED_RECORDS, MAX_RECORDS_PER_CHECK } from '@/lib/brick-check-records';

const suite = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const at = (minute: number) => new Date(Date.parse('2026-12-07T06:00Z') + minute * 60_000);
const invoice = { source: 'mail', ref: 'sample-807', state: 'failed' };
const said = { outcome: 'spoke' as const, result: 'Payment failed.', raised: [invoice] };
const done = { attempt: 1, state: 'done' as const, complete: true };
const people: string[] = [];

async function check(kind: 'watch' | 'schedule' | 'goal' = 'schedule') {
  const uuid = randomUUID();
  const user = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: 'Dana' } });
  people.push(user.id);
  const botId = (await ensureDefaultBrick(user.id)).brick!.id;
  const created = await createItem(botId, {
    userId: uuid, kind, words: 'Check payment status', condition: kind === 'watch' ? 'Something changed' : null,
    ...(kind === 'goal' ? { outcome: 'Every invoice is paid' } : {}),
    cadence: { type: 'every', minutes: 60 }, timeZone: 'Asia/Kuwait',
  }, at(0));
  if (!created.ok) throw new Error(created.error);
  const itemId = created.item.id;
  const runs = async (minute: number) => (await claimDueRuns(at(minute))).filter((run) => run.itemId === itemId);
  const [first] = await runs(60);
  const record = () => prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId, ref: invoice.ref } });
  const mark = async (settlement: string, minute?: number) => {
    await prisma.brickCheckRecord.update({
      where: { id: (await record()).id },
      data: { settlement, settledAt: at(65), lastActionId: randomUUID(), remindAt: minute ? at(minute) : null },
    });
  };
  return { itemId, ownerId: user.id, botId, uuid, runs, first, record, mark };
}

suite('check context and delivery', () => {
  afterEach(async () => {
    await prisma.user.deleteMany({ where: { id: { in: people.splice(0) } } });
  });
  afterAll(() => prisma.$disconnect());

  it.each(['delivery', 'finish', 'sweep'] as const)('serializes %s on the check before writing', async (writer) => {
    const { itemId, first, runs } = await check();
    let work: Promise<unknown> | undefined;
    const waiting = await prisma.$transaction(async (tx) => {
      const [{ blocker }] = await tx.$queryRaw<{ blocker: number }[]>`SELECT pg_backend_pid() AS blocker FROM brick_items WHERE id = ${itemId} FOR UPDATE`;
      let finished = false;
      work = (writer === 'delivery'
        ? markDelivered(first.runId, 'event-1', at(61), said)
        : writer === 'finish'
          ? finishRun(first.runId, { ...done, ...said }, at(62))
          : runs(80)).finally(() => { finished = true; });
      // Check the blocked statement, never infer serialization from a sleep.
      while (!finished) {
        const [blocked] = await prisma.$queryRaw<{ query: string }[]>`SELECT query FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))`;
        if (blocked) {
          expect(await tx.brickItemRun.findUniqueOrThrow({ where: { id: first.runId } })).toMatchObject({ state: 'claimed', deliveredEventId: null, attempts: 1 });
          return blocked.query;
        }
      }
      return null;
    });
    await work;
    expect(waiting).toMatch(/SELECT[\s\S]*brick_items[\s\S]*FOR UPDATE/i);
  });

  it('still hands out a run when history or checkpoint reads fail', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { first, runs } = await check();
      await finishRun(first.runId, { ...done, outcome: 'quiet' }, at(62));
      jest.mocked(checkpointsOf).mockRejectedValueOnce(new Error('record store unavailable'));
      const [second] = await runs(120);
      expect(second.checkpoint).toBeNull();
      expect(second.history?.lastRun?.outcome).toBe('quiet');
      await finishRun(second.runId, { ...done, outcome: 'quiet' }, at(121));
      jest.mocked(historiesOf).mockRejectedValueOnce(new Error('history unavailable'));
      const [third] = await runs(180);
      expect(third.history).toBeNull();
      expect(third.checkpoint?.lastCompleteAt).toBe(at(120).toISOString());
    } finally {
      errors.mockRestore();
    }
  });

  it('an occupied check never blocks another or overlaps its own recovery', async () => {
    const a = await check();
    const b = await check();
    await finishRun(b.first.runId, { ...done, outcome: 'quiet' }, at(62));
    await prisma.brickItem.update({ where: { id: a.itemId }, data: { nextDueAt: at(119) } });
    const batch = await claimDueRuns(at(120), 1);
    expect(batch.map((run) => run.itemId)).toEqual([a.itemId, b.itemId]);
    expect(batch[0].runId).toBe(a.first.runId);
  });

  it('distinguishes a delivered message, a later quiet run, a partial read and a refusal', async () => {
    const { first, runs } = await check();
    expect(first.history).toEqual({ lastRun: null, lastMessage: null });
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said }, at(62));
    const message = { at: at(61).toISOString(), result: said.result };
    const [second] = await runs(120);
    expect(second.history).toEqual({ lastMessage: message, lastRun: { at: at(62).toISOString(), outcome: 'spoke', complete: true } });
    await finishRun(second.runId, { ...done, outcome: 'quiet', result: 'No message.' }, at(121));
    const [third] = await runs(180);
    expect(third.history).toEqual({ lastMessage: message, lastRun: { at: at(121).toISOString(), outcome: 'quiet', complete: true } });
    await finishRun(third.runId, { ...done, outcome: 'quiet', complete: false }, at(182));
    const [fourth] = await runs(240);
    expect(fourth.history?.lastRun).toMatchObject({ outcome: 'partial', complete: false });
    await finishRun(fourth.runId, { attempt: 1, state: 'failed', error: 'App refused', complete: true }, at(241));
    const [fifth] = await runs(300);
    expect(fifth.history).toEqual({ lastMessage: message, lastRun: { at: at(241).toISOString(), outcome: 'failed', complete: false } });
    expect(fifth.checkpoint?.lastCompleteAt).toBe(at(120).toISOString());
  });

  it.each(['done', 'got_it'])('reopens %s for a changed version and leaves it open on an unannounced reversal', async (choice) => {
    const { first, runs, record, mark } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said }, at(62));
    await mark(choice);
    const [second] = await runs(120);
    expect(second.checkpoint?.told[0]).toMatchObject({ version: 1, settlement: choice, toldRunId: first.runId });
    await finishRun(second.runId, { ...done, outcome: 'quiet', raised: [{ ...invoice, state: 'paid' }] }, at(121));
    expect(await record()).toMatchObject({ version: 2, state: 'paid', settlement: 'open', settledAt: at(121), lastActionId: null });
    const [third] = await runs(180);
    await finishRun(third.runId, { ...done, outcome: 'quiet', held: [invoice] }, at(181));
    const [fourth] = await runs(240);
    expect(fourth.checkpoint?.told[0]).toMatchObject({ version: 3, settlement: 'open', state: 'failed', toldState: null, toldRunId: null });
  });

  it('reopens on a delivered change but a replay never clears a newer decision', async () => {
    const { first, runs, record, mark } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said }, at(62));
    await mark('done');
    const [second] = await runs(120);
    const paid = { ...said, result: 'Paid.', raised: [{ ...invoice, state: 'paid' }] };
    await markDelivered(second.runId, 'event-2', at(121), paid);
    expect(await record()).toMatchObject({ version: 2, settlement: 'open', settledAt: at(121), toldRunId: second.runId });
    await mark('got_it');
    await finishRun(second.runId, { ...done, ...paid }, at(122));
    expect(await record()).toMatchObject({ version: 2, settlement: 'got_it', toldIndex: 0 });
  });

  it.each(['schedule', 'watch'] as const)('delivers a picked time once for a %s and leaves its own cadence or completion alone', async (kind) => {
    const { itemId, first, runs, record, mark } = await check(kind);
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said }, at(62));
    await mark('remind', 82);
    expect(await runs(81)).toEqual([]);
    const batch = (await Promise.all([runs(82), runs(82)])).flat();
    expect(batch).toHaveLength(1);
    const [extra] = batch;
    expect(extra).toMatchObject({ itemReminder: true, dueAt: at(82).toISOString(), checkpoint: { told: [expect.objectContaining({ settlement: 'remind', remindAt: at(82).toISOString() })] } });
    expect(await checkRun(extra.runId, 1, at(82))).toEqual({ ok: true });
    await markDelivered(extra.runId, 'event-r', at(83), said);
    expect(await record()).toMatchObject({ settlement: 'open', remindAt: null, settledAt: at(83), lastActionId: null });
    await finishRun(extra.runId, { ...done, ...said }, at(84));
    expect(await runs(85)).toEqual([]);
    expect(await prisma.brickItemRun.findUniqueOrThrow({ where: { id: extra.runId } })).toMatchObject({ complete: false, universeAi: false });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({ lastRunAt: at(62), state: kind === 'schedule' ? 'on' : 'done', nextDueAt: kind === 'schedule' ? at(120) : null });
    if (kind === 'schedule') expect((await runs(120))[0].checkpoint?.lastCompleteAt).toBe(at(60).toISOString());
  });

  it('keeps both the briefing and its same-time reminder, retries an unspent request and cancels a stale one', async () => {
    const { first, runs, mark } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said }, at(62));
    await mark('remind', 120);
    const both = await runs(120);
    expect(both).toMatchObject([{ itemReminder: false }]);
    await finishRun(both[0].runId, { ...done, outcome: 'quiet' }, at(121));
    const [remind] = await runs(122);
    expect(remind).toMatchObject({ itemReminder: true });
    await finishRun(remind.runId, { attempt: 1, state: 'failed' }, at(123));
    const [retry] = await runs(124);
    expect(retry.itemReminder).toBe(true);
    await mark('got_it');
    expect(await checkRun(retry.runId, 1, at(125))).toEqual({ ok: false, reason: 'changed' });
  });

  it('only gives the worker digests for older delivered versions beyond the prompt, including Done and Got it', async () => {
    const { itemId, ownerId, botId, first } = await check();
    const base = { itemId, ownerId, botId, source: 'mail', state: 'failed', firstSeenAt: at(20), lastSeenAt: at(30) };
    const raised = { ...base, toldState: 'failed', toldRunId: first.runId, toldAt: at(29) };
    await prisma.brickCheckRecord.createMany({ data: [
      ...Array.from({ length: MAX_HANDED_RECORDS }, (_, i) => ({ ...base, ref: `new-${i}`, lastSeenAt: at(60) })),
      { ...raised, ref: 'old-a', settlement: 'done' },
      { ...raised, ref: 'old-b', settlement: 'got_it' },
      { ...raised, ref: 'old-c', state: 'paid' },
      { ...base, ref: 'old-d' },
    ] });
    const point = (await checkpointsOf([itemId])).get(itemId);
    const hash = (ref: string) => createHash('sha256').update(JSON.stringify(['mail', ref, 'failed'])).digest('hex');
    expect(point?.repeats?.sort()).toEqual([hash('old-a'), hash('old-b')].sort());
    expect(JSON.stringify(point)).not.toContain('old-');
  });

  it('the oldest due reference survives both technical bounds and is handed out first', async () => {
    const { first, itemId, ownerId, botId, mark, runs } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await mark('remind', 89);
    await prisma.brickCheckRecord.createMany({ data: Array.from({ length: MAX_RECORDS_PER_CHECK }, (_, i) => ({
      itemId, ownerId, botId, source: 'mail', ref: `new-${i}`, firstSeenAt: at(62), lastSeenAt: at(62),
    })) });
    await finishRun(first.runId, { ...done, outcome: 'spoke', held: [{ source: 'mail', ref: 'new-1' }] }, at(67));
    expect(await prisma.brickCheckRecord.findFirst({ where: { itemId, ref: invoice.ref } })).toMatchObject({ settlement: 'remind' });
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(MAX_RECORDS_PER_CHECK);
    const [extra] = await runs(89);
    expect(extra.checkpoint?.told).toHaveLength(MAX_HANDED_RECORDS);
    expect(extra.checkpoint?.told[0]).toMatchObject({ ref: invoice.ref });
  });

  it('a restart gets the same run, not the next occurrence or a second copy of its message', async () => {
    const { first, runs } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    const again = await runs(120);
    expect(again).toMatchObject([{ runId: first.runId, deliveredEventId: 'event-1', attempt: 2, deliveredReport: said }]);
    expect(await checkRun(first.runId, 1, at(121))).toEqual({ ok: false, reason: 'stale' });
    await finishRun(first.runId, { ...done, ...said, attempt: 2 }, at(121));
    expect((await runs(122))[0].checkpoint?.told[0].toldState).toBe(invoice.state);
  });

  it('a soft deletion scrubs the list including a late delivery and report', async () => {
    const { itemId, first, botId, uuid, runs } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said }, at(62));
    const [second] = await runs(120);
    expect(await changeItem(botId, itemId, { userId: uuid, action: 'delete' }, at(121))).toMatchObject({ ok: true });
    await markDelivered(second.runId, 'event-late', at(122), said);
    await finishRun(second.runId, { ...done, ...said }, at(123));
    expect(await prisma.brickCheckRecord.count({ where: { itemId } })).toBe(0);
    expect(JSON.stringify(await prisma.brickItemRun.findMany({ where: { itemId } }))).not.toContain(invoice.ref);
  });

  it('a run that started before Forget cannot bring back references, a message or a complete checkpoint', async () => {
    const { first, itemId, runs } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said }, at(62));
    const [second] = await runs(120);
    // A cutoff is part of Forget. Even if an earlier response races that transaction the old work is stale.
    await prisma.brickItem.update({ where: { id: itemId }, data: { recordsClearedAt: at(121) } });
    await prisma.brickCheckRecord.deleteMany({ where: { itemId } });
    expect(await checkRun(second.runId, 1, at(122))).toEqual({ ok: false, reason: 'changed' });
    await markDelivered(second.runId, 'event-late', at(122), said);
    await finishRun(second.runId, { ...done, ...said }, at(123));
    const [third] = await runs(180);
    expect(third.checkpoint).toEqual({ told: [], lastCompleteAt: null });
    expect(third.history).toEqual({ lastRun: null, lastMessage: null });
    expect((await prisma.brickItemRun.findUniqueOrThrow({ where: { id: second.runId } })).deliveredReport).toBeNull();
  });

  it('the last message is the text that was sent, not the finish report\'s line', async () => {
    const { first, runs } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { ...done, ...said, result: 'A different finish line' }, at(62));
    const [second] = await runs(120);
    expect(second.history?.lastMessage).toEqual({ at: at(61).toISOString(), result: said.result });
  });

  it('a goal read that began before Forget cannot close the goal, but its run stays on record', async () => {
    const { first, itemId } = await check('goal');
    await prisma.brickItem.update({ where: { id: itemId }, data: { recordsClearedAt: at(61) } });
    expect(await checkRun(first.runId, 1, at(62))).toEqual({ ok: false, reason: 'changed' });
    await finishRun(first.runId, { ...done, outcome: 'quiet', result: 'Everything is paid', reached: true }, at(63));
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({ state: 'on', doneAt: null });
    expect(await prisma.brickItemRun.findUniqueOrThrow({ where: { id: first.runId } })).toMatchObject({ state: 'done', result: 'Everything is paid' });
  });

  it('a delivered failure keeps the message copy even when the report has no result', async () => {
    const { first, runs } = await check();
    await markDelivered(first.runId, 'event-1', at(61), said);
    await finishRun(first.runId, { attempt: 1, state: 'failed' }, at(62));
    const [second] = await runs(120);
    expect(second.history?.lastMessage).toEqual({ at: at(61).toISOString(), result: said.result });
    expect(second.history?.lastRun?.outcome).toBe('failed');
  });

  it('a moved Brick cannot take another step or reclaim old work', async () => {
    const { first, botId, runs } = await check();
    const other = await check();
    await prisma.bot.update({ where: { id: botId }, data: { ownerId: other.ownerId } });
    expect(await checkRun(first.runId, 1, at(63))).toEqual({ ok: false, reason: 'off' });
    expect(await runs(80)).toEqual([]);
  });

  it('rejects private and disconnected references on both paths and rechecks stored results', async () => {
    const { first, itemId, botId, ownerId } = await check();
    const fragment = 'pl_' + '7Hq2Xk9';
    const rejected = ['Your latest sample bill', 'sender@example.test', 'A sentence with words.', 'https://example.test/', fragment];
    const expired = randomUUID();
    const extras = rejected.flatMap((value) => ['source', 'ref', 'state'].map((field) => ({ ...invoice, [field]: value })));
    const message = { ...said, result: 'The key starts ' + fragment, raised: [...extras, { ...invoice, source: expired }, invoice] };
    await markDelivered(first.runId, 'event-1', at(61), message);
    await finishRun(first.runId, { ...done, ...message }, at(62));
    const run = await prisma.brickItemRun.findUniqueOrThrow({ where: { id: first.runId } });
    const saved = await prisma.brickCheckRecord.findMany({ where: { itemId } });
    expect(saved).toMatchObject([{ ...invoice, toldIndex: 1 }]);
    expect(run.result).toBe('[hidden]');
    await prisma.brickCheckRecord.create({ data: { botId, ownerId, itemId, ...invoice, ref: rejected[1] } });
    await prisma.brickItemRun.update({ where: { id: run.id }, data: { result: fragment } });
    const point = (await checkpointsOf([itemId])).get(itemId);
    const runId = randomUUID();
    const history = (await historiesOf([{ itemId, runId }])).get(runId)!;
    expect(history.lastMessage?.result).toBe('[hidden]');
    for (const text of [...rejected, expired]) expect(JSON.stringify({ run, saved, point, history })).not.toContain(text);
  });
});
