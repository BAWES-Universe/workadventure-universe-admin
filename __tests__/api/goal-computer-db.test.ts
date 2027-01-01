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
// The real functions, wrapped so one test can put a check's finish between the two
jest.mock('@/lib/computer-run-answer', () => {
  const actual = jest.requireActual('@/lib/computer-run-answer');
  return { ...actual, markCheckTold: jest.fn(actual.markCheckTold), runsHoldingReports: jest.fn(actual.runsHoldingReports) };
});

jest.mock('@/lib/computer-goal-share', () => {
  const actual = jest.requireActual('@/lib/computer-goal-share');
  return { ...actual, runMayUseComputer: jest.fn(actual.runMayUseComputer) };
});

import { prisma } from '@/lib/db';
import { runMayUseComputer } from '@/lib/computer-goal-share';
import { createBrick } from '@/lib/brick-create';
import { changeItem, claimDueRuns, createItem, finishRun, markDelivered } from '@/lib/brick-items';
import { allowComputerFromScreen, didByBrick } from '@/lib/brick-item-screens';
import { memberUsage } from '@/lib/meter-usage';
import { requestExtraUsage } from '@/lib/meter-ask';
import { jobsNow } from '@/lib/computer-jobs-now';
import { saveServerLimits } from '@/lib/bot-limits';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { finishJob, finishJobUnder, giveComputer, renewJob, startJob } from '@/lib/computer';
import { GOAL_STOP_WORDS } from '@/lib/computer-values';
import { keepReportTold, reportsToTell } from '@/lib/computer-report';
import { checkResultOf, markCheckTold, runAnswerText, runsHoldingReports } from '@/lib/computer-run-answer';
import { goalsHaveComputerTime } from '@/lib/computer-goal-share';
import { recordGrant } from '@/lib/meter-grants';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
/** A runner's finish that carries what the computer answered. */
const finishWithAnswer = (jobId: string, at: number, answer: string, epoch?: number) => finishJobUnder(jobId, null, 'done', minutes(at), null, null, null, null, epoch, undefined, answer);
const NOW = new Date('2026-11-15T12:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
/** The read of a job by the check that started it. */
const readAs = async (jobId: string, at: Date) => checkResultOf(jobId, (await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).runId, at);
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

/** The owner's tap, on the item as it stands now. */
async function allow(ownerId: string, brickId: string, itemId: string, allowed: boolean) {
  const item = await prisma.brickItem.findUnique({ where: { id: itemId }, select: { revision: true } });
  return allowComputerFromScreen(ownerId, brickId, itemId, allowed, item?.revision);
}

/** A goal that may use the computer, its check claimed and that check's job running. */
async function checkJob(name: string) {
  const who = await person(name);
  const itemId = await goal(who);
  await allow(who.id, who.brickId, itemId, true);
  const first = (await claimed(itemId, minutes(61)))!;
  const started = await startJob({ botId: who.brickId, personId: who.id, title: 'Prices', runId: first.runId }, minutes(61));
  if (!started.ok) throw new Error(started.reason);
  return { who, itemId, runId: first.runId, jobId: started.job.id };
}

const claimed = async (itemId: string, at: Date) => (await claimDueRuns(at)).find((one) => one.itemId === itemId);

/** Computer time already on the books for a job, as money of the person's month. */
async function used(who: { id: string; brickId: string }, jobId: string, micros: number, at: Date = NOW) {
  await prisma.meterEvent.create({
    data: { eventId: `used-${randomUUID()}`, kind: 'computer_time', pool: 'computer', occurredAt: at, personKey: `person:${who.id}`, personId: who.id, botId: who.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId, quantity: BigInt(1), unit: 'second', costMicros: BigInt(micros), basis: 'measured' } as never,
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
    expect((await allow(omar.id, sara.brickId, itemId, true)).ok).toBe(false);
    expect((await allow(sara.id, sara.brickId, itemId, true)).ok).toBe(true);
    const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(62));
    expect(started.ok && started.job.status).toBe('running');

    // Asking for something else is not what was agreed to
    expect((await changeItem(sara.brickId, itemId, { userId: sara.uuid, action: 'change', change: { words: 'Buy the flight' } }, minutes(63))).ok).toBe(true);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).computer).toBe(false);
    // and the job that yes started stops at its next renewal
    const jobId = started.ok ? started.job.id : '';
    expect(await renewJob(jobId, minutes(64))).toMatchObject({ ok: false, reason: 'rule', words: GOAL_STOP_WORDS.not_agreed });
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('stopped');
  });

  it('keeps goals to their own share of the month, and leaves the rest for what the person asks', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await allow(sara.id, sara.brickId, itemId, true);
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

  it('stops a goal’s job in line rather than starting it once goals have used their share', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await allow(sara.id, sara.brickId, itemId, true);
    const first = (await claimed(itemId, minutes(61)))!;
    await saveServerLimits({ bricks: { goalsComputerShare: 30 } }, 'admin');
    const asked = await startJob({ botId: sara.brickId, personId: sara.id, title: 'For me' }, minutes(62));
    const askedId = asked.ok ? asked.job.id : '';
    const inLine = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(62));
    const inLineId = inLine.ok ? inLine.job.id : '';
    expect(inLine.ok && inLine.job.status).toBe('queued');
    // Other goal work takes the share while it waits
    const before = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Earlier', status: 'done', endedAt: NOW, endedBy: null, endToldAt: NOW, runId: randomUUID() } as never });
    await used(sara, before.id, 310_000);
    await finishJob(askedId, 'done', minutes(63));
    expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: inLineId } })).toMatchObject({ status: 'stopped', endedBy: 'rule', endNote: GOAL_STOP_WORDS.goals_time, startedAt: null });
    // The same run asking again hears the goal's own stop, not a rule the person never said, and its one job is kept
    expect(await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(64))).toEqual({ ok: false, reason: 'goals_time' });
    expect(await prisma.computerJob.count({ where: { id: inLineId } })).toBe(1);
  });

  it('leaves a job running when its person takes the computer while the goal is being looked at', async () => {
    const { jobId } = await checkJob('huda');
    jest.mocked(runMayUseComputer).mockImplementationOnce(async () => {
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', waitingFor: 'answer', control: 'person', controlGeneration: { increment: 1 } } });
      return 'goals_time';
    });
    expect(await renewJob(jobId, minutes(62))).not.toMatchObject({ reason: 'rule' });
    expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: 'waiting', control: 'person', endedBy: null, endNote: null });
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
    expect((await allow(amal.id, amal.brickId, goalId, true)).ok).toBe(true);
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
    await allow(sara.id, sara.brickId, itemId, true);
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
    await allow(sara.id, sara.brickId, itemId, true);
    const first = (await claimed(itemId, minutes(61)))!;
    const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(61));
    const jobId = started.ok ? started.job.id : '';
    expect((await readAs(jobId, minutes(62))).run).toEqual({ over: false, endedBy: null, answer: null });
    // A worker that does not own the job ends nothing and leaves no answer
    expect(await finishWithAnswer(jobId, 63, 'Someone else’s words', 7)).toMatchObject({ stale: true });
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).runAnswer).toBeNull();
    await finishWithAnswer(jobId, 63, 'KWD 96 on Pegasus. [[done]]');
    // Only for the run that started it
    expect(await checkResultOf(jobId, 'another-run', minutes(63))).toEqual({});
    expect(await checkResultOf(jobId, null, minutes(63))).toEqual({});
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).checkReadAt).toBeNull();
    expect((await readAs(jobId, minutes(63))).run).toMatchObject({ over: true, answer: 'KWD 96 on Pegasus.' });
    // A job asked for in chat keeps no answer for anyone
    const asked = await startJob({ botId: sara.brickId, personId: sara.id, title: 'For me' }, minutes(64));
    const askedId = asked.ok ? asked.job.id : '';
    await finishWithAnswer(askedId, 65, 'private');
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
    const mine = async (jobId: string, at: number) => (await reportsToTell(200, minutes(at), { accepts: ['time_warning'] })).find((one) => one.jobId === jobId);
    const first = await finished(1);
    await used(sara, first, 900_000);
    // Where it starts: never
    expect((await mine(first, 20))?.timeWarning).toBeUndefined();
    await saveServerLimits({ bricks: { computerWarnPercent: 85 } }, 'admin');
    expect((await mine(first, 21))?.timeWarning).toBe(true);
    // Offered again with the same report until it is confirmed told
    expect((await mine(first, 22))?.timeWarning).toBe(true);
    await keepReportTold(first, 'done', null, { delivered: true, warned: true }, minutes(23));
    const second = await finished(30);
    expect((await mine(second, 50))?.timeWarning).toBeUndefined();
    // The same confirmation again, and another job: still once this month
    await keepReportTold(first, 'done', null, { delivered: true, warned: true }, minutes(51));
    expect((await mine(await finished(52), 60))?.timeWarning).toBeUndefined();
  });

  it('leaves a new month’s line to a job that ended in it, not to a repeat of last month’s message', async () => {
    const sara = await person('sara-month');
    const nextMonth = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 60_000);
    const finished = async (at: Date) => {
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Chart' }, at);
      const jobId = started.ok ? started.job.id : '';
      await finishJob(jobId, 'done', new Date(at.getTime() + 60_000));
      return jobId;
    };
    const mine = async (jobId: string, at: Date) => (await reportsToTell(200, at, { accepts: ['time_warning'] })).find((one) => one.jobId === jobId);
    await saveServerLimits({ bricks: { computerWarnPercent: 85 } }, 'admin');
    const last = await finished(minutes(1));
    await used(sara, last, 900_000);
    expect((await mine(last, minutes(3)))?.timeWarning).toBe(true);
    // Its confirmation never arrives, and the new month is already over the warning mark when the report is offered again
    await used(sara, last, 900_000, nextMonth(1));
    expect((await mine(last, nextMonth(2)))?.timeWarning).toBeUndefined();
    await keepReportTold(last, 'done', null, { delivered: true }, nextMonth(3));
    const next = await finished(nextMonth(4));
    expect((await mine(next, nextMonth(6)))?.timeWarning).toBe(true);
    await keepReportTold(next, 'done', null, { delivered: true, warned: true }, nextMonth(7));
    expect((await mine(await finished(nextMonth(8)), nextMonth(10)))?.timeWarning).toBeUndefined();
  });

  it('keeps the line owed when the message that told the job did not carry it', async () => {
    const sara = await person('sara-plain');
    const finished = async (at: number) => {
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Chart' }, minutes(at));
      const jobId = started.ok ? started.job.id : '';
      await finishJob(jobId, 'done', minutes(at + 1));
      return jobId;
    };
    const mine = async (jobId: string, at: number) => (await reportsToTell(200, minutes(at), { accepts: ['time_warning'] })).find((one) => one.jobId === jobId);
    await saveServerLimits({ bricks: { computerWarnPercent: 85 } }, 'admin');
    const first = await finished(1);
    await used(sara, first, 900_000);
    expect((await mine(first, 21))?.timeWarning).toBe(true);
    // A bot server that does not say the line confirms its own copy first; a confirmation that says it, coming after, proves nothing
    await keepReportTold(first, 'done', null, { delivered: true }, minutes(23));
    await keepReportTold(first, 'done', null, { delivered: true, warned: true }, minutes(24));
    const second = await finished(30);
    expect((await mine(second, 50))?.timeWarning).toBe(true);
    // A late confirmation of the earlier job does not use up the line the new one carries
    await keepReportTold(first, 'done', null, { delivered: true, warned: true }, minutes(51));
    expect((await mine(second, 52))?.timeWarning).toBe(true);
    await keepReportTold(second, 'done', null, { delivered: true, warned: true }, minutes(53));
    expect((await mine(await finished(54), 60))?.timeWarning).toBeUndefined();
  });

  it('puts a check’s answer in the job’s own report when the job outlasts the check', async () => {
    const { runId, jobId, who } = await checkJob('lina');
    await prisma.brickItemRun.update({ where: { id: runId }, data: { state: 'done', result: 'Still working', finishedAt: minutes(70) } });
    await finishWithAnswer(jobId, 80, 'KWD 96 on Pegasus. [[done]]');
    expect((await reportsToTell(200, minutes(90))).find((one) => one.jobId === jobId)).toMatchObject({ kind: 'done', answer: 'KWD 96 on Pegasus.' });
    // A job asked for in chat carries none
    const asked = await startJob({ botId: who.brickId, personId: who.id, title: 'For me' }, minutes(91));
    const askedId = asked.ok ? asked.job.id : '';
    await finishJob(askedId, 'done', minutes(92));
    expect((await reportsToTell(200, minutes(99))).find((one) => one.jobId === askedId)).not.toHaveProperty('answer');
  });

  /** A check's job that is done with an answer, which the check has read. */
  async function readAnswer(name: string) {
    const made = await checkJob(name);
    await finishWithAnswer(made.jobId, 63, 'KWD 96 on Pegasus.');
    expect((await readAs(made.jobId, minutes(64))).run?.answer).toBe('KWD 96 on Pegasus.');
    return made;
  }
  const reportOf = async (jobId: string, at: number) => (await reportsToTell(200, minutes(at))).find((one) => one.jobId === jobId);
  const toldAt = async (jobId: string) => (await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).endToldAt;

  it('leaves the job to say the answer when the check read it and then failed', async () => {
    const { runId, jobId } = await readAnswer('failing');
    expect(await reportOf(jobId, 65)).toBeUndefined();
    expect(await toldAt(jobId)).toBeNull();
    expect((await finishRun(runId, { attempt: 1, state: 'failed', error: 'The model did not answer' }, minutes(66))).ok).toBe(true);
    expect(await reportOf(jobId, 67)).toMatchObject({ kind: 'done', answer: 'KWD 96 on Pegasus.' });
  });

  it('leaves the job to say the answer when the goal is changed before its question went out', async () => {
    const { jobId, runId, who } = await readAnswer('edited');
    const run = await prisma.brickItemRun.update({ where: { id: runId }, data: { state: 'done', result: 'Which day?', finishedAt: minutes(65) } });
    await prisma.brickItem.update({ where: { id: run.itemId }, data: { askKind: 'unsure', askRunId: runId, askToldAt: null } });
    expect((await changeItem(who.brickId, run.itemId, { userId: who.uuid, action: 'done' }, minutes(68))).ok).toBe(true);
    expect(await reportOf(jobId, 70)).toMatchObject({ kind: 'done', answer: 'KWD 96 on Pegasus.' });
  });

  it('leaves the job to say the answer while the question the check asked is not confirmed out', async () => {
    const { jobId, runId } = await readAnswer('mona');
    const run = await prisma.brickItemRun.update({ where: { id: runId }, data: { state: 'done', result: 'Which day?', finishedAt: minutes(65) } });
    await prisma.brickItem.update({ where: { id: run.itemId }, data: { askKind: 'question', askRunId: runId, askToldAt: null } });
    await reportsToTell(200, minutes(70));
    expect(await toldAt(jobId)).toBeNull();
    await prisma.brickItem.update({ where: { id: run.itemId }, data: { askToldAt: minutes(71) } });
    await reportsToTell(200, minutes(72));
    expect(await toldAt(jobId)).not.toBeNull();
  });

  it('says nothing again once the check read the answer and finished', async () => {
    const { runId, jobId } = await readAnswer('finishing');
    expect((await finishRun(runId, { attempt: 1, state: 'done', outcome: 'spoke', result: 'Said' }, minutes(66))).ok).toBe(true);
    expect(await reportOf(jobId, 67)).toBeUndefined();
    expect(await toldAt(jobId)).toEqual(minutes(67));
  });

  it('says nothing again when the check finishes while the list of reports is being read', async () => {
    const { runId, jobId } = await readAnswer('in-between');
    const actual = jest.requireActual<typeof import('@/lib/computer-run-answer')>('@/lib/computer-run-answer');
    let finished = false;
    // Right after whichever of the two reads the list makes first
    const finishOnce = async () => {
      if (finished) return;
      finished = true;
      expect((await finishRun(runId, { attempt: 1, state: 'done', outcome: 'spoke', result: 'Said' }, minutes(66))).ok).toBe(true);
    };
    jest.mocked(markCheckTold).mockImplementationOnce(async (now) => {
      await actual.markCheckTold(now);
      await finishOnce();
    });
    jest.mocked(runsHoldingReports).mockImplementationOnce(async (now) => {
      const held = await actual.runsHoldingReports(now);
      await finishOnce();
      return held;
    });
    expect(await reportOf(jobId, 67)).toBeUndefined();
    expect(finished).toBe(true);
    expect(await reportOf(jobId, 68)).toBeUndefined();
    expect(await toldAt(jobId)).not.toBeNull();
  });

  it.each([
    ['paused', { action: 'pause' }],
    ['changed', { action: 'change', change: { words: 'Watch train prices' } }],
  ] as const)('leaves the job to say the answer when the goal is %s before the check’s message', async (name, action) => {
    const { who, itemId, runId, jobId } = await readAnswer(name);
    expect((await changeItem(who.brickId, itemId, { userId: who.uuid, ...action } as never, minutes(65))).ok).toBe(true);
    expect(await reportOf(jobId, 66)).toBeUndefined();
    await claimDueRuns(minutes(75), 200);
    expect((await prisma.brickItemRun.findUniqueOrThrow({ where: { id: runId } })).state).toBe('dropped');
    expect(await reportOf(jobId, 76)).toMatchObject({ kind: 'done', answer: 'KWD 96 on Pegasus.' });
  });

  it('leaves the job to say the answer when the goal is paused just as the check reports a question, so nothing is asked', async () => {
    const { who, itemId, runId, jobId } = await readAnswer('asking');
    expect((await changeItem(who.brickId, itemId, { userId: who.uuid, action: 'pause' }, minutes(65))).ok).toBe(true);
    expect(await finishRun(runId, { attempt: 1, state: 'done', outcome: 'waiting', result: 'Close it?', ask: 'unsure' }, minutes(66))).toMatchObject({ ok: true, askPerson: null });
    expect(await reportOf(jobId, 67)).toMatchObject({ kind: 'done', answer: 'KWD 96 on Pegasus.' });
  });

  it('holds the job’s report past the check’s lease, so a check handed out again is the only one to say it', async () => {
    const { runId, jobId } = await readAnswer('restart');
    // The server stopped: the lease is over and nothing has taken the run yet
    expect(await reportOf(jobId, 72)).toBeUndefined();
    expect((await claimDueRuns(minutes(75), 200)).find((one) => one.runId === runId)?.attempt).toBe(2);
    expect((await readAs(jobId, minutes(76))).run?.answer).toBe('KWD 96 on Pegasus.');
    expect((await markDelivered(runId, `$${tag}-restart`, minutes(77))).ok).toBe(true);
    expect(await reportOf(jobId, 78)).toBeUndefined();
    expect(await toldAt(jobId)).toEqual(minutes(78));
  });

  it('gives a check no answer once the job’s own report was told, or has stopped waiting for the check', async () => {
    const first = await readAnswer('told');
    await keepReportTold(first.jobId, 'done', null, { delivered: true }, minutes(65));
    expect((await readAs(first.jobId, minutes(66))).run).toMatchObject({ over: true, answer: null });
    // A run nobody takes up again never holds the report for ever
    const second = await readAnswer('abandoned');
    const days = 4 * 24 * 60;
    expect(await reportOf(second.jobId, days)).toMatchObject({ kind: 'done', answer: 'KWD 96 on Pegasus.' });
    expect((await readAs(second.jobId, minutes(days))).run).toMatchObject({ over: true, answer: null });
  });

  it('queues a goal’s job for a month that chat used up, rather than saying goals used their share', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await allow(sara.id, sara.brickId, itemId, true);
    const first = (await claimed(itemId, minutes(61)))!;
    const chat = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Mine', status: 'done', endedAt: NOW, endToldAt: NOW } as never });
    await used(sara, chat.id, 1_000_000);
    const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Prices', runId: first.runId }, minutes(62));
    expect(started.ok && started.job).toMatchObject({ status: 'queued', queuedFor: 'allowance' });
  });

  it('adds no room after the yes is taken back while the computer was being looked at', async () => {
    const { itemId, jobId } = await checkJob('withdrawn');
    const taken = async () => {
      await prisma.brickItem.update({ where: { id: itemId }, data: { computer: false } });
      return true;
    };
    const looks = [jest.spyOn(FakeComputerProvider.prototype, 'awake').mockImplementation(taken)];
    if ('awakeOnce' in FakeComputerProvider.prototype) looks.push(jest.spyOn(FakeComputerProvider.prototype as never, 'awakeOnce' as never).mockImplementation(taken as never) as never);
    expect(await renewJob(jobId, minutes(62))).toMatchObject({ ok: false, reason: 'rule', words: GOAL_STOP_WORDS.not_agreed });
    looks.forEach((look) => look.mockRestore());
  });

  it.each(['pause', 'delete'] as const)('stops a check’s running job after %s, and says it was the goal', async (action) => {
    const { who, itemId, jobId } = await checkJob(`stop-${action}`);
    expect((await renewJob(jobId, minutes(62))).ok).toBe(true);
    expect((await changeItem(who.brickId, itemId, { userId: who.uuid, action }, minutes(63))).ok).toBe(true);
    expect(await renewJob(jobId, minutes(64))).toMatchObject({ ok: false, reason: 'rule', words: GOAL_STOP_WORDS.goal_stopped });
    // The stopped check never reports: its run is dropped once the hold on it is over, and then the job says it
    await claimDueRuns(minutes(75), 200);
    const report = (await reportsToTell(200, minutes(90))).find((one) => one.jobId === jobId);
    expect(report).toMatchObject({ kind: 'rule', goalStop: 'goal_stopped', why: null });
    expect((await jobsNow(who.brickId, who.id, minutes(90))).ended.find((one) => one.id === jobId)).toMatchObject({ endedBy: 'goal_stopped', why: null });
    expect((await memberUsage(who.id, minutes(90))).activity.find((one) => one.title === 'Prices')?.outcomeText).not.toContain('spending rule');
  });

  it('stops a job waiting for its person once the goal is paused', async () => {
    const { who, itemId, jobId } = await checkJob('noor');
    await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', waitingFor: 'answer' } });
    expect((await changeItem(who.brickId, itemId, { userId: who.uuid, action: 'pause' }, minutes(62))).ok).toBe(true);
    expect(await renewJob(jobId, minutes(63))).toMatchObject({ ok: false, reason: 'rule' });
  });

  it('lets the job go on when the check’s own finish is what ends its item', async () => {
    const huda = await person('huda');
    const made = await createItem(huda.brickId, { userId: huda.uuid, kind: 'watch', words: 'Flight prices', condition: 'Under 100', cadence: { type: 'every', minutes: 60 } }, minutes(-10));
    if (!made.ok) throw new Error(made.error);
    await allow(huda.id, huda.brickId, made.item.id, true);
    const first = (await claimed(made.item.id, minutes(61)))!;
    const started = await startJob({ botId: huda.brickId, personId: huda.id, title: 'Prices', runId: first.runId }, minutes(61));
    const jobId = started.ok ? started.job.id : '';
    expect((await finishRun(first.runId, { attempt: first.attempt, state: 'done', outcome: 'spoke', result: 'Still looking' }, minutes(62))).ok).toBe(true);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: made.item.id } })).state).toBe('done');
    expect((await renewJob(jobId, minutes(63))).ok).toBe(true);
  });

  it('takes a yes only for the goal as it was shown', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    const shown = (await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).revision;
    expect((await changeItem(sara.brickId, itemId, { userId: sara.uuid, action: 'change', change: { words: 'Buy the flight' } }, NOW)).ok).toBe(true);
    expect(await allowComputerFromScreen(sara.id, sara.brickId, itemId, true, shown)).toMatchObject({ ok: false, status: 409 });
    expect(await allowComputerFromScreen(sara.id, sara.brickId, itemId, true)).toMatchObject({ ok: false, status: 409 });
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).computer).toBe(false);
    // A no needs no reading
    expect((await allowComputerFromScreen(sara.id, sara.brickId, itemId, false)).ok).toBe(true);
  });

  it('changes a yes only between the items being made, never while one is', async () => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    let release: () => void = () => undefined;
    let holding: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const making = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-items:${sara.id}`}))`;
      holding();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await held;
    let said = false;
    const yes = allow(sara.id, sara.brickId, itemId, true).then(() => (said = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(said).toBe(false);
    release();
    await Promise.all([making, yes]);
    expect(said).toBe(true);
  });

  it.each([
    ['pause and resume', [{ action: 'pause' }, { action: 'resume' }]],
    ['Done and reopen', [{ action: 'done' }, { action: 'reopen' }]],
    ['a new schedule', [{ action: 'change', change: { cadence: { type: 'every', minutes: 120 } } }]],
  ] as const)('forgets that a check waited after %s', async (_name, actions) => {
    const sara = await person('sara');
    const itemId = await goal(sara);
    await allow(sara.id, sara.brickId, itemId, true);
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'human_ready' } });
    await claimed(itemId, minutes(61));
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).computerWaitSince).not.toBeNull();
    for (const one of actions) expect((await changeItem(sara.brickId, itemId, { userId: sara.uuid, ...one } as never, minutes(62))).ok).toBe(true);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId } })).computerWaitSince).toBeNull();
  });

  it('lets a person ask for more when what is left is too little and a job waits for the month', async () => {
    const sara = await person('sara');
    const chat = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Mine', status: 'done', endedAt: NOW, endToldAt: NOW } as never });
    await used(sara, chat.id, 800_000);
    expect((await memberUsage(sara.id, NOW)).computer?.canAskForMore).toBe(false);
    const waiting = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Next', status: 'queued', queuedFor: 'paused', pausedWhy: 'allowance', pausedAt: NOW } as never });
    expect((await memberUsage(sara.id, NOW)).computer?.canAskForMore).toBe(true);
    expect((await requestExtraUsage(sara.id, 'computer')).status).toBe('asked');
    await prisma.computerJob.update({ where: { id: waiting.id }, data: { status: 'stopped', endedBy: 'allowance', endedAt: NOW, queuedFor: null, pausedWhy: null, pausedAt: null } });
    expect((await memberUsage(sara.id, NOW)).computer?.canAskForMore).toBe(true);
  });

  it('asks for nothing while running extra usage already covers the waiting job', async () => {
    const mona = await person('mona');
    const chat = await prisma.computerJob.create({ data: { botId: mona.brickId, personId: mona.id, title: 'Mine', status: 'done', endedAt: NOW, endToldAt: NOW } as never });
    await used(mona, chat.id, 1_200_000);
    await prisma.computerJob.create({ data: { botId: mona.brickId, personId: mona.id, title: 'Next', status: 'queued', queuedFor: 'allowance' } as never });
    await recordGrant({ grantKey: `grant-${mona.id}`, personId: mona.id, settlement: 'gift', multiplier: 2, noLimit: false, startsAt: minutes(-1), endsAt: minutes(600), givenById: mona.id });
    expect((await memberUsage(mona.id, NOW)).computer?.canAskForMore).toBe(false);
  });

  it('keeps the month’s warning for a reader that says it, and passes it on when its job can never be told', async () => {
    const sara = await person('sara');
    const finished = async (at: number) => {
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Chart' }, minutes(at));
      const jobId = started.ok ? started.job.id : '';
      await finishJob(jobId, 'done', minutes(at + 1));
      return jobId;
    };
    const mine = async (jobId: string, at: number, accepts: string[] = ['time_warning']) => (await reportsToTell(200, minutes(at), { accepts })).find((one) => one.jobId === jobId);
    await saveServerLimits({ bricks: { computerWarnPercent: 85 } }, 'admin');
    const first = await finished(1);
    await used(sara, first, 900_000);
    // An older bot server: not offered, and not marked as said by its confirmation
    expect((await mine(first, 20, []))?.timeWarning).toBeUndefined();
    expect(await prisma.computerTimeWarning.count({ where: { personId: sara.id } })).toBe(0);
    expect((await mine(first, 21))?.timeWarning).toBe(true);
    const second = await finished(30);
    // While the first can still be told, it alone carries the line
    expect((await mine(second, 50))?.timeWarning).toBeUndefined();
    await prisma.computerJob.delete({ where: { id: first } });
    expect((await mine(second, 51))?.timeWarning).toBe(true);
  });

  it('keeps no password the computer wrote into its answer', () => {
    expect(runAnswerText('KWD 96 on Pegasus.\nPassword: example-value\nAPI_KEY = "not-a-real-one"')).toBe('KWD 96 on Pegasus.');
  });

  it('still counts what a goal used once its job is purged with its Brick', async () => {
    const { who, jobId } = await checkJob('lama');
    await prisma.meterEvent.create({
      data: { eventId: `used-${randomUUID()}`, kind: 'computer_time', pool: 'computer', occurredAt: NOW, personKey: `person:${who.id}`, personId: who.id, botId: who.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId, quantity: BigInt(1), unit: 'second', costMicros: BigInt(310_000), basis: 'measured', detail: { runId: 'run-of-a-goal' } },
    });
    await saveServerLimits({ bricks: { goalsComputerShare: 30 } }, 'admin');
    await prisma.computerJob.delete({ where: { id: jobId } });
    expect(await goalsHaveComputerTime(who.id, minutes(63))).toBe(false);
  });

  it('counts a paused stretch of a goal’s job before its line is in the books', async () => {
    const { who, jobId } = await checkJob('dana');
    await saveServerLimits({ bricks: { goalsComputerShare: 30 } }, 'admin');
    expect(await goalsHaveComputerTime(who.id, minutes(63))).toBe(true);
    const roomKey = `paused-${randomUUID()}`;
    await prisma.meterReservation.create({ data: { reservationKey: roomKey, personKey: `person:${who.id}`, personId: who.id, botId: who.brickId, jobId, amountMicros: BigInt(310_000), settledMicros: BigInt(310_000), state: 'settled', expiresAt: minutes(70), closedAt: minutes(62) } });
    await prisma.computerJobPause.create({ data: { jobId, n: 1, why: 'person', roomKey, at: minutes(62) } });
    expect(await goalsHaveComputerTime(who.id, minutes(63))).toBe(false);
  });

  it('says when a month that ran out starts again from when it ran out, not from when that is read', async () => {
    const { jobId } = await checkJob('reem');
    const ran = new Date('2026-11-30T20:00:00Z');
    await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'stopped', endedBy: 'allowance', endedAt: ran, endClosedAt: ran, runId: null } });
    const read = async (at: Date) => (await reportsToTell(500, at, { accepts: ['time_warning'] })).find((one) => one.jobId === jobId);
    // The current report only includes an allowance date in its owner's original DM.
    const noOrigin = await read(new Date('2026-11-30T20:05:00Z'));
    expect(noOrigin).toBeDefined();
    expect(noOrigin).not.toHaveProperty('renewsAt');
    await prisma.computerJob.update({ where: { id: jobId }, data: { originKind: 'dm', originRef: 'owner-dm' } });
    expect((await read(new Date('2026-11-30T20:05:00Z')))?.renewsAt).toBe('2026-12-01T00:00:00.000Z');
    expect(await read(new Date('2026-12-01T09:00:00Z'))).not.toHaveProperty('renewsAt');
  });
});
