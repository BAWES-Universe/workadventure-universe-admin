/**
 * Goals and checks may use the computer, against a real database with the PRETEND computer provider: only with the owner's yes for that
 * goal, only inside the share of the month goals get, a due check waits while the owner has control, its answer comes back to the check,
 * and "most of this month's computer time is used" is said once a month. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a
 * migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/goal-computer-db.test.ts --runInBand
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { changeItem, claimDueRuns, createItem } from '@/lib/brick-items';
import { allowComputerFromScreen, didByBrick } from '@/lib/brick-item-screens';
import { saveServerLimits } from '@/lib/bot-limits';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { finishJob, giveComputer, NOT_AGREED_WORDS, renewJob, startJob } from '@/lib/computer';
import { keepReportTold, reportsToTell } from '@/lib/computer-report';
import { checkResultOf, keepRunAnswer } from '@/lib/computer-run-answer';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date('2026-11-15T12:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const people: string[] = [];
let made = 0;
const env = process.env.COMPUTER_PROVIDER;

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  await prisma.userPreference.create({ data: { userId: user.id, key: 'timeZone', value: 'Asia/Kuwait' } });
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  expect((await giveComputer(brick.id, user.id)).ok).toBe(true);
  return { id: user.id, uuid: user.uuid, brickId: brick.id };
}

async function goal(who: { uuid: string; brickId: string }) {
  const made = await createItem(who.brickId, { userId: who.uuid, kind: 'goal', words: 'Watch flight prices', outcome: 'Booked', cadence: { type: 'every', minutes: 60 } }, NOW);
  if (!made.ok) throw new Error(made.error);
  return made.item.id;
}

const claimed = async (itemId: string, at: Date) => (await claimDueRuns(at)).find((one) => one.itemId === itemId);

/** Computer time already on the books for a job, as money of the person's month. */
async function used(who: { id: string; brickId: string }, jobId: string, micros: number) {
  await prisma.meterEvent.create({
    data: { eventId: `used-${randomUUID()}`, kind: 'computer_time', pool: 'computer', occurredAt: NOW, personKey: `person:${who.id}`, personId: who.id, botId: who.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId, quantity: BigInt(1), unit: 'second', costMicros: BigInt(micros), basis: 'measured' } as never,
  });
}

