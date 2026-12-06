/**
 * What a check has already raised ("tell once", step 2) against a real database: a check is handed the ids of what it raised and when it last
 * looked completely; told is kept only once its message was delivered; a changed state is a new version; a record never reaches another check;
 * it goes with the check. Synthetic ids only: no mail, no subjects. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/brick-check-records-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { claimDueRuns, createItem, finishRun, markDelivered, runReportSchema, type NewItemInput } from '@/lib/brick-items';
import { MAX_HANDED_RECORDS, MAX_RECORDS_PER_CHECK, isRepeat } from '@/lib/brick-check-records';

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

run('what a check has already raised, in a real database', () => {
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('hands the next run what the first one told, only once its message was delivered, and when it last looked completely', async () => {
    const sara = await person('sara');
    const item = await inbox(sara);
    const first = await next(item.id, at(HOUR + MIN));
    expect(first.checkpoint).toEqual({ lastCompleteAt: null, told: [] });

    await markDelivered(first.runId, 'event-1', at(HOUR + 2 * MIN));
    const done = await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'spoke', result: 'Two things', complete: true, raised: [{ source: 'mail', ref: 'm-100', state: 'failed' }, { source: 'mail', ref: 'm-101', state: 'seen' }] }, at(HOUR + 3 * MIN));
    expect(done).toMatchObject({ ok: true, applied: true });

    const second = await next(item.id, at(2 * HOUR + MIN));
    expect(second.checkpoint?.lastCompleteAt).toBe(at(HOUR + 3 * MIN).toISOString());
    expect(second.checkpoint?.told).toHaveLength(2);
    const failed = second.checkpoint!.told.find((one) => one.ref === 'm-100')!;
    expect(failed).toMatchObject({ source: 'mail', state: 'failed', toldState: 'failed' });
    expect(failed.toldAt).toBe(at(HOUR + 2 * MIN).toISOString());
    expect(isRepeat({ ...failed }, 'failed')).toBe(true);
    // The same thing in a new state is not a repeat
    expect(isRepeat({ ...failed }, 'paid')).toBe(false);
  });

  it('a run that finished without its message being delivered told nobody, and a run that was not complete does not move the look-from time', async () => {
    const omar = await person('omar');
    const item = await inbox(omar);
    const first = await next(item.id, at(HOUR + MIN));
    // No markDelivered: the message never went out
    await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'spoke', result: 'It tried', raised: [{ source: 'mail', ref: 'm-200', state: 'failed' }] }, at(HOUR + 3 * MIN));
    const second = await next(item.id, at(2 * HOUR + MIN));
    expect(second.checkpoint?.lastCompleteAt).toBeNull();
    expect(second.checkpoint?.told).toEqual([expect.objectContaining({ ref: 'm-200', state: 'failed', toldState: null, toldAt: null })]);
    expect(isRepeat(second.checkpoint!.told[0], 'failed')).toBe(false);
  });

  it('a failed run raised nothing, and a changed state is a new version and told again once delivered', async () => {
    const lina = await person('lina');
    const item = await inbox(lina);
    const first = await next(item.id, at(HOUR + MIN));
    await finishRun(first.runId, { attempt: first.attempt, state: 'failed', error: 'Mail did not answer', raised: [{ source: 'mail', ref: 'm-300' }] }, at(HOUR + 3 * MIN));
    expect(await prisma.brickCheckRecord.count({ where: { itemId: item.id } })).toBe(0);

    const second = await next(item.id, at(2 * HOUR + MIN));
    await markDelivered(second.runId, 'event-a', at(2 * HOUR + 2 * MIN));
    await finishRun(second.runId, { attempt: second.attempt, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-300', state: 'failed' }] }, at(2 * HOUR + 3 * MIN));
    const third = await next(item.id, at(3 * HOUR + MIN));
    await markDelivered(third.runId, 'event-b', at(3 * HOUR + 2 * MIN));
    await finishRun(third.runId, { attempt: third.attempt, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-300', state: 'paid' }] }, at(3 * HOUR + 3 * MIN));
    expect(await prisma.brickCheckRecord.findMany({ where: { itemId: item.id } })).toEqual([expect.objectContaining({ ref: 'm-300', state: 'paid', toldState: 'paid', version: 2 })]);
  });

  it('is scoped to the one check: another check of the same person, and another person, are handed none of it', async () => {
    const hadi = await person('hadi');
    const rana = await person('rana');
    const mine = await inbox(hadi);
    const sibling = await inbox(hadi, 'watch');
    const theirs = await inbox(rana);
    const claimed = await claimDueRuns(at(HOUR + MIN));
    const get = (id: string) => claimed.find((one) => one.itemId === id)!;
    await markDelivered(get(mine.id).runId, 'event-m', at(HOUR + 2 * MIN));
    await finishRun(get(mine.id).runId, { attempt: 1, state: 'done', outcome: 'spoke', complete: true, raised: [{ source: 'mail', ref: 'm-400', state: 'failed' }] }, at(HOUR + 3 * MIN));
    await finishRun(get(sibling.id).runId, { attempt: 1, state: 'done', outcome: 'quiet', complete: true }, at(HOUR + 3 * MIN));
    await finishRun(get(theirs.id).runId, { attempt: 1, state: 'done', outcome: 'quiet', complete: true }, at(HOUR + 3 * MIN));
    const again = await claimDueRuns(at(2 * HOUR + MIN));
    const seen = (id: string) => again.find((one) => one.itemId === id)!.checkpoint!;
    expect(seen(mine.id).told).toHaveLength(1);
    expect(seen(sibling.id).told).toEqual([]);
    expect(seen(theirs.id).told).toEqual([]);
  });

  it('goes with the check, and the bounds hold', async () => {
    const dana = await person('dana');
    const item = await inbox(dana);
    const first = await next(item.id, at(HOUR + MIN));
    // A report holds at most what a check is handed
    expect(runReportSchema.safeParse({ state: 'done', attempt: 1, raised: Array.from({ length: MAX_HANDED_RECORDS + 1 }, (_, i) => ({ source: 'mail', ref: `r-${i}` })) }).success).toBe(false);
    // Opaque ids only: a source is a plain word and nothing else is accepted in a raised thing
    expect(runReportSchema.safeParse({ state: 'done', attempt: 1, raised: [{ source: 'Mail Box', ref: 'x' }] }).success).toBe(false);
    expect(runReportSchema.safeParse({ state: 'done', attempt: 1, raised: [{ source: 'mail', ref: 'x', subject: 'Your key was exposed' }] }).success).toBe(false);

    // More runs than the bound keep the most recently seen
    for (let round = 0; round < Math.ceil((MAX_RECORDS_PER_CHECK + 20) / MAX_HANDED_RECORDS); round++) {
      const current = round === 0 ? first : await next(item.id, at((round + 2) * HOUR + MIN));
      await finishRun(current.runId, { attempt: 1, state: 'done', outcome: 'quiet', complete: true, raised: Array.from({ length: MAX_HANDED_RECORDS }, (_, i) => ({ source: 'mail', ref: `r-${round}-${i}` })) }, at((round + 2) * HOUR + 3 * MIN));
    }
    expect(await prisma.brickCheckRecord.count({ where: { itemId: item.id } })).toBeLessThanOrEqual(MAX_RECORDS_PER_CHECK);
    const handed = (await next(item.id, at(40 * HOUR))).checkpoint!;
    expect(handed.told.length).toBeLessThanOrEqual(MAX_HANDED_RECORDS);

    await prisma.brickItem.delete({ where: { id: item.id } });
    expect(await prisma.brickCheckRecord.count({ where: { itemId: item.id } })).toBe(0);
  });
});
