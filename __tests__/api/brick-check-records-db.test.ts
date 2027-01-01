/**
 * What a check has already raised ("tell once", step 2) against a real database: a check is handed the ids of what it raised and when it last
 * looked completely; told is kept only once its message was delivered; a changed state is a new version; a record never reaches another check;
 * it goes with the check. Synthetic ids only: no mail, no subjects. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/brick-check-records-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/brick-check-records', () => {
  const actual = jest.requireActual('@/lib/brick-check-records');
  return { ...actual, checkpointsOf: jest.fn(actual.checkpointsOf), recordTold: jest.fn(actual.recordTold) };
});
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { changeItem, claimDueRuns, createItem, deliveredSchema, finishRun, markDelivered, runReportSchema, type NewItemInput } from '@/lib/brick-items';
import * as recordsModule from '@/lib/brick-check-records';
import { MAX_HANDED_RECORDS, MAX_RECORDS_PER_CHECK, isRepeat, recordSeen, recordTold } from '@/lib/brick-check-records';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = new Date('2026-11-12T06:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

async function person(name: string) {
  const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  people.push(user.id);
  await prisma.userPreference.create({ data: { userId: user.id, key: 'timeZone', value: 'Asia/Kuwait' } });
  const { brick } = await ensureDefaultBrick(user.id);
  return { id: user.id, uuid: user.uuid, brickId: brick!.id };
}

async function inbox(who: { uuid: string; brickId: string }, kind: 'schedule' | 'watch' = 'schedule') {
  const input: NewItemInput = { userId: who.uuid, kind, words: 'Tell me what matters in my inbox', ...(kind === 'watch' ? { condition: 'Something needs me' } : {}), cadence: { type: 'every', minutes: 60 } };
  const made = await createItem(who.brickId, input, NOW);
  if (!made.ok) throw new Error(made.error);
  return made.item;
}

/** Hands the check's next run out at `when`. */
async function next(itemId: string, when: Date) {
  const claimed = (await claimDueRuns(when)).find((one) => one.itemId === itemId);
  if (!claimed) throw new Error('nothing was due');
  return claimed;
}

const told = (raised: Array<{ source: string; ref: string; state?: string }>) => ({ outcome: 'spoke' as const, result: 'Said it', raised });

