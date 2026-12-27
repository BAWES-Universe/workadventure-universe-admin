/**
 * Brick tells the person how a computer job went (the report back), against a real database with the PRETEND provider: what is to be told, once, and
 * only what the job's own record proves. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/computer-report-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';
import * as words from '@/lib/task-receipt-words';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ ...jest.requireActual('@sentry/nextjs'), captureException: jest.fn() }));
// The App's name is read through a mock that says what the real one says, so one test can make the follow-up fail
jest.mock('@/lib/task-receipt-words', () => {
  const actual = jest.requireActual('@/lib/task-receipt-words');
  return { ...actual, appLabel: jest.fn(actual.appLabel) };
});

import { prisma } from '@/lib/db';
import { databaseTimezone } from '../helpers/db-timezone';
import { seedGiveBackLimits, clearGiveBackLimits } from '../helpers/give-back-limits';
import { createBrick } from '@/lib/brick-create';
import { deleteBrick } from '@/lib/brick-delete';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { finishJob, giveComputer, planEffect, requestHandover, settleEffect, startJob, stopJobFor, sweepComputers, takeOver, turnOffComputer } from '@/lib/computer';
import { keepReportTold, lateLimits, reportsToTell } from '@/lib/computer-report';
import { OWN_KEY_CALL_MARK, ORBIT_SOURCE } from '@/lib/computer-faults';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date('2026-11-17T12:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const people: string[] = [];
let made = 0;
let provider: FakeComputerProvider;
const env = process.env.COMPUTER_PROVIDER;

async function person(name: string, chat: string | null = `@${name}-${tag}:chat.example`): Promise<{ id: string; brickId: string }> {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name, matrixChatId: chat } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  return { id: user.id, brickId: brick.id };
}

const setUp = () =>
  saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');

const wipe = async () => {
  await prisma.instantRun.deleteMany({ where: { personId: { in: people } } });
  await prisma.computerRefundObligation.deleteMany({ where: { personId: { in: people } } });
  await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
  await prisma.meterEvent.deleteMany({});
  await prisma.meterReservation.deleteMany({});
  await prisma.meterGrant.deleteMany({});
  await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits', 'computer-wind-down', 'computer_late_report_since'] } } });
};

async function started(sara: { id: string; brickId: string }, title = 'Visa form', at: Date = NOW) {
  await giveComputer(sara.brickId, sara.id);
  const job = await startJob({ botId: sara.brickId, personId: sara.id, title }, at);
  if (!job.ok) throw new Error('no job');
  return job.job.id;
}

const mine = async (jobIds: string[]) => (await reportsToTell(200)).filter((report) => jobIds.includes(report.jobId));

run('Brick tells the person how a computer job went, in a real database', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    process.env.BOT_SERVICE_TOKEN ||= 'a-test-service-token';
  });
  beforeEach(async () => {
    await wipe();
    await seedGiveBackLimits();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    provider = new FakeComputerProvider();
    setComputerProviderForTests(provider);
    await setUp();
  });
  afterAll(async () => {
    await wipe();
    await clearGiveBackLimits();
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('tells nothing while a job runs, then tells that it finished, once, with the chat to say it in', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    expect(await mine([id])).toEqual([]);
    await finishJob(id, 'done', minutes(9));
    const [done, ...rest] = await mine([id]);
    expect(rest).toEqual([]);
    expect(done).toMatchObject({ key: `computer-told:${id}:done`, kind: 'done', title: 'Visa form', botId: sara.brickId, matrixUserId: `@sara-${tag}:chat.example`, seq: null, effects: [], files: [] });
    // Confirmed once, it is not offered again; confirmed twice it is the same
    expect(await keepReportTold(id, 'done')).toBe(true);
    expect(await keepReportTold(id, 'done')).toBe(true);
    expect(await mine([id])).toEqual([]);
  });

  it('says what reached a site from the job’s own record, and says an outcome it does not know is not known', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    expect((await planEffect(id, { key: 'mail', kind: 'send' })).ok).toBe(true);
    expect(await settleEffect(id, 'mail', 'done', 'the embassy desk')).toBe(true);
    expect((await planEffect(id, { key: 'form', kind: 'publish' })).ok).toBe(true);
    // never settled: tried, outcome not known
    await planEffect(id, { key: 'unused', kind: 'send' });
    await prisma.computerEffect.updateMany({ where: { jobId: id, effectKey: 'unused' }, data: { state: 'failed' } });
    await finishJob(id, 'done', minutes(5));
    const [done] = await mine([id]);
    expect(done.effects).toEqual([
      { kind: 'send', state: 'done', where: 'the embassy desk' },
      { kind: 'publish', state: 'unknown', where: null },
    ]);
  });

  it('keeps what the person typed out of it: for details only where it went is carried', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await requestHandover(id, 'details', minutes(1), { what: 'Your name and passport number', where: 'visa-portal.example' });
    await takeOver(sara.brickId, sara.id, minutes(2));
    await prisma.computerEffect.create({ data: { jobId: id, effectKey: 'details:x', kind: 'details', state: 'done', evidence: 'Your name and passport number\u001fvisa-portal.example' } });
    await finishJob(id, 'done', minutes(4));
    const [done] = await mine([id]);
    expect(done.effects).toEqual([{ kind: 'details', state: 'done', where: 'visa-portal.example' }]);
  });

  // 5 Dec (Khalid): "nothing was sent or paid" after a render read as if the computer time cost nothing. Orbit says whether sending or paying was part of the job.
  it('says sending or paying was not part of a job that never had anything to send or pay, nor waited at such a step', async () => {
    const sara = await person('sara');
    const id = await started(sara, 'Blender live view');
    // A question for the person is not a step where anything of theirs goes out
    await requestHandover(id, 'answer', minutes(1));
    await finishJob(id, 'done', minutes(18));
    const [done] = await mine([id]);
    expect(done).toMatchObject({ kind: 'done', effects: [], outward: false });
  });

  it('remembers for good that a job waited at a step where something goes out or is paid, after the wait is over', async () => {
    for (const waitingFor of ['details', 'upload', 'pay', 'submit'] as const) {
      const sara = await person('sara');
      const id = await started(sara, `Visa form ${waitingFor}`);
      await requestHandover(id, waitingFor, minutes(1), waitingFor === 'details' ? { what: 'Your name', where: 'visa-portal.example' } : null);
      // The wait itself is gone by the time the job ends: only the remembered step says it was part of the job
      await prisma.computerJob.update({ where: { id }, data: { waitingFor: null } });
      expect((await prisma.computerJob.findUniqueOrThrow({ where: { id } })).outwardStep).toBe(true);
      await finishJob(id, 'failed', minutes(3), 'The site stopped answering');
      const [failed] = await mine([id]);
      expect({ waitingFor, kind: failed.kind, outward: failed.outward }).toEqual({ waitingFor, kind: 'failed', outward: true });
    }
  });

  it('counts any record of something to send or pay as part of the job, even one never tried or confirmed not done', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await planEffect(id, { key: 'mail', kind: 'send' });
    await prisma.computerEffect.updateMany({ where: { jobId: id, effectKey: 'mail' }, data: { state: 'failed' } });
    await finishJob(id, 'done', minutes(5));
    const [done] = await mine([id]);
    // Nothing went out (so nothing is listed), but sending was part of it: "nothing was sent or paid" is worth saying
    expect(done).toMatchObject({ effects: [], outward: true });
  });

  it('says it for a wait that is still open too', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await requestHandover(id, 'pay', minutes(1));
    const [needs] = await mine([id]);
    expect(needs).toMatchObject({ kind: 'needs', waitingFor: 'pay', outward: true });
    const omar = await person('omar');
    const other = await started(omar, 'Render');
    await requestHandover(other, 'signin', minutes(1));
    const [signin] = await mine([other]);
    expect(signin).toMatchObject({ kind: 'needs', waitingFor: 'signin', outward: false });
  });

  it('lists the files the job made, not what was there before and not hidden ones', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await finishJob(id, 'done', minutes(9));
    // The lists the job took (the pretend machine here lists nothing, so they are written the way the job writes them): before it began, and as it ended
    const list = (items: { path: string; bytes: number; modifiedAt: string }[]) => ({ listedAt: minutes(8).toISOString(), more: false, items });
    const old = { path: 'old/notes.txt', bytes: 4, modifiedAt: minutes(-600).toISOString() };
    const recent = { path: 'Documents/passport.pdf', bytes: 7, modifiedAt: minutes(-0.5).toISOString() };
    await prisma.computerJob.update({
      where: { id },
      data: {
        startFiles: list([old, recent]),
        endFiles: list([
          { path: 'Documents/2026-11-17_visa_receipt.pdf', bytes: 5000, modifiedAt: minutes(7).toISOString() },
          { path: '.hermes/state.db', bytes: 9, modifiedAt: minutes(7).toISOString() },
          old,
          recent,
        ]),
      },
    });
    const [done] = await mine([id]);
    expect(done.files).toEqual(['2026-11-17_visa_receipt.pdf']);
  });

  it('names no file for a read-only job, which makes none', async () => {
    const sara = await person('sara');
    await giveComputer(sara.brickId, sara.id);
    const job = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Look it up', writes: false }, NOW);
    if (!job.ok) throw new Error('no job');
    await finishJob(job.job.id, 'done', minutes(9));
    await prisma.computerJob.update({
      where: { id: job.job.id },
      data: { startFiles: { listedAt: NOW.toISOString(), more: false, items: [] }, endFiles: { listedAt: minutes(8).toISOString(), more: false, items: [{ path: 'made-by-another-job.pdf', bytes: 9, modifiedAt: minutes(5).toISOString() }] } },
    });
    const [done] = await mine([job.job.id]);
    expect(done.files).toEqual([]);
  });

  it('is not told when it was only found undeliverable, survives a restart as such, and stays out of the list', async () => {
    const sara = await person('sara', null);
    const id = await started(sara);
    await finishJob(id, 'done', minutes(5));
    const [done] = await mine([id]);
    expect(done.matrixUserId).toBeNull();
    await keepReportTold(id, 'done', null, { delivered: false, why: 'not_allowed' });
    expect(await mine([id])).toEqual([]);
    const job = await prisma.computerJob.findUniqueOrThrow({ where: { id } });
    expect(job).toMatchObject({ endToldAt: null, endUndeliverableWhy: 'not_allowed' });
  });

  it('tells nothing when the person pressed Stop, and nothing when the computer was turned off', async () => {
    const sara = await person('sara');
    const a = await started(sara, 'A');
    await stopJobFor(sara.brickId, sara.id, minutes(2));
    expect(await mine([a])).toEqual([]);
    const b = (await startJob({ botId: sara.brickId, personId: sara.id, title: 'B' }, minutes(3)));
    if (!b.ok) throw new Error('no');
    await turnOffComputer(sara.brickId, sara.id, minutes(4));
    expect(await mine([b.job.id])).toEqual([]);
    expect(await prisma.computerJob.findMany({ where: { id: { in: [a, b.job.id] } }, select: { endToldAt: true } })).toEqual([{ endToldAt: expect.any(Date) }, { endToldAt: expect.any(Date) }]);
  });

  it('tells that it could not finish with its one sentence cleaned of links and markup, and never gives back a run the agent gave up on', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    // The agent's own [[failed]] is the runner's `failed` with no cause: the job ran, so its minutes stay the person's and nothing is told as given back
    await finishJob(id, 'failed', minutes(6), 'The site kept failing at the **passport upload**, see [help](https://evil.example/pay) https://evil.example/x [[failed]]');
    expect(await prisma.meterEvent.findFirstOrThrow({ where: { eventId: `computer:${id}:time` } })).toMatchObject({ personId: sara.id, personKey: `person:${sara.id}` });
    const [failed] = await mine([id]);
    expect(failed).toMatchObject({ kind: 'failed', why: 'The site kept failing at the passport upload, see help', givenBack: false });
    expect(failed.why).not.toMatch(/http|\[|\*/);
    // The same words with the cause the runner gives for the agent's own ending, or the turn cap, change nothing
    const capped = await started(sara, 'Capped');
    await finishJob(capped, 'failed', minutes(6), 'Out of turns', 'agent');
    expect(await prisma.meterEvent.findFirstOrThrow({ where: { eventId: `computer:${capped}:time` } })).toMatchObject({ personId: sara.id });
    expect((await mine([capped]))[0].givenBack).toBe(false);
  });

  it('gives back a run the runner says failed on our side, and tells it so', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await finishJob(id, 'failed', minutes(6), 'The relay was not there', 'ours');
    expect(await prisma.meterEvent.findFirstOrThrow({ where: { eventId: `computer:${id}:time` } })).toMatchObject({ personId: null, personKey: 'unknown' });
    expect((await mine([id]))[0]).toMatchObject({ kind: 'failed', givenBack: true });
  });

  it('says a try is given back only when the books show it written against nobody, or no minutes were counted', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await finishJob(id, 'failed', minutes(6), null, 'ours');
    // The books as a failed job writes them now: minutes against nobody, marked, so it is told as given back
    expect((await mine([id]))[0].givenBack).toBe(true);
    // A line the books wrote against the person (nothing given back) is never told as given back
    await prisma.meterEvent.updateMany({ where: { eventId: `computer:${id}:time` }, data: { personId: sara.id, personKey: `person:${sara.id}`, detail: {} } });
    expect((await mine([id]))[0].givenBack).toBe(false);
    // The books as a given-back try writes them (minutes against nobody, marked)
    await prisma.meterEvent.updateMany({ where: { eventId: `computer:${id}:time` }, data: { personId: null, personKey: 'unknown', detail: { givenBack: true, forPersonId: sara.id } } });
    expect((await mine([id]))[0].givenBack).toBe(true);
    // No minutes counted at all
    const other = await started(await person('omar'), 'Quick');
    await finishJob(other, 'failed', NOW, null, 'ours');
    await prisma.meterEvent.deleteMany({ where: { eventId: `computer:${other}:time` } });
    await prisma.computerJob.update({ where: { id: other }, data: { secondsRun: 0 } });
    expect((await mine([other]))[0].givenBack).toBe(true);
  });

  it('tells which step nobody came to, when the wait ran out', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await requestHandover(id, 'pay', minutes(1));
    await sweepComputers(minutes(62));
    const reports = await mine([id]);
    const unanswered = reports.find((report) => report.kind === 'unanswered');
    expect(unanswered).toMatchObject({ key: `computer-told:${id}:unanswered`, waitedFor: 'pay', seq: null });
    // The wait itself was told about earlier; both are told once each
    expect(reports.map((report) => report.kind).sort()).toEqual(['unanswered']);
  });

  it('tells the month ran out, a rule that stopped it and a failure on our side, each as its own ending', async () => {
    const sara = await person('sara');
    const base = { botId: sara.brickId, personId: sara.id, status: 'stopped', startedAt: minutes(-30), endedAt: minutes(-1), secondsRun: 60 };
    const month = await prisma.computerJob.create({ data: { ...base, title: 'M', endedBy: 'allowance' } });
    const rule = await prisma.computerJob.create({ data: { ...base, title: 'R', endedBy: 'rule', endNote: 'no more than $1 a month' } });
    const pool = await prisma.computerJob.create({ data: { ...base, title: 'P', endedBy: 'pool' } });
    const error = await prisma.computerJob.create({ data: { ...base, title: 'E', endedBy: 'error' } });
    const left = await prisma.computerJob.create({ data: { ...base, title: 'Never ran', endedBy: 'allowance', startedAt: null } });
    const reports = await mine([month.id, rule.id, pool.id, error.id, left.id]);
    expect(Object.fromEntries(reports.map((report) => [report.title, report.kind]))).toEqual({ M: 'month', R: 'rule', P: 'failed', E: 'failed' });
    expect(reports.find((report) => report.title === 'R')?.why).toBe('no more than $1 a month');
  });

  it('tells each wait for the person once, a second wait is another, and a late confirmation of the first never hides the second', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await requestHandover(id, 'details', minutes(1), { what: 'Your name', where: 'visa-portal.example' });
    // Asked twice while it waits: the same wait
    await requestHandover(id, 'details', minutes(1), { what: 'Your name', where: 'visa-portal.example' });
    const first = (await mine([id]))[0];
    expect(first).toMatchObject({ kind: 'needs', waitingFor: 'details', seq: 1, ready: { what: 'Your name', where: 'visa-portal.example' }, key: `computer-told:${id}:needs:1` });
    await keepReportTold(id, 'needs', 1);
    expect(await mine([id])).toEqual([]);
    // They took over and handed back, and it waits again
    await takeOver(sara.brickId, sara.id, minutes(2));
    await prisma.computerJob.update({ where: { id }, data: { status: 'running', control: 'brick', waitingFor: null } });
    await requestHandover(id, 'signin', minutes(5));
    const second = (await mine([id]))[0];
    expect(second).toMatchObject({ kind: 'needs', waitingFor: 'signin', seq: 2 });
    // A confirmation of the first wait that arrives late does not hide the second
    await keepReportTold(id, 'needs', 1);
    expect((await mine([id])).map((report) => report.seq)).toEqual([2]);
    await keepReportTold(id, 'needs', 2);
    expect(await mine([id])).toEqual([]);
  });

  it('tells an ending only once everything it does is finished, and tells one a stopped server left half done after a while', async () => {
    const sara = await person('sara');
    const justNow = new Date();
    // Over, but its time is not yet in the books and its files not yet listed (the ending is still at work)
    const open = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Open', status: 'done', startedAt: new Date(justNow.getTime() - 60_000), endedAt: justNow } });
    expect((await reportsToTell(200, justNow)).filter((report) => report.jobId === open.id)).toEqual([]);
    // Its work finishes: now it is told
    await prisma.computerJob.update({ where: { id: open.id }, data: { endClosedAt: new Date() } });
    expect((await reportsToTell(200, justNow)).filter((report) => report.jobId === open.id).map((report) => report.kind)).toEqual(['done']);
    // One whose server stopped halfway is told as it stands, a few minutes later
    const stuck = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Stuck', status: 'done', startedAt: new Date(justNow.getTime() - 60_000), endedAt: justNow } });
    expect((await reportsToTell(200, justNow)).filter((report) => report.jobId === stuck.id)).toEqual([]);
    // Not while a hand-over of files could still be running (5 minutes plus the longest hand-over), then it goes out as it stands
    expect((await reportsToTell(200, new Date(justNow.getTime() + 6 * 60_000))).filter((report) => report.jobId === stuck.id)).toEqual([]);
    expect((await reportsToTell(200, new Date(justNow.getTime() + 10 * 60_000))).filter((report) => report.jobId === stuck.id).map((report) => report.kind)).toEqual(['done']);
  });

  it('holds an unclosed ending past nine minutes while a hand-over on its computer is live, however long that goes on, and tells it when the claim is stale or let go', async () => {
    const sara = await person('sara');
    const justNow = new Date();
    const waiting = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'In line', status: 'done', startedAt: new Date(justNow.getTime() - 60_000), endedAt: justNow } });
    const at = (minutes: number) => new Date(justNow.getTime() + minutes * 60_000);
    const told = async (minutes: number) => (await reportsToTell(200, at(minutes))).filter((report) => report.jobId === waiting.id).map((report) => report.kind);
    // The hand-overs ahead of it take the machine one after the other: the last took it at minute 12
    const claim = (when: Date | null) => prisma.brickComputer.upsert({ where: { botId: sara.brickId }, create: { botId: sara.brickId, machine: 'working', filesClaimedAt: when }, update: { filesClaimedAt: when } });
    await claim(at(12));
    expect(await told(10)).toEqual([]);
    expect(await told(13)).toEqual([]);
    // Nobody has taken it for longer than a hand-over can last: the ending is told as it stands
    expect(await told(12 + 5)).toEqual(['done']);
    // A claim that is let go is no hold
    await claim(null);
    expect(await told(13)).toEqual(['done']);
    // A live claim holds it past an hour too (the hand-overs ahead go on one after the other): only a stale one does not
    await claim(at(60));
    expect(await told(61)).toEqual([]);
    expect(await told(63)).toEqual([]);
    // Not renewed for longer than a hand-over can last (4 minutes): stale
    expect(await told(65)).toEqual(['done']);
  });

  it('holds the ending of a job that still beats as waiting past an hour, and tells it once it stopped beating', async () => {
    const sara = await person('sara');
    const justNow = new Date();
    const at = (minutes: number) => new Date(justNow.getTime() + minutes * 60_000);
    const waiting = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'In line', status: 'done', startedAt: at(-1), endedAt: justNow, handOverAliveAt: at(89.9) } });
    await prisma.brickComputer.upsert({ where: { botId: sara.brickId }, create: { botId: sara.brickId, machine: 'working', filesClaimedAt: null }, update: { filesClaimedAt: null } });
    const told = async (minutes: number) => (await reportsToTell(200, at(minutes))).filter((report) => report.jobId === waiting.id).map((report) => report.kind);
    expect(await told(90)).toEqual([]);
    expect(await told(91)).toEqual(['done']);
  });

  it('does not tell an unclosed ending in the gap between two hand-overs while its job still beats as waiting, and tells it once it stopped beating', async () => {
    const sara = await person('sara');
    const justNow = new Date();
    const at = (minutes: number) => new Date(justNow.getTime() + minutes * 60_000);
    // Waiting in line for ten minutes: the machine has no claim on it at this moment, but the job beat a few seconds ago
    const waiting = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'In line', status: 'done', startedAt: at(-1), endedAt: justNow, handOverAliveAt: at(11.8) } });
    await prisma.brickComputer.upsert({ where: { botId: sara.brickId }, create: { botId: sara.brickId, machine: 'working', filesClaimedAt: null }, update: { filesClaimedAt: null } });
    const told = async (minutes: number) => (await reportsToTell(200, at(minutes))).filter((report) => report.jobId === waiting.id).map((report) => report.kind);
    expect(await told(12)).toEqual([]);
    // It stopped beating (its server stopped): it is told as it stands
    expect(await told(13)).toEqual(['done']);
  });

  it('marks an ending closed when its own work is finished, so a real finish is told at once', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await finishJob(id, 'done', minutes(5));
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id } })).endClosedAt).toEqual(expect.any(Date));
  });

  it('does not tell a wait the person already took over to a reader that does not know `screen_yours`, and tells nothing of a job that is over for a wait it never told', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await requestHandover(id, 'upload', minutes(1));
    await takeOver(sara.brickId, sara.id, minutes(2));
    expect(await mine([id])).toEqual([]);
    await finishJob(id, 'done', minutes(8));
    expect((await mine([id])).map((report) => report.kind)).toEqual(['done']);
  });

  it('tells that wait once to a reader that knows `screen_yours` (8 Dec: the phone notice is what brings the person back), saying the screen is theirs', async () => {
    const sara = await person('sara');
    const id = await started(sara);
    await requestHandover(id, 'upload', minutes(1));
    await takeOver(sara.brickId, sara.id, minutes(2));
    const told = (await reportsToTell(200, new Date(), { accepts: ['screen_yours'] })).filter((report) => report.jobId === id);
    expect(told.map((report) => report.kind)).toEqual(['needs']);
    expect(told[0]).toMatchObject({ waitingFor: 'upload', screenYours: true });
    await keepReportTold(id, 'needs', told[0].seq);
    expect((await reportsToTell(200, new Date(), { accepts: ['screen_yours'] })).filter((report) => report.jobId === id)).toEqual([]);
  });

  it('offers a person with no chat with no chat id, so the bot server can say it cannot, and offers nothing of a deleted Brick', async () => {
    const lena = await person('lena', null);
    const id = await started(lena);
    await finishJob(id, 'done', minutes(2));
    expect((await mine([id]))[0].matrixUserId).toBeNull();
    const omar = await person('omar');
    const other = await started(omar);
    await finishJob(other, 'done', minutes(2));
    await deleteBrick(omar.brickId, omar.id);
    expect(await mine([other])).toEqual([]);
  });

  it('never tells about jobs that were over before this existed: the migration marked them told', async () => {
    const sara = await person('sara');
    // As the migration leaves an old finished job
    const old = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Old', status: 'done', startedAt: minutes(-90), endedAt: minutes(-80), endToldAt: minutes(-80) } });
    expect(await mine([old.id])).toEqual([]);
  });

  it('says nothing is told for an unknown job', async () => {
    expect(await keepReportTold(randomUUID(), 'done')).toBe(false);
    expect(await keepReportTold(randomUUID(), 'needs', 1)).toBe(false);
  });

  // The follow-up compares what the database holds as a moment (timestamptz) with moments the code binds: it must say the same in any session time zone (Opus: a Date goes over the wire as a zone-less
  // text, so a database set to Asia/Kuwait read the cutoff three hours early). Run in UTC and in a zone ahead of it, both set on the DATABASE so every new connection has it
  describe.each(['UTC', 'Asia/Kuwait'])('GPT round 3 (database time zone %s): the one follow-up when an App went out after all', (zone) => {
    const zoneSetting = databaseTimezone(prisma, zone);
    beforeAll(zoneSetting.set, 120_000);
    afterAll(zoneSetting.restore, 120_000);

    // The deploy of this change, then the provider's log (a minute later, so after it)
    const SINCE = new Date('2026-11-21T10:00:00Z');
    const LATER = new Date('2026-11-21T11:00:00Z');
    const lateMine = async (jobIds: string[]) => (await reportsToTell(200, NOW, { accepts: ['late'] })).filter((report) => report.kind === 'late' && jobIds.includes(report.jobId));

    const letGo = (job: string, who: { id: string; brickId: string }, toolkit: string, over: { status?: string; at?: Date; customerState?: string; customerMicros?: number; state?: string; reason?: string } = {}) =>
      prisma.instantRun.create({
        data: {
          runKey: `k-${randomUUID()}`, botId: who.brickId, personId: who.id, taskKey: job, toolSlug: `${toolkit.toUpperCase()}_SEND`, toolkit, argsHash: `h-${randomUUID().slice(0, 6)}`, priceVersion: 'v',
          topMicros: BigInt(10_000), holdMicros: BigInt(10_000), state: over.state ?? 'failed', reason: over.reason ?? 'unclear', customerState: over.customerState ?? 'released', customerMicros: BigInt(over.customerMicros ?? 0),
          detail: { noLog: true, releasedUnconfirmed: true, lateEvidence: { status: over.status ?? 'success', chargeMicros: 0, at: (over.at ?? LATER).toISOString() } }, providerUserId: `u-${randomUUID().slice(0, 6)}`,
        } as never,
      });

    /** A computer job that failed on our side (given back) whose first report was delivered, with a Gmail let go unconfirmed that the log later confirmed */
    async function lateJob(name = 'sara', toolkit = 'gmail') {
      const who = await person(name);
      const id = await started(who);
      await finishJob(id, 'failed', minutes(6), 'The relay was not there', 'ours');
      await keepReportTold(id, 'failed');
      await letGo(id, who, toolkit);
      return { who, id };
    }

    beforeEach(async () => {
      // Runs with a dated confirmation left by an earlier killed run of this suite (this database is a throwaway one) would take a size-1 slot
      await prisma.$executeRaw`DELETE FROM "instant_runs" WHERE "detail"->'lateEvidence'->>'at' IS NOT NULL`;
      await prisma.appSetting.upsert({ where: { key: 'computer_late_report_since' }, update: { value: SINCE.toISOString() }, create: { key: 'computer_late_report_since', value: SINCE.toISOString() } });
    });

    it('names the search Apps of a late follow-up apart (Exa, Tavily sent nothing anywhere), and no other App', async () => {
      const { id } = await lateJob('sara', 'exa');
      const { who } = await lateJob('mia', 'gmail');
      const [search] = await lateMine([id]);
      expect(search).toMatchObject({ apps: ['Exa'], lateApps: ['Exa'], searchApps: ['Exa'] });
      // A batch of both names every App, and marks only the search one as a search App
      const other = await started(who);
      await finishJob(other, 'failed', minutes(6), 'The relay was not there', 'ours');
      await keepReportTold(other, 'failed');
      await letGo(other, who, 'tavily');
      await letGo(other, who, 'gmail');
      const [mixed] = await lateMine([other]);
      expect(mixed.apps).toEqual(expect.arrayContaining(['Tavily', 'Gmail']));
      expect(mixed.searchApps).toEqual(['Tavily']);
    });

    it('offers it once, with the Apps that went out, after the first report was delivered, and never to a reader that did not ask for it', async () => {
      const { who, id } = await lateJob();
      // An older game (no accepts) is never sent the kind; neither is one that asks for something else
      expect((await mine([id])).map((report) => report.kind)).not.toContain('late');
      expect((await reportsToTell(200, NOW, { accepts: ['other'] })).filter((report) => report.jobId === id)).toEqual([]);
      const [late, ...rest] = await lateMine([id]);
      expect(rest).toEqual([]);
      expect(late).toMatchObject({ key: `computer-told:${id}:late:1`, seq: 1, kind: 'late', jobId: id, botId: who.brickId, matrixUserId: expect.stringContaining('sara-'), apps: ['Gmail'], lateApps: ['Gmail'], holdReleased: true, givenBack: true, effects: [], files: [] });
      // Told (said twice: the same), it is never offered again, and the ending's own mark is untouched
      const told = await prisma.computerJob.findUniqueOrThrow({ where: { id }, select: { endToldAt: true, lateToldAt: true } });
      expect(told.lateToldAt).toBeNull();
      // CodeRabbit 1: a confirmation that names no number marks nothing (it could belong to a batch offered after the one the reader was given)
      expect(await keepReportTold(id, 'late')).toBe(false);
      expect(await lateMine([id])).toHaveLength(1);
      expect(await keepReportTold(id, 'late', late.seq)).toBe(true);
      const once = await prisma.computerJob.findUniqueOrThrow({ where: { id }, select: { endToldAt: true, lateToldAt: true } });
      expect(once.lateToldAt).toBeInstanceOf(Date);
      expect(once.endToldAt).toEqual(told.endToldAt);
      expect(await keepReportTold(id, 'late', late.seq)).toBe(true);
      expect((await prisma.computerJob.findUniqueOrThrow({ where: { id }, select: { lateToldAt: true } })).lateToldAt).toEqual(once.lateToldAt);
      expect(await lateMine([id])).toEqual([]);
      // Nothing about it comes back as an ending either
      expect((await mine([id])).map((report) => report.kind)).toEqual([]);
    });

    it('one job with two Apps confirmed is one follow-up naming both, in the order confirmed, each once', async () => {
      const { who, id } = await lateJob();
      await letGo(id, who, 'slack', { at: new Date(LATER.getTime() + 60_000) });
      await letGo(id, who, 'gmail', { at: new Date(LATER.getTime() + 120_000) });
      const found = await lateMine([id]);
      expect(found).toHaveLength(1);
      expect(found[0].apps).toEqual(['Gmail', 'Slack']);
    });

    it('Opus: staggered confirmations of two Apps are BOTH told, each once, per batch: B is offered alone with its own key and number, A is never repeated; a run confirmed between the offer and the ack is the NEXT batch; an ack retry changes nothing', async () => {
      const { who, id } = await lateJob();
      const [first] = await lateMine([id]);
      expect(first).toMatchObject({ apps: ['Gmail'], seq: 1, key: `computer-told:${id}:late:1` });
      // The same batch is offered again as it was until it is confirmed, and B (confirmed after the offer, before the ack) waits for the next one
      await letGo(id, who, 'slack', { at: new Date(LATER.getTime() + 3_600_000) });
      expect((await lateMine([id])).map((report) => [report.seq, report.apps])).toEqual([[1, ['Gmail']]]);
      // Confirmed with the number it was given: exactly its runs are marked; said twice, the same
      expect(await keepReportTold(id, 'late', 1)).toBe(true);
      expect(await keepReportTold(id, 'late', 1)).toBe(true);
      const [second, ...rest] = await lateMine([id]);
      expect(rest).toEqual([]);
      expect(second).toMatchObject({ apps: ['Slack'], lateApps: ['Slack'], seq: 2, key: `computer-told:${id}:late:2` });
      expect(second.key).not.toBe(first.key);
      // A confirmation that is moved later (a charge that turns up rewrites the confirmation time) never makes a told App new again
      await prisma.$executeRaw`UPDATE "instant_runs" SET "detail" = jsonb_set("detail", '{lateEvidence,at}', to_jsonb(${new Date(LATER.getTime() + 9 * 3_600_000).toISOString()}::text)) WHERE "task_key" = ${id} AND "toolkit" = 'gmail'`;
      expect((await lateMine([id])).map((report) => report.apps)).toEqual([['Slack']]);
      expect(await keepReportTold(id, 'late', 2)).toBe(true);
      expect(await lateMine([id])).toEqual([]);
      // A third, much later (day 3): its own follow-up, number 3, once
      await letGo(id, who, 'notion', { at: new Date(LATER.getTime() + 3 * 86_400_000) });
      expect((await lateMine([id])).map((report) => [report.seq, report.apps])).toEqual([[3, ['Notion']]]);
      // The number of ANOTHER batch (or one that was never offered) marks nothing of this one
      expect(await keepReportTold(id, 'late', 1)).toBe(true);
      expect(await keepReportTold(id, 'late', 9)).toBe(true);
      expect((await lateMine([id])).map((report) => report.seq)).toEqual([3]);
      // CodeRabbit 1: a confirmation with no number marks NOTHING: a lost confirmation of batch 3 and a batch 4 offered since must never be settled by it (the run confirmed after the offer stays untold)
      await letGo(id, who, 'zoom', { at: new Date(LATER.getTime() + 4 * 86_400_000) });
      expect(await keepReportTold(id, 'late')).toBe(false);
      expect((await lateMine([id])).map((report) => [report.seq, report.apps])).toEqual([[3, ['Notion']]]);
      expect(await keepReportTold(id, 'late', 3)).toBe(true);
      expect((await lateMine([id])).map((report) => [report.seq, report.apps])).toEqual([[4, ['Zoom']]]);
      expect(await keepReportTold(id, 'late')).toBe(false);
      expect((await lateMine([id])).map((report) => report.seq)).toEqual([4]);
      expect(await keepReportTold(id, 'late', 4)).toBe(true);
      expect(await lateMine([id])).toEqual([]);
    });

    it('Dev desk: two readers at once never give one batch number to different runs: a reader waits for the job’s lock, then reads again, and the report names exactly the runs its number marks', async () => {
      const { who, id } = await lateJob();
      type Held = { pid: number; classid: number; objid: number; objsubid: number };
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: (held: Held) => void = () => undefined;
      const lockInfo = new Promise<Held>((resolve) => {
        locked = resolve;
      });
      // Reader 1, in the middle of its work: it holds the job's lock, tags run A with batch 1, and run X is confirmed before it lets go. Its transaction outlives the wait below
      const reader1 = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`computer:late-batch:${id}`}, 0))`;
          const mine = (await tx.$queryRaw<Held[]>`SELECT pg_backend_pid() AS pid, classid::int AS classid, objid::int AS objid, objsubid::int AS objsubid FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()`)[0];
          locked(mine);
          await hold;
          await tx.$executeRaw`UPDATE "instant_runs" SET "detail" = jsonb_set("detail", '{lateBatch}', '1'::jsonb) WHERE "task_key" = ${id} AND "toolkit" = 'gmail'`;
        },
        { timeout: 15_000, maxWait: 15_000 },
      );
      let reader2: Promise<Awaited<ReturnType<typeof lateMine>>> | null = null;
      try {
        // If the holder fails before it has the lock, THIS fails with its error (never a wait that does not end)
        const mine = await Promise.race([lockInfo, reader1.then(() => Promise.reject(new Error('the holder ended before it took the lock')))]);
        // CodeRabbit E: both ways reader 2 can end are observed the moment it starts, so a read that rejects before it reaches the lock fails THIS test with its own error at once (never a poll that times out, never an unhandled rejection)
        const outcome: { state: 'pending' | 'fulfilled' | 'rejected'; error?: unknown } = { state: 'pending' };
        reader2 = lateMine([id]);
        reader2.then(
          () => {
            outcome.state = 'fulfilled';
          },
          (error: unknown) => {
            outcome.state = 'rejected';
            outcome.error = error;
          },
        );
        // Reader 2 is proven to be WAITING for that very lock (a backend that is not granted the advisory lock the holder has): no timer; it fails if reader 2 finishes first, rejects first, or if nobody ever waits
        const deadline = Date.now() + 5_000;
        for (;;) {
          const waiting = (await prisma.$queryRaw<Array<{ n: number }>>`
            SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid::int = ${mine.classid} AND objid::int = ${mine.objid} AND objsubid::int = ${mine.objsubid} AND pid <> ${mine.pid}`)[0].n;
          if (waiting > 0) break;
          if (outcome.state === 'rejected') throw outcome.error;
          if (outcome.state === 'fulfilled') throw new Error('reader 2 finished without waiting for the job’s lock');
          if (Date.now() > deadline) throw new Error('reader 2 never waited for the job’s lock');
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(outcome.state).toBe('pending');
        await letGo(id, who, 'slack', { at: new Date(LATER.getTime() + 60_000) });
        release();
        await reader1;
        const found = await reader2;
        // It read again under the lock: batch 1 is A alone (as reader 1 wrote it), and X is not in it
        expect(found.map((report) => [report.seq, report.apps])).toEqual([[1, ['Gmail']]]);
        expect((await prisma.instantRun.findFirstOrThrow({ where: { taskKey: id, toolkit: 'slack' } })).detail).not.toHaveProperty('lateBatch');
        // Its confirmation marks A and only A; X is then offered as batch 2, never lost and never named twice
        expect(await keepReportTold(id, 'late', 1)).toBe(true);
        expect((await lateMine([id])).map((report) => [report.seq, report.apps])).toEqual([[2, ['Slack']]]);
      } finally {
        // Always: the holder is let go, and everything that was started is joined, without hiding the failure above
        release();
        await Promise.allSettled([reader1, reader2 ?? Promise.resolve()]);
      }
    });

    it('a follow-up that can never be delivered ends its batch for good, and the next batch still comes', async () => {
      const { who, id } = await lateJob();
      const [first] = await lateMine([id]);
      expect(await keepReportTold(id, 'late', first.seq, { delivered: false, why: 'no_chat' })).toBe(true);
      expect(await lateMine([id])).toEqual([]);
      await letGo(id, who, 'slack', { at: new Date(LATER.getTime() + 60_000) });
      expect((await lateMine([id])).map((report) => [report.seq, report.apps])).toEqual([[2, ['Slack']]]);
    });

    it('Opus: a malformed confirmation time on one let-go run never stops the others, nor a pending ending report; and a follow-up that cannot be read at all is isolated (Sentry told once, the ending still listed)', async () => {
      const bad = await lateJob('sara');
      await prisma.$executeRaw`UPDATE "instant_runs" SET "detail" = jsonb_set("detail", '{lateEvidence,at}', '"not a time"') WHERE "task_key" = ${bad.id}`;
      const good = await lateJob('omar');
      // A pending ending report of another job, listed in the same GET
      const ending = await started(await person('lena'), 'Ending');
      await finishJob(ending, 'done', minutes(9));
      const listed = await reportsToTell(200, NOW, { accepts: ['late'] });
      expect(listed.filter((report) => report.jobId === bad.id)).toEqual([]);
      expect(listed.filter((report) => report.kind === 'late').map((report) => report.jobId)).toEqual([good.id]);
      expect(listed.filter((report) => report.kind === 'done').map((report) => report.jobId)).toEqual([ending]);
      // The follow-up cannot be read at all: it is left out, Sentry is told, the ending is still listed
      const spy = (words.appLabel as jest.Mock).mockImplementation(() => {
        throw new Error('late look broke');
      });
      const captured = Sentry.captureException as jest.Mock;
      captured.mockClear();
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const alone = await reportsToTell(200, NOW, { accepts: ['late'] });
        expect(alone.filter((report) => report.kind === 'late')).toEqual([]);
        expect(alone.filter((report) => report.kind === 'done').map((report) => report.jobId)).toEqual([ending]);
        expect(captured).toHaveBeenCalledTimes(1);
        expect(captured).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ tags: expect.objectContaining({ area: 'computer', step: 'late_reports' }) }));
      } finally {
        spy.mockImplementation(((jest.requireActual('@/lib/task-receipt-words') as typeof words).appLabel) as never);
        quiet.mockRestore();
      }
    });

    it('both arrival orders: confirmed before the first report was told, it waits for that report and is offered after it; confirmed after, at once', async () => {
      const who = await person('sara');
      const id = await started(who);
      await finishJob(id, 'failed', minutes(6), 'The relay was not there', 'ours');
      await letGo(id, who, 'gmail');
      // The first report is not told yet: this follows it, never leads it
      expect(await lateMine([id])).toEqual([]);
      expect((await mine([id])).map((report) => report.kind)).toEqual(['failed']);
      await keepReportTold(id, 'failed');
      expect((await lateMine([id])).map((report) => report.apps)).toEqual([['Gmail']]);
      // The other order (the first report delivered first, the confirmation later) is the one every other test here uses
      const { id: second } = await lateJob('omar');
      expect((await lateMine([second])).map((report) => report.kind)).toEqual(['late']);
    });

    it('a person who never got the first report (it could not be delivered) is never told, and a reply that could not be delivered still ends it for good', async () => {
      const { id } = await lateJob('sara');
      await prisma.computerJob.update({ where: { id }, data: { endUndeliverableAt: minutes(7), endUndeliverableWhy: 'no_chat' } });
      expect(await lateMine([id])).toEqual([]);
      // Told as undeliverable: the follow-up is also over (never offered again)
      const { id: other } = await lateJob('omar');
      const [offered] = await lateMine([other]);
      expect(offered).toBeDefined();
      expect(await keepReportTold(other, 'late', offered.seq, { delivered: false, why: 'no_chat' })).toBe(true);
      expect(await lateMine([other])).toEqual([]);
    });

    it('never for an App the log said failed, one nobody could confirm, one that was charged, one not let go, or a confirmation from before this shipped', async () => {
      // One person each: a person's month only gives back so many (a later one would not be "given back" for that reason, not the one under test)
      const make = async (name: string) => {
        const who = await person(name);
        const id = await started(who);
        await finishJob(id, 'failed', minutes(6), 'The relay was not there', 'ours');
        await keepReportTold(id, 'failed');
        // It is the sort of job that WOULD be offered: given back, first report told
        expect((await prisma.computerGiveBackDecision.findUniqueOrThrow({ where: { jobId: id } })).state).toBe('given');
        return { who, id };
      };
      const none = await make('p1');
      const failed = await make('p2');
      const charged = await make('p3');
      const held = await make('p4');
      const ran = await make('p5');
      const early = await make('p6');
      // No log said anything
      await prisma.instantRun.create({
        data: { runKey: `k-${randomUUID()}`, botId: none.who.brickId, personId: none.who.id, taskKey: none.id, toolSlug: 'GMAIL_SEND', toolkit: 'gmail', argsHash: 'h', priceVersion: 'v', topMicros: BigInt(1), holdMicros: BigInt(1), state: 'failed', reason: 'unclear', customerState: 'released', customerMicros: BigInt(0), detail: { noLog: true, releasedUnconfirmed: true }, providerUserId: 'u' } as never,
      });
      await letGo(failed.id, failed.who, 'gmail', { status: 'failed' });
      await letGo(charged.id, charged.who, 'gmail', { customerState: 'charged', customerMicros: 10_000 });
      await letGo(held.id, held.who, 'gmail', { customerState: 'held' });
      await letGo(ran.id, ran.who, 'gmail', { state: 'succeeded', reason: 'ok' });
      await letGo(early.id, early.who, 'gmail', { at: new Date(SINCE.getTime() - 60_000) });
      expect(await lateMine([none.id, failed.id, charged.id, held.id, ran.id, early.id])).toEqual([]);
    });

    it('Release desk: ANY job gets it, whatever became of its computer: one that ended well, one the agent gave up on (the person paid for its time), a quick one with no minutes counted, and a given-back one; givenBack says which', async () => {
      const done = await person('p1');
      const doneId = await started(done);
      await finishJob(doneId, 'done', minutes(9));
      await keepReportTold(doneId, 'done');
      await letGo(doneId, done, 'gmail', { at: new Date(LATER.getTime() + 60_000) });
      const gaveUp = await person('p2');
      const gaveUpId = await started(gaveUp);
      await finishJob(gaveUpId, 'failed', minutes(6), 'Out of turns', 'agent');
      await keepReportTold(gaveUpId, 'failed');
      await letGo(gaveUpId, gaveUp, 'slack', { at: new Date(LATER.getTime() + 120_000) });
      const quick = await person('p3');
      const quickId = await started(quick);
      await finishJob(quickId, 'done', NOW);
      await keepReportTold(quickId, 'done');
      await prisma.meterEvent.deleteMany({ where: { eventId: `computer:${quickId}:time` } });
      await prisma.computerJob.update({ where: { id: quickId }, data: { secondsRun: 0 } });
      await prisma.computerGiveBackDecision.deleteMany({ where: { jobId: quickId } });
      await letGo(quickId, quick, 'notion', { at: new Date(LATER.getTime() + 180_000) });
      const given = await lateJob('p4');
      const found = await lateMine([doneId, gaveUpId, quickId, given.id]);
      // Oldest confirmation first
      expect(found.map((report) => [report.jobId, report.apps, report.givenBack])).toEqual([
        [given.id, ['Gmail'], true],
        [doneId, ['Gmail'], false],
        [gaveUpId, ['Slack'], false],
        [quickId, ['Notion'], false],
      ]);
      // The same rules for all of them: told once (ack), never twice; the ending's own marks are untouched
      for (const report of found) {
        expect(await keepReportTold(report.jobId, 'late', report.seq)).toBe(true);
      }
      expect(await lateMine([doneId, gaveUpId, quickId, given.id])).toEqual([]);
      // A done job whose App was charged, or whose first report was never delivered, is not told either
      const charged = await person('p5');
      const chargedId = await started(charged);
      await finishJob(chargedId, 'done', minutes(9));
      await keepReportTold(chargedId, 'done');
      await letGo(chargedId, charged, 'gmail', { customerState: 'charged', customerMicros: 10_000 });
      const untold = await person('p6');
      const untoldId = await started(untold);
      await finishJob(untoldId, 'done', minutes(9));
      await letGo(untoldId, untold, 'gmail');
      expect(await lateMine([chargedId, untoldId])).toEqual([]);
    });

    it('never for a job with a call on the person’s own key, a refund still pending, or a deleted Brick', async () => {
      const own = await lateJob('sara');
      await prisma.computerJobFault.create({ data: { jobId: own.id, turn: null, run: null, callId: OWN_KEY_CALL_MARK, kind: 'answered', reason: 'own_key', source: ORBIT_SOURCE, route: null, providerStatus: null, at: NOW } });
      const owed = await lateJob('lena');
      await prisma.computerRefundObligation.create({ data: { jobId: owed.id, personId: owed.who.id, holdKey: `h-${randomUUID()}`, refundKey: `r-${randomUUID()}`, amountMicros: BigInt(30_000), state: 'owed' } });
      const gone = await lateJob('omar');
      await deleteBrick(gone.who.brickId, gone.who.id);
      expect(await lateMine([own.id, owed.id, gone.id])).toEqual([]);
      // The same job offered once the refund is acknowledged: a pending refund only delays it
      await prisma.computerRefundObligation.updateMany({ where: { jobId: owed.id }, data: { state: 'acknowledged' } });
      expect((await lateMine([owed.id])).map((report) => report.kind)).toEqual(['late']);
    });

    it('Opus: jobs that are not eligible yet, ahead of an eligible one, never crowd it out: size 1 with four ineligible jobs (older confirmations) ahead of one eligible job still offers the eligible one', async () => {
      const make = async (name: string, at: Date) => {
        const who = await person(name);
        const id = await started(who);
        await finishJob(id, 'failed', minutes(6), 'The relay was not there', 'ours');
        await keepReportTold(id, 'failed');
        await letGo(id, who, 'gmail', { at });
        return { who, id };
      };
      const crowd: string[] = [];
      for (let n = 0; n < 4; n++) {
        const one = await make(`crowd${n}`, new Date(LATER.getTime() + n * 60_000));
        // A refund still owed back: dropped for now (it may be offered later), and never marked
        await prisma.computerRefundObligation.create({ data: { jobId: one.id, personId: one.who.id, holdKey: `h-${randomUUID()}`, refundKey: `r-${randomUUID()}`, amountMicros: BigInt(30_000), state: 'owed' } });
        crowd.push(one.id);
      }
      const eligible = await make('eligible', new Date(LATER.getTime() + 60 * 60_000));
      const offered = (await reportsToTell(1, NOW, { accepts: ['late'] })).filter((report) => report.kind === 'late');
      expect(offered.map((report) => report.jobId)).toEqual([eligible.id]);
      // The ones never offered are still waiting, not lost: once their refunds are acknowledged they are offered, oldest first
      await prisma.computerRefundObligation.updateMany({ where: { jobId: { in: crowd } }, data: { state: 'acknowledged' } });
      expect((await reportsToTell(1, NOW, { accepts: ['late'] })).filter((report) => report.kind === 'late').map((report) => report.jobId)).toEqual([crowd[0]]);
      // What can never change is not even read: a job whose decision is no give-back, one with a call on the person's own key, one whose Brick is gone
      const own = await make('ownkey', new Date(LATER.getTime() - 60_000));
      await prisma.computerJobFault.create({ data: { jobId: own.id, turn: null, run: null, callId: OWN_KEY_CALL_MARK, kind: 'answered', reason: 'own_key', source: ORBIT_SOURCE, route: null, providerStatus: null, at: NOW } });
      expect((await reportsToTell(200, NOW, { accepts: ['late'] })).filter((report) => report.jobId === own.id)).toEqual([]);
    });

    it('CodeRabbit 2: a time that LOOKS right but is not a real moment (31 February, 29 February of a year that has none, a 25th hour, month 13, year 0) is left out, never an error: every other follow-up is still listed, and a real leap day is kept', async () => {
      const bad: Array<[string, string]> = [['b1', '2026-02-31T12:00:00Z'], ['b2', '2027-02-29T12:00:00Z'], ['b3', '2026-04-31T12:00:00Z'], ['b4', '2026-13-01T12:00:00Z'], ['b5', '2026-11-22T25:00:00Z'], ['b6', '2026-11-22T12:60:00Z'], ['b7', '0000-11-22T12:00:00Z'], ['b8', '2100-02-29T12:00:00Z']];
      const badIds: string[] = [];
      for (const [name, at] of bad) {
        const one = await lateJob(name);
        await prisma.$executeRaw`UPDATE "instant_runs" SET "detail" = jsonb_set("detail", '{lateEvidence,at}', to_jsonb(${at}::text)) WHERE "task_key" = ${one.id}`;
        badIds.push(one.id);
      }
      const good = await lateJob('okay');
      const leap = await lateJob('leap');
      await prisma.$executeRaw`UPDATE "instant_runs" SET "detail" = jsonb_set("detail", '{lateEvidence,at}', to_jsonb(${'2028-02-29T10:00:00Z'}::text)) WHERE "task_key" = ${leap.id}`;
      const listed = await lateMine([...badIds, good.id, leap.id]);
      expect(listed.map((report) => report.jobId)).toEqual([good.id, leap.id]);
    });

    it('CodeRabbit 3: a deploy record that exists but is not a moment is repaired once, and the value actually stored is the cutoff of every look: a poll never takes its own time', async () => {
      await prisma.$executeRaw`UPDATE "app_settings" SET "value" = '"not a time"'::jsonb WHERE "key" = 'computer_late_report_since'`;
      const before = await lateJob('sara');
      const after = await lateJob('omar');
      await prisma.instantRun.updateMany({ where: { taskKey: before.id }, data: { detail: { noLog: true, releasedUnconfirmed: true, lateEvidence: { status: 'success', chargeMicros: 0, at: minutes(-30).toISOString() } } } });
      await prisma.instantRun.updateMany({ where: { taskKey: after.id }, data: { detail: { noLog: true, releasedUnconfirmed: true, lateEvidence: { status: 'success', chargeMicros: 0, at: minutes(30).toISOString() } } } });
      // The first look repairs it to its own time (NOW): the one confirmed before it is never offered, the one after it is
      expect((await reportsToTell(200, NOW, { accepts: ['late'] })).filter((report) => report.kind === 'late' && [before.id, after.id].includes(report.jobId)).map((report) => report.jobId)).toEqual([after.id]);
      expect(await prisma.appSetting.findUnique({ where: { key: 'computer_late_report_since' } })).toMatchObject({ value: NOW.toISOString() });
      // A later look (an hour on) uses the stored value, not its own time: the same job is still offered, the earlier one still is not
      expect((await reportsToTell(200, minutes(60), { accepts: ['late'] })).filter((report) => report.kind === 'late' && [before.id, after.id].includes(report.jobId)).map((report) => report.jobId)).toEqual([after.id]);
      expect(await prisma.appSetting.findUnique({ where: { key: 'computer_late_report_since' } })).toMatchObject({ value: NOW.toISOString() });
    });

    it('CodeRabbit 4: jobs that are blocked (a refund still owed) never fill the pages a look reads: with pages of 2 and only 2 pages read, six blocked jobs ahead of an eligible one still let it through', async () => {
      const blocked: string[] = [];
      for (let index = 0; index < 6; index++) {
        const one = await lateJob(`blk${index}`);
        await prisma.instantRun.updateMany({ where: { taskKey: one.id }, data: { detail: { noLog: true, releasedUnconfirmed: true, lateEvidence: { status: 'success', chargeMicros: 0, at: new Date(LATER.getTime() + index * 60_000).toISOString() } } } });
        await prisma.computerRefundObligation.create({ data: { jobId: one.id, personId: one.who.id, holdKey: `h-${randomUUID()}`, refundKey: `r-${randomUUID()}`, amountMicros: BigInt(30_000), state: 'owed' } });
        blocked.push(one.id);
      }
      const eligible = await lateJob('open');
      await prisma.instantRun.updateMany({ where: { taskKey: eligible.id }, data: { detail: { noLog: true, releasedUnconfirmed: true, lateEvidence: { status: 'success', chargeMicros: 0, at: new Date(LATER.getTime() + 3_600_000).toISOString() } } } });
      lateLimits.page = 2;
      lateLimits.pages = 2;
      try {
        expect((await lateMine([...blocked, eligible.id])).map((report) => report.jobId)).toEqual([eligible.id]);
      } finally {
        lateLimits.page = 200;
        lateLimits.pages = 25;
      }
    });

    it('CodeRabbit 5: only a REAL debt blocks the follow-up: a paid job whose settled computer hold is kept (no give-back) is told; one that is being given back and still owes is not, until the books acknowledge it', async () => {
      const hold = (jobId: string, personId: string, over: { customer?: number; refunded?: number } = {}) =>
        prisma.creditHold.create({ data: { holdKey: `hold-${randomUUID()}`, personId, category: 'computers', chargeClass: 'computer_job', jobKey: jobId, state: 'settled', amountMicros: BigInt(40_000), customerMicros: BigInt(over.customer ?? 30_000), refundedMicros: BigInt(over.refunded ?? 0), expiresAt: new Date('2030-01-01T00:00:00Z') } });
      // A paid job (the job did not fail on our side, no decision to give back), its hold settled with the charge kept
      const paid = await lateJob('paid');
      await prisma.computerGiveBackDecision.deleteMany({ where: { jobId: paid.id } });
      await hold(paid.id, paid.who.id);
      // A job refused any give-back keeps its charge too
      const refused = await lateJob('refused');
      await hold(refused.id, refused.who.id);
      await prisma.computerGiveBackDecision.upsert({ where: { jobId: refused.id }, update: { state: 'refused', basis: 'person_caused' }, create: { jobId: refused.id, personId: refused.who.id, state: 'refused', basis: 'person_caused', judgedTurns: [] } });
      // A job that IS being given back, its hold not refunded yet and no obligation written: owed
      const owing = await lateJob('owing');
      await hold(owing.id, owing.who.id);
      await prisma.computerGiveBackDecision.upsert({ where: { jobId: owing.id }, update: { state: 'given', basis: 'universe_fault' }, create: { jobId: owing.id, personId: owing.who.id, state: 'given', basis: 'universe_fault', judgedTurns: [] } });
      const listed = (await lateMine([paid.id, refused.id, owing.id])).map((report) => report.jobId).sort();
      expect(listed).toEqual([paid.id, refused.id].sort());
      // The books acknowledge the refund (the hold has come back): it is offered
      await prisma.creditHold.updateMany({ where: { jobKey: owing.id }, data: { refundedMicros: BigInt(30_000) } });
      expect((await lateMine([owing.id])).map((report) => report.jobId)).toEqual([owing.id]);
    });

    it('CodeRabbit 6: a run of ANOTHER person or Brick that merely shares the job’s id as its task key never enters the batch, never gives its App a name in the report, and is never marked by the ack', async () => {
      const { who, id } = await lateJob('sara');
      const stranger = await person('mallory');
      await letGo(id, stranger, 'zoom', { at: new Date(LATER.getTime() + 60_000) });
      // CodeRabbit F: and a run of a SECOND Brick of the SAME person (so only the Brick differs: the person filter alone would let it in)
      const second = await createBrick({ ownerId: who.id, name: 'Second Brick' });
      await letGo(id, { id: who.id, brickId: second.id }, 'notion', { at: new Date(LATER.getTime() + 120_000) });
      const [report] = await lateMine([id]);
      expect(report).toMatchObject({ apps: ['Gmail'], seq: 1 });
      expect(await keepReportTold(id, 'late', 1)).toBe(true);
      for (const toolkit of ['zoom', 'notion']) {
        const foreign = await prisma.instantRun.findFirstOrThrow({ where: { taskKey: id, toolkit } });
        expect(foreign.detail).not.toHaveProperty('lateBatch');
        expect(foreign.detail).not.toHaveProperty('lateToldAt');
      }
      // Told once: nothing of the job is offered again
      expect(await lateMine([id])).toEqual([]);
    });

    it('CodeRabbit 7: the Apps are named in the order they were confirmed when the follow-up was offered, and a retry of the same report says the same in the same order even if a confirmation time moves meanwhile', async () => {
      const { who, id } = await lateJob();
      await letGo(id, who, 'slack', { at: new Date(LATER.getTime() + 60_000) });
      await letGo(id, who, 'notion', { at: new Date(LATER.getTime() + 120_000) });
      const [first] = await lateMine([id]);
      expect(first.apps).toEqual(['Gmail', 'Slack', 'Notion']);
      // The executor moves a confirmation time (a charge that turns up later rewrites it): Gmail now looks the newest, and the same report is asked for again
      await prisma.$executeRaw`UPDATE "instant_runs" SET "detail" = jsonb_set("detail", '{lateEvidence,at}', to_jsonb(${new Date(LATER.getTime() + 9 * 3_600_000).toISOString()}::text)) WHERE "task_key" = ${id} AND "toolkit" = 'gmail'`;
      const [again] = await lateMine([id]);
      expect(again).toMatchObject({ key: first.key, seq: first.seq, apps: ['Gmail', 'Slack', 'Notion'], lateApps: ['Gmail', 'Slack', 'Notion'] });
    });

    it('says nothing is told for an unknown job, and a confirmation sent before the deploy record exists keeps the time of the first look', async () => {
      expect(await keepReportTold(randomUUID(), 'late')).toBe(false);
      await prisma.appSetting.deleteMany({ where: { key: 'computer_late_report_since' } });
      const { id } = await lateJob('sara');
      // The confirmation is from before this first look (an hour before NOW): never offered, and the look is kept
      const run = await prisma.instantRun.findFirstOrThrow({ where: { taskKey: id } });
      await prisma.instantRun.update({ where: { id: run.id }, data: { detail: { noLog: true, releasedUnconfirmed: true, lateEvidence: { status: 'success', chargeMicros: 0, at: minutes(-60).toISOString() } } } });
      expect(await lateMine([id])).toEqual([]);
      expect(await prisma.appSetting.findUnique({ where: { key: 'computer_late_report_since' } })).toMatchObject({ value: NOW.toISOString() });
    });
  });
});