run('goals and the computer', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
  });
  beforeEach(async () => {
    setComputerProviderForTests(new FakeComputerProvider());
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
    await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
  });
  afterAll(async () => {
    const bots = (await prisma.bot.findMany({ where: { ownerId: { in: people } }, select: { id: true } })).map((bot) => bot.id);
    await prisma.meterReservation.deleteMany({ where: { botId: { in: bots } } });
    await prisma.meterEvent.deleteMany({ where: { botId: { in: bots } } });
    await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
    await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('starts a check’s job only with the owner’s yes for that goal, and a changed goal asks again', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    const first = (await claimed(itemId, minutes(61)))!;
    expect(first.computer).toBe('not_agreed');
    expect(await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(61))).toEqual({ ok: false, reason: 'not_agreed' });
    expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);

    // Someone else cannot say yes for it
    const omar = await person('omar');
    expect((await allowComputerFromScreen(omar.id, sara.brickId, itemId, true)).ok).toBe(false);
    expect((await allowComputerFromScreen(sara.id, sara.brickId, itemId, true)).ok).toBe(true);
    const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(62));
    expect(started.ok && started.job.status).toBe('running');

    // Asking for something else is not what was agreed to
    expect((await changeItem(sara.brickId, itemId, { userId: sara.uuid, action: 'change', change: { words: 'Buy the flight' } }, minutes(63))).ok).toBe(true);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).computer).toBe(false);
    // and the job that yes started stops at its next renewal
    const jobId = started.ok ? started.job.id : '';
    expect(await renewJob(jobId, minutes(64))).toMatchObject({ ok: false, reason: 'rule', words: NOT_AGREED_WORDS });
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('stopped');
  });

  it('keeps goals to their own share of the month, and leaves the rest for what the person asks', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await allowComputerFromScreen(sara.id, sara.brickId, itemId, true);
    const first = (await claimed(itemId, minutes(61)))!;
    const before = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Earlier', status: 'done', endedAt: NOW, endedBy: null, endToldAt: NOW, runId: randomUUID() } as never });
    await saveServerLimits({ bricks: { goalsComputerShare: 30 } }, 'admin');
    await used(sara, before.id, 310_000);
    expect(await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(62))).toEqual({ ok: false, reason: 'goals_time' });
    // A job the person asked for in chat is not held to the goals' share
    const asked = await startJob({ botId: sara.brickId, personId: sara.id, title: 'For me' }, minutes(62));
    expect(asked.ok && asked.job.status).toBe('running');
    // More share, and the goal may
    await saveServerLimits({ bricks: { goalsComputerShare: 50 } }, 'admin');
    expect((await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(63))).ok).toBe(true);
  });

  it('lets a check the goal sets for itself follow the goal’s yes, and takes it back with the goal’s', async () => {
    const amal = await person('amal');
    const goalId = await goal(amal);
    const computerOf = async (id: string) => (await prisma.brickItem.findUniqueOrThrow({ where: { id } })).computer;
    const check = async (words: string) => {
      const made = await createItem(amal.brickId, { userId: amal.uuid, kind: 'watch', words, condition: 'Under 100', parentId: goalId, cadence: { type: 'every', minutes: 60 } }, NOW);
      if (!made.ok) throw new Error(made.error);
      return made.item.id;
    };
    const early = await check('Flights');
    expect(await computerOf(early)).toBe(false);
    expect((await allowComputerFromScreen(amal.id, amal.brickId, goalId, true)).ok).toBe(true);
    const later = await check('Hotels');
    expect(await computerOf(early)).toBe(true);
    expect(await computerOf(later)).toBe(true);
    // The Brick rewording its own check keeps the yes; new words for the goal take it back from all of them
    expect((await changeItem(amal.brickId, early, { userId: amal.uuid, action: 'change', change: { words: 'Cheap flights' } }, NOW)).ok).toBe(true);
    expect(await computerOf(early)).toBe(true);
    expect((await changeItem(amal.brickId, goalId, { userId: amal.uuid, action: 'change', change: { words: 'Watch train prices' } }, NOW)).ok).toBe(true);
    for (const id of [goalId, early, later]) expect(await computerOf(id)).toBe(false);
  });

  it('holds a due check while the owner has control of the computer, and says it waited', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await allowComputerFromScreen(sara.id, sara.brickId, itemId, true);
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'human_ready' } });
    expect(await claimed(itemId, minutes(61))).toBeUndefined();
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).computerWaitSince).toEqual(minutes(61));
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'agent' } });
    const ran = (await claimed(itemId, minutes(67)))!;
    expect(ran.waitedComputer).toBe(true);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).computerWaitSince).toBeNull();
    await prisma.brickItemRun.update({ where: { id: ran.runId }, data: { state: 'done', result: 'Checked' } });
    const did = await didByBrick(sara.id, sara.brickId);
    expect(did.runs.find((one) => one.itemId === itemId)?.waitedComputer).toBe(true);
  });

  it('does not hold a goal that was never allowed the computer', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'human_ready' } });
    expect((await claimed(itemId, minutes(61)))?.waitedComputer).toBe(false);
  });

  it('gives the job’s answer to the check that started it, without the worker’s markers', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await allowComputerFromScreen(sara.id, sara.brickId, itemId, true);
    const first = (await claimed(itemId, minutes(61)))!;
    const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(61));
    const jobId = started.ok ? started.job.id : '';
    expect((await checkResultOf(jobId)).run).toEqual({ over: false, endedBy: null, answer: null });
    await keepRunAnswer(jobId, 'KWD 96 on Pegasus. [[done]]');
    await finishJob(jobId, 'done', minutes(63));
    expect((await checkResultOf(jobId)).run).toMatchObject({ over: true, answer: 'KWD 96 on Pegasus.' });
    // A job asked for in chat keeps no answer for anyone
    const asked = await startJob({ botId: sara.brickId, personId: sara.id, title: 'For me' }, minutes(64));
    const askedId = asked.ok ? asked.job.id : '';
    await keepRunAnswer(askedId, 'private');
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: askedId } })).runAnswer).toBeNull();
  });

  it('says most of the month’s computer time is used once a month, only when the setting asks for it', async () => {
    const sara = await person('sara');
    const finished = async (at: number) => {
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Chart' }, minutes(at));
      const jobId = started.ok ? started.job.id : '';
      await finishJob(jobId, 'done', minutes(at + 1));
      return jobId;
    };
    const mine = async (jobId: string, at: number) => (await reportsToTell(200, minutes(at))).find((one) => one.jobId === jobId);
    const first = await finished(1);
    await used(sara, first, 900_000);
    // Where it starts: never
    expect((await mine(first, 20))?.timeWarning).toBeUndefined();
    await saveServerLimits({ bricks: { computerWarnPercent: 85 } }, 'admin');
    expect((await mine(first, 21))?.timeWarning).toBe(true);
    // Offered again with the same report until it is confirmed told
    expect((await mine(first, 22))?.timeWarning).toBe(true);
    await keepReportTold(first, 'done', null, { delivered: true }, minutes(23));
    const second = await finished(30);
    expect((await mine(second, 50))?.timeWarning).toBeUndefined();
  });
});