run('what a check has already raised, in a real database', () => {
  // The claim polls every due check. A previous test's unreported runs must not join the next test's inbox.
  afterEach(async () => {
    await prisma.user.deleteMany({ where: { id: { in: people.splice(0) } } });
  });
  afterAll(() => prisma.$disconnect());

  it('hands the next run what the first one told, once its message was delivered, and when that run began looking', async () => {
    const sara = await person('sara');
    const item = await inbox(sara);
    const first = await next(item.id, at(HOUR + MIN));
    expect(first.checkpoint).toEqual({ lastCompleteAt: null, told: [] });

    await markDelivered(first.runId, 'event-1', at(HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-100', state: 'failed' }, { source: 'mail', ref: 'm-101' }]));
    const done = await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'spoke', result: 'Two things', complete: true, raised: [{ source: 'mail', ref: 'm-100', state: 'failed' }, { source: 'mail', ref: 'm-101' }] }, at(HOUR + 5 * MIN));
    expect(done).toMatchObject({ ok: true, applied: true });

    const second = await next(item.id, at(2 * HOUR + MIN));
    // From when the run began looking, not when it finished: a mail that came while it read is after this time
    expect(second.checkpoint?.lastCompleteAt).toBe(at(HOUR + MIN).toISOString());
    expect(second.checkpoint?.told).toHaveLength(2);
    const failed = second.checkpoint!.told.find((one) => one.ref === 'm-100')!;
    expect(failed).toMatchObject({ source: 'mail', state: 'failed', toldState: 'failed', toldAt: at(HOUR + 2 * MIN).toISOString() });
    expect(isRepeat(failed, 'failed')).toBe(true);
    // The same thing in a new state is not a repeat
    expect(isRepeat(failed, 'paid')).toBe(false);
  });

  it('what a message carried is told even when the run fails after it, and only what it carried: a later try that finds more does not tell those', async () => {
    const omar = await person('omar');
    const item = await inbox(omar);
    const first = await next(item.id, at(HOUR + MIN));
    await markDelivered(first.runId, 'event-1', at(HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-1', state: 'failed' }]));
    // The run fails after the send: m-1 was still told
    await finishRun(first.runId, { attempt: first.attempt, state: 'failed', error: 'Mail did not answer', raised: [{ source: 'mail', ref: 'm-1' }] }, at(HOUR + 3 * MIN));
    expect(await prisma.brickCheckRecord.findMany({ where: { itemId: item.id } })).toEqual([expect.objectContaining({ ref: 'm-1', toldState: 'failed' })]);

    // A try that sees a second thing the message never carried: seen, not told
    const second = await next(item.id, at(2 * HOUR + MIN));
    await markDelivered(second.runId, 'event-2', at(2 * HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-2', state: 'failed' }]));
    await finishRun(second.runId, { attempt: second.attempt, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-2', state: 'failed' }, { source: 'mail', ref: 'm-3', state: 'failed' }] }, at(2 * HOUR + 3 * MIN));
    const rows = await prisma.brickCheckRecord.findMany({ where: { itemId: item.id }, orderBy: { ref: 'asc' } });
    expect(rows.map((row) => [row.ref, row.toldAt !== null])).toEqual([['m-1', true], ['m-2', true], ['m-3', false]]);
  });

  it('the delivery mark stands on its own, and what the message carried is kept again by the run report if it could not be kept when the message went out', async () => {
    const yara = await person('yara');
    const item = await inbox(yara);
    const first = await next(item.id, at(HOUR + MIN));
    expect(await markDelivered(first.runId, 'event-1', at(HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-9', state: 'failed' }]))).toMatchObject({ ok: true, first: true });
    // Pretend keeping the records failed at the time
    await prisma.brickCheckRecord.deleteMany({ where: { itemId: item.id } });
    expect(await markDelivered(first.runId, 'event-1', at(HOUR + 2 * MIN))).toMatchObject({ ok: true, first: false });
    await finishRun(first.runId, { attempt: first.attempt, state: 'failed', error: 'Mail did not answer' }, at(HOUR + 3 * MIN));
    expect(await prisma.brickCheckRecord.findMany({ where: { itemId: item.id } })).toEqual([expect.objectContaining({ ref: 'm-9', toldState: 'failed', toldAt: at(HOUR + 2 * MIN) })]);
  });

  it('a delivery mark still stands when keeping what it carried fails: it keeps the event, and the run report keeps what it carried afterwards', async () => {
    const tessa = await person('tessa');
    const item = await inbox(tessa);
    const first = await next(item.id, at(HOUR + MIN));
    // Keeping the records fails this once (the database refuses it): the mark must still be written, or the message could be sent twice
    (recordsModule.recordTold as jest.Mock).mockRejectedValueOnce(new Error('could not keep'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await markDelivered(first.runId, 'event-9', at(HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-99', state: 'failed' }]))).toMatchObject({ ok: true, first: true });
    } finally {
      error.mockRestore();
    }
    expect(await prisma.brickItemRun.findUniqueOrThrow({ where: { id: first.runId } })).toMatchObject({ deliveredEventId: 'event-9' });
    expect(await prisma.brickCheckRecord.count({ where: { itemId: item.id } })).toBe(0);
    // The same mark again is not a first one, and the run's own report brings what the message carried back
    expect(await markDelivered(first.runId, 'event-9', at(HOUR + 2 * MIN))).toMatchObject({ ok: true, first: false });
    await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-99', state: 'failed' }] }, at(HOUR + 3 * MIN));
    expect(await prisma.brickCheckRecord.findMany({ where: { itemId: item.id } })).toEqual([expect.objectContaining({ ref: 'm-99', toldState: 'failed', toldAt: at(HOUR + 2 * MIN) })]);
  });

  it('a run that lapsed after its message went out still has told what the message carried, and an older fact never replaces a newer one', async () => {
    const zain = await person('zain');
    const item = await inbox(zain);
    const first = await next(item.id, at(HOUR + MIN));
    await markDelivered(first.runId, 'event-1', at(HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-7', state: 'failed' }]));
    await prisma.brickCheckRecord.deleteMany({ where: { itemId: item.id } });
    // The owner changes the check, then the run's lease runs out with no report: the sweep drops it, and keeps what it told
    expect(await changeItem(zain.brickId, item.id, { userId: zain.uuid, action: 'change', change: { words: 'Only my bank' } }, at(HOUR + 3 * MIN))).toMatchObject({ ok: true });
    await claimDueRuns(at(HOUR + 40 * MIN));
    expect((await prisma.brickItemRun.findUniqueOrThrow({ where: { id: first.runId } })).state).toBe('dropped');
    expect(await prisma.brickCheckRecord.findMany({ where: { itemId: item.id } })).toEqual([expect.objectContaining({ ref: 'm-7', toldState: 'failed', toldAt: at(HOUR + 2 * MIN) })]);

    // A delivery replayed late (an older run) never replaces what a newer run told and saw
    const scope = { id: first.runId, itemId: item.id, ownerId: zain.id, botId: zain.brickId };
    const m7 = { source: 'mail', ref: 'm-7' };
    await prisma.$transaction((tx) => recordTold(tx, scope, [{ ...m7, state: 'paid' }], at(3 * HOUR)));
    await prisma.$transaction((tx) => recordTold(tx, scope, [{ ...m7, state: 'failed' }], at(2 * HOUR)));
    await prisma.$transaction((tx) => recordSeen(tx, scope, [{ ...m7, state: 'failed' }], [], at(2 * HOUR + MIN)));
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId: item.id } })).toMatchObject({ state: 'paid', toldState: 'paid', toldAt: at(3 * HOUR), lastSeenAt: at(3 * HOUR), version: 2 });
    // The same facts again change nothing more
    await prisma.$transaction((tx) => recordTold(tx, scope, [{ ...m7, state: 'paid' }], at(3 * HOUR)));
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId: item.id } })).toMatchObject({ state: 'paid', version: 2 });
  });

  it('a run is complete only when it saw everything, the check was unchanged, and its message (if any) went out; a later incomplete run keeps the earlier time', async () => {
    const lina = await person('lina');
    const item = await inbox(lina);
    // Spoke but never delivered: not complete
    const first = await next(item.id, at(HOUR + MIN));
    await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'spoke', result: 'It tried', complete: true, raised: [{ source: 'mail', ref: 'm-200', state: 'failed' }] }, at(HOUR + 3 * MIN));
    const second = await next(item.id, at(2 * HOUR + MIN));
    expect(second.checkpoint?.lastCompleteAt).toBeNull();
    expect(second.checkpoint?.told).toEqual([expect.objectContaining({ ref: 'm-200', toldState: null, toldAt: null })]);
    expect(isRepeat(second.checkpoint!.told[0], 'failed')).toBe(false);

    // Quiet and complete: counts
    await finishRun(second.runId, { attempt: second.attempt, state: 'done', outcome: 'quiet', complete: true }, at(2 * HOUR + 3 * MIN));
    const third = await next(item.id, at(3 * HOUR + MIN));
    expect(third.checkpoint?.lastCompleteAt).toBe(at(2 * HOUR + MIN).toISOString());
    // An incomplete run after it changes nothing
    await finishRun(third.runId, { attempt: third.attempt, state: 'done', outcome: 'quiet' }, at(3 * HOUR + 3 * MIN));
    const fourth = await next(item.id, at(4 * HOUR + MIN));
    expect(fourth.checkpoint?.lastCompleteAt).toBe(at(2 * HOUR + MIN).toISOString());

    // The owner changed the check while the run looked: it is not the check's last complete look
    expect(await changeItem(lina.brickId, item.id, { userId: lina.uuid, action: 'change', change: { words: 'Only mail from my bank' } }, at(4 * HOUR + 2 * MIN))).toMatchObject({ ok: true });
    await finishRun(fourth.runId, { attempt: fourth.attempt, state: 'done', outcome: 'quiet', complete: true }, at(4 * HOUR + 3 * MIN));
    const fifth = await next(item.id, at(5 * HOUR + MIN));
    expect(fifth.checkpoint?.lastCompleteAt).toBe(at(2 * HOUR + MIN).toISOString());
  });

  it('a changed state is a new version and told again once delivered; what a run left out stays on the list', async () => {
    const rana = await person('rana');
    const item = await inbox(rana);
    const first = await next(item.id, at(HOUR + MIN));
    await markDelivered(first.runId, 'event-a', at(HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-300', state: 'failed' }]));
    await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-300', state: 'failed' }] }, at(HOUR + 3 * MIN));
    const second = await next(item.id, at(2 * HOUR + MIN));
    // Saw it again and left it out: seen again now, told as before
    await finishRun(second.runId, { attempt: second.attempt, state: 'done', outcome: 'quiet', complete: true, held: [{ source: 'mail', ref: 'm-300', state: 'failed' }] }, at(2 * HOUR + 3 * MIN));
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId: item.id } })).toMatchObject({ lastSeenAt: at(2 * HOUR + 3 * MIN), toldState: 'failed', version: 1 });

    const third = await next(item.id, at(3 * HOUR + MIN));
    await markDelivered(third.runId, 'event-b', at(3 * HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-300', state: 'paid' }]));
    await finishRun(third.runId, { attempt: third.attempt, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-300', state: 'paid' }] }, at(3 * HOUR + 3 * MIN));
    expect(await prisma.brickCheckRecord.findMany({ where: { itemId: item.id } })).toEqual([expect.objectContaining({ ref: 'm-300', state: 'paid', toldState: 'paid', version: 2 })]);
  });

  it('a thing left out as already told is seen again only by a look that is not older, and the state it names is the latest seen', async () => {
    const lena = await person('lena');
    const item = await inbox(lena);
    const first = await next(item.id, at(HOUR + MIN));
    const scope = { id: first.runId, itemId: item.id, ownerId: lena.id, botId: lena.brickId };
    const m = { source: 'mail', ref: 'm-410' };
    await prisma.$transaction((tx) => recordTold(tx, scope, [{ ...m, state: 'failed' }], at(HOUR + 2 * MIN)));
    // A newer look kept 3 h; a held write that took its time before it got the lock is older and must not move it back
    await prisma.$transaction((tx) => recordSeen(tx, scope, [], [{ ...m, state: 'failed' }], at(3 * HOUR)));
    await prisma.$transaction((tx) => recordSeen(tx, scope, [], [{ ...m, state: 'failed' }], at(2 * HOUR)));
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId: item.id } })).toMatchObject({ lastSeenAt: at(3 * HOUR), state: 'failed', version: 1 });

    // Told as failed, then seen as paid and not told (a new version), then seen as failed again and left out: failed is what was seen last
    await prisma.$transaction((tx) => recordSeen(tx, scope, [{ ...m, state: 'paid' }], [], at(4 * HOUR)));
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId: item.id } })).toMatchObject({ state: 'paid', toldState: 'failed', version: 2 });
    await prisma.$transaction((tx) => recordSeen(tx, scope, [], [{ ...m, state: 'failed' }], at(5 * HOUR)));
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId: item.id } })).toMatchObject({ state: 'failed', toldState: 'failed', toldAt: at(HOUR + 2 * MIN), lastSeenAt: at(5 * HOUR), version: 3 });
    // The same again changes no version, and an older look changes nothing
    await prisma.$transaction((tx) => recordSeen(tx, scope, [], [{ ...m, state: 'failed' }], at(6 * HOUR)));
    await prisma.$transaction((tx) => recordSeen(tx, scope, [], [{ ...m, state: 'paid' }], at(MIN)));
    expect(await prisma.brickCheckRecord.findFirstOrThrow({ where: { itemId: item.id } })).toMatchObject({ state: 'failed', lastSeenAt: at(6 * HOUR), version: 3 });
  });

  it('is scoped to the one check: another check of the same person, and another person, are handed none of it', async () => {
    const hadi = await person('hadi');
    const dana = await person('dana');
    const mine = await inbox(hadi);
    const sibling = await inbox(hadi, 'watch');
    const theirs = await inbox(dana);
    const claimed = await claimDueRuns(at(HOUR + MIN));
    const get = (id: string) => claimed.find((one) => one.itemId === id)!;
    await markDelivered(get(mine.id).runId, 'event-m', at(HOUR + 2 * MIN), told([{ source: 'mail', ref: 'm-400', state: 'failed' }]));
    await finishRun(get(mine.id).runId, { attempt: 1, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-400', state: 'failed' }] }, at(HOUR + 3 * MIN));
    await finishRun(get(sibling.id).runId, { attempt: 1, state: 'done', outcome: 'quiet', complete: true }, at(HOUR + 3 * MIN));
    await finishRun(get(theirs.id).runId, { attempt: 1, state: 'done', outcome: 'quiet', complete: true }, at(HOUR + 3 * MIN));
    const again = await claimDueRuns(at(2 * HOUR + MIN));
    const seen = (id: string) => again.find((one) => one.itemId === id)!.checkpoint!;
    expect(seen(mine.id).told).toHaveLength(1);
    expect(seen(sibling.id).told).toEqual([]);
    expect(seen(theirs.id).told).toEqual([]);
  });

  it('keeps ids only: what is not an id is left out and the report stands; and the bounds hold exactly, with the oldest going', async () => {
    const eli = await person('eli');
    const item = await inbox(eli);
    const first = await next(item.id, at(HOUR + MIN));
    // A thing that is not an id is left out and the rest of the report stands: a report (above all the delivery mark) is never refused for what it listed
    const read = (raised: unknown) => {
      const parsed = runReportSchema.safeParse({ state: 'done', attempt: 1, raised });
      return parsed.success ? (parsed.data.raised ?? []).map((one) => one.ref) : null;
    };
    expect(read(Array.from({ length: MAX_HANDED_RECORDS + 5 }, (_, i) => ({ source: 'mail', ref: `r-${i}` })))).toHaveLength(MAX_HANDED_RECORDS);
    expect(read([{ source: 'Mail Box', ref: 'x' }, { source: 'mail', ref: 'ok-1' }])).toEqual(['ok-1']);
    expect(read([{ source: 'mail', ref: 'x', subject: 'Your key was exposed' }, { source: 'mail', ref: 'ok-2' }])).toEqual(['ok-2']);
    expect(read([{ source: 'mail', ref: 'Re: Your test results are overdue' }, { source: 'mail', ref: 'ok-3' }])).toEqual(['ok-3']);
    expect(read([{ source: 'mail', ref: 'https://mail.example/u/0/#inbox/abc' }])).toEqual([]);
    expect(read([{ source: 'mail', ref: '<CAF3=abc+def@mail.example.com>' }])).toEqual(['<CAF3=abc+def@mail.example.com>']);
    // The delivery mark with a bad id still goes through
    expect(deliveredSchema.safeParse({ eventId: 'e-1', report: { outcome: 'spoke', result: 'Said it', raised: [{ source: 'mail', ref: 'has spaces' }, { source: 'mail', ref: 'm-1' }] } })).toMatchObject({ success: true, data: { report: { raised: [{ ref: 'm-1' }] } } });

    const rounds = Math.ceil((MAX_RECORDS_PER_CHECK + 20) / MAX_HANDED_RECORDS);
    for (let round = 0; round < rounds; round++) {
      const current = round === 0 ? first : await next(item.id, at((round + 2) * HOUR + MIN));
      await finishRun(current.runId, { attempt: 1, state: 'done', outcome: 'quiet', complete: true, raised: Array.from({ length: MAX_HANDED_RECORDS }, (_, i) => ({ source: 'mail', ref: `r-${round}-${i}` })) }, at((round + 2) * HOUR + 3 * MIN));
    }
    const kept = await prisma.brickCheckRecord.findMany({ where: { itemId: item.id } });
    expect(kept).toHaveLength(MAX_RECORDS_PER_CHECK);
    // The first round went, the last stayed
    expect(kept.some((row) => row.ref.startsWith('r-0-'))).toBe(false);
    expect(kept.some((row) => row.ref.startsWith(`r-${rounds - 1}-`))).toBe(true);
    // What is handed is the newest batch, not just fifty of them
    const handed = (await next(item.id, at(40 * HOUR))).checkpoint!.told;
    expect(handed).toHaveLength(MAX_HANDED_RECORDS);
    expect(handed.every((one) => one.ref.startsWith(`r-${rounds - 1}-`))).toBe(true);
  });

  it('goes with the check, with the Brick and with the person', async () => {
    const noor = await person('noor');
    const one = await inbox(noor);
    const two = await inbox(noor, 'watch');
    const claimed = await claimDueRuns(at(HOUR + MIN));
    for (const item of [one, two]) {
      const handed = claimed.find((row) => row.itemId === item.id)!;
      await markDelivered(handed.runId, `event-${item.id}`, at(HOUR + 2 * MIN), told([{ source: 'mail', ref: `m-${item.id}`, state: 'failed' }]));
    }
    expect(await prisma.brickCheckRecord.count({ where: { ownerId: noor.id } })).toBe(2);
    await prisma.brickItem.delete({ where: { id: one.id } });
    expect(await prisma.brickCheckRecord.count({ where: { ownerId: noor.id } })).toBe(1);
    await prisma.user.delete({ where: { id: noor.id } });
    expect(await prisma.brickCheckRecord.count({ where: { itemId: two.id } })).toBe(0);
  });

  it('still hands a claimed run out when its records cannot be read (it runs without them)', async () => {
    const lina = await person('fallback');
    const item = await inbox(lina);
    jest.mocked(recordsModule.checkpointsOf).mockRejectedValueOnce(new Error('database is busy'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handed = await next(item.id, at(HOUR + MIN));
      expect(handed.checkpoint).toBeNull();
      expect(await prisma.brickItemRun.findUnique({ where: { id: handed.runId }, select: { state: true } })).toEqual({ state: 'claimed' });
    } finally {
      quiet.mockRestore();
    }
  });
});
