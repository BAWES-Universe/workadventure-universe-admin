/**
 * The door for the Brick's own steps on its computer (lib/computer-hands): one seamless Brick, slice 1. Against a real database, and
 * with the steps' own shell run for real in a throwaway home folder, so "once", "ended with everything it started" and "never starts
 * late" are proved on real processes, not on the words of a command. Needs Linux (flock, setsid, /proc) and python3. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-hands-db.test.ts --runInBand
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests, type ExecResult } from '@/lib/computer-provider';
import { isFenceCheckCommand } from '@/lib/computer-fence-script';
import { beatJob, claimJob, computerView, finishJob, giveComputer, moveOldJobs, requestHandoverAs, runnableJobsPage, startJob, stopJobFor, sweepComputers, takeOver } from '@/lib/computer';
import { HANDS_TELL_GRACE_MS, keepReportTold, OPT_IN_KINDS, reportsToTell } from '@/lib/computer-report';
import { pauseJob, resumeJob } from '@/lib/computer-job-controls';
import { authorizeHandsCall, releaseModelCall, settleModelCall } from '@/lib/computer-calls';
import { tellingsToTell } from '@/lib/computer-tellings';
import { answerWait } from '@/lib/computer-hands-wait';
import { prepareJob, startTurn } from '@/lib/computer-broker';
import { handStep, type HandAction, type HandStep } from '@/lib/computer-hands';
import { readRecord, writeRecord } from '@/lib/computer-hands-record';
import { gateCommand, runCommand } from '@/lib/computer-hands-script';
import { POST as stepRoute } from '@/app/api/computer/jobs/[jobId]/step/route';
import { POST as sweepRoute } from '@/app/api/computer/sweep/route';
import { POST as reportsRoute } from '@/app/api/computer/jobs/reports/route';
import { machineDoesSignIns } from '../helpers/working-signins';

const run = process.env.ROLES_DB_TEST === 'yes' && process.platform === 'linux' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date();
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const people: string[] = [];
let made = 0;
const env = process.env.COMPUTER_PROVIDER;
let fake: FakeComputerProvider;
let home: string;
/** Commands of ours the pretend computer is to drop without an answer (a test sets this). */
let unanswered: (command: string) => boolean;

/** The steps' shell really runs, in the throwaway home; everything else is answered as the pretend computer does. */
const onRealShell = (command: string): Promise<Partial<ExecResult>> =>
  new Promise((resolve) => {
    execFile('bash', ['-c', command], { env: { ...process.env, HOME: home }, maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ stdout, stderr, exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0 }),
    );
  });

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  return { id: user.id, brickId: brick.id };
}

const wipe = async () => {
  await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
  await prisma.meterEvent.deleteMany({});
  await prisma.meterReservation.deleteMany({});
  await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits'] } } });
};

/** A running job whose Brick does its own steps, claimed as the bot server claims it. */
async function working(name = 'sara', hands = true) {
  const sara = await person(name);
  await giveComputer(sara.brickId, sara.id);
  const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Job', hands }, NOW);
  if (!started.ok || started.job.status !== 'running') throw new Error('the job did not start running');
  const jobId = started.job.id;
  const claimed = await claimJob(jobId, { run: 'run-1', seen: 0 });
  if (!claimed.ok) throw new Error('the job was not claimed');
  const epoch = claimed.epoch;
  const step = async (action: HandAction, stepId: string = randomUUID(), more: { generation?: number; epoch?: number; purpose?: string } = {}) =>
    handStep(jobId, { epoch: more.epoch ?? epoch, generation: more.generation ?? (await generationOf(jobId)), stepId, action, ...(more.purpose ? { purpose: more.purpose } : {}) });
  const done = async (action: HandAction, stepId?: string): Promise<HandStep> => {
    const result = await step(action, stepId);
    if (!result.ok) throw new Error(`the step was refused: ${result.reason}`);
    return result.step;
  };
  return { sara, jobId, epoch, step, done };
}

const generationOf = async (jobId: string) => (await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).controlGeneration;
const rowOf = (jobId: string, stepId: string) => prisma.computerHandStep.findUniqueOrThrow({ where: { jobId_stepId: { jobId, stepId } } });

/** Whether a process is still doing anything (a dead one not yet collected is not). */
const alive = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2)[0]);
  } catch {
    return false;
  }
};

/** A command that leaves three programs: a child, one in a session of its own, and itself. Their numbers are written down. */
const tree = (file: string) => `sleep 60 & echo $! >> ${file}; setsid sleep 60 > /dev/null 2>&1 & echo $! >> ${file}; echo $$ >> ${file}; wait`;
/** The same, left behind by a command that finishes at once. */
const leftBehind = (file: string) => `nohup sleep 60 > /dev/null 2>&1 & echo $! >> ${file}; setsid sleep 60 > /dev/null 2>&1 & echo $! >> ${file}; echo started`;

async function pidsIn(file: string, count: number): Promise<number[]> {
  for (let i = 0; i < 100; i++) {
    const path = join(home, file);
    const pids = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(Number) : [];
    if (pids.length >= count) return pids;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the command did not start its programs');
}

run('the Brick’s own steps on its computer, in a real database and a real shell', () => {
  jest.setTimeout(60_000);

  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    process.env.BOT_SERVICE_TOKEN = process.env.BOT_SERVICE_TOKEN || 'service-secret-for-tickets';
  });
  beforeEach(async () => {
    await wipe();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    home = mkdtempSync(join(tmpdir(), 'hands-'));
    unanswered = () => false;
    fake = new FakeComputerProvider();
    machineDoesSignIns(fake);
    const usual = fake.execAnswer;
    fake.execAnswer = async (command) => {
      if (unanswered(command)) throw new Error('no answer');
      if (command.startsWith('# universe-hand')) return onRealShell(command);
      return isFenceCheckCommand(command) ? { stdout: 'remaining=0\n' } : usual(command);
    };
    setComputerProviderForTests(fake);
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
  });
  afterEach(async () => {
    // Nothing a test started is left running: every job's steps are ended as a Stop ends them
    unanswered = () => false;
    for (const job of await prisma.computerJob.findMany({ where: { personId: { in: people }, status: { in: ['running', 'waiting', 'queued'] } }, select: { id: true } })) await finishJob(job.id, 'done');
    rmSync(home, { recursive: true, force: true });
  });
  afterAll(async () => {
    await wipe();
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('runs a command and records who it was for and why, never what it said', async () => {
    const { sara, jobId, step } = await working();
    const result = await step({ kind: 'run', command: 'echo private-words; echo oops >&2; exit 3' }, 'one', { purpose: 'check' });
    expect(result).toEqual({ ok: true, step: { state: 'done', exitCode: 3, stdout: 'private-words\n', stderr: 'oops\n' } });
    const row = await rowOf(jobId, 'one');
    expect(row).toMatchObject({ personId: sara.id, purpose: 'check', kind: 'run', state: 'done', outcome: { exitCode: 3 }, seq: 1 });
    expect(JSON.stringify(row)).not.toContain('private-words');
  });

  it('runs a step id once: asked again it answers what happened, and another command under it is refused', async () => {
    const { step } = await working();
    const action: HandAction = { kind: 'run', command: 'echo x >> count; wc -l < count' };
    expect(await step(action, 'once')).toMatchObject({ ok: true, step: { state: 'done', stdout: '1\n' } });
    expect(await step(action, 'once')).toMatchObject({ ok: true, step: { state: 'done', replayed: true, stdout: '1\n' } });
    expect(readFileSync(join(home, 'count'), 'utf8')).toBe('x\n');
    expect(await step({ kind: 'run', command: 'echo y >> count' }, 'once')).toEqual({ ok: false, reason: 'reused' });
  });

  it('never runs again a command whose answer was lost: it looks', async () => {
    const { step } = await working();
    const action: HandAction = { kind: 'run', command: 'echo x >> count' };
    unanswered = (command) => command.startsWith('# universe-hand run');
    expect(await step(action, 'lost')).toEqual({ ok: true, step: { state: 'unknown' } });
    unanswered = () => false;
    // It never reached the computer: still not started again, and told so rather than "done"
    expect(await step(action, 'lost')).toMatchObject({ ok: true, step: { state: 'running', replayed: true } });
    expect(existsSync(join(home, 'count'))).toBe(false);
  });

  it('refuses an older worker, an older generation and a job no agent-free Brick does, and the old path refuses its own side', async () => {
    const { jobId, epoch, step } = await working();
    expect(await step({ kind: 'run', command: 'true' }, 'a', { epoch: epoch + 1 })).toEqual({ ok: false, reason: 'superseded' });
    expect(await step({ kind: 'run', command: 'true' }, 'b', { generation: (await generationOf(jobId)) + 1 })).toEqual({ ok: false, reason: 'control_changed' });
    const next = await claimJob(jobId, { run: 'run-2', seen: epoch }, minutes(10));
    expect(next.ok).toBe(true);
    expect(await step({ kind: 'run', command: 'true' }, 'c')).toEqual({ ok: false, reason: 'superseded' });
    // no agent turn and no model key for this job
    const said = next.ok ? next.epoch : 0;
    expect(await startTurn(jobId, 'hello', undefined, { epoch: said })).toEqual({ ok: false, reason: 'not_running' });
    expect(await prepareJob(jobId, 'https://bot-server.example.test', NOW, { epoch: said })).toEqual({ ok: false, reason: 'not_running' });
    expect((await runnableJobsPage(50)).jobs.map((job) => job.jobId)).not.toContain(jobId);
    expect((await runnableJobsPage(50, null, true)).jobs.map((job) => job.jobId)).toContain(jobId);
    // With where to answer, for a bot server that takes the job up
    expect((await runnableJobsPage(50, null, true)).jobs.find((job) => job.jobId === jobId)).toMatchObject({ asked: { userId: expect.any(String), isGuest: false, room: null, ownerEpoch: expect.any(Number) } });
    // and the other way round: a job an agent works has no door
    const old = await working('omar', false);
    expect(await old.step({ kind: 'run', command: 'true' })).toEqual({ ok: false, reason: 'not_running' });
    expect((await runnableJobsPage(50, null, true)).jobs.map((job) => job.jobId)).not.toContain(old.jobId);
  });

  it('a long command goes on in the background, is looked at, and is ended with everything it started', async () => {
    const { jobId, done } = await working();
    expect(await done({ kind: 'run', command: tree('pids'), background: true }, 'long')).toEqual({ state: 'running', stdout: '', stderr: '' });
    const pids = await pidsIn('pids', 3);
    expect(pids.every(alive)).toBe(true);
    expect(await done({ kind: 'check', of: 'long', waitSeconds: 0 })).toMatchObject({ state: 'running' });
    expect(await done({ kind: 'end', of: 'long' })).toEqual({ state: 'done' });
    expect(pids.filter(alive)).toEqual([]);
    expect((await rowOf(jobId, 'long')).state).toBe('cut');
    expect(await done({ kind: 'check', of: 'long' })).toMatchObject({ state: 'cut' });
  });

  it('a command past its time is ended', async () => {
    const { done } = await working();
    expect(await done({ kind: 'run', command: 'echo begun; sleep 60', timeoutSeconds: 1 })).toMatchObject({ state: 'done', timedOut: true, stdout: 'begun\n' });
  });

  it.each([
    ['Stop', async (at: Awaited<ReturnType<typeof working>>) => void (await stopJobFor(at.sara.brickId, at.sara.id, minutes(1)))],
    ['Pause', async (at: Awaited<ReturnType<typeof working>>) => void (await pauseJob(at.sara.brickId, at.sara.id, at.jobId, minutes(1)))],
    ['Take over', async (at: Awaited<ReturnType<typeof working>>) => void expect((await takeOver(at.sara.brickId, at.sara.id, minutes(1))).ok).toBe(true)],
    ['the job ending', async (at: Awaited<ReturnType<typeof working>>) => void (await finishJob(at.jobId, 'done'))],
  ])('%s ends what is running, and what a finished command left behind', async (_name, decide) => {
    const at = await working();
    await at.done({ kind: 'run', command: tree('running'), background: true }, 'long');
    await at.done({ kind: 'run', command: leftBehind('behind') }, 'short');
    const pids = [...(await pidsIn('running', 3)), ...(await pidsIn('behind', 2))];
    expect(pids.every(alive)).toBe(true);
    await decide(at);
    expect(pids.filter(alive)).toEqual([]);
    expect((await rowOf(at.jobId, 'long')).state).toBe('cut');
    expect((await rowOf(at.jobId, 'short')).state).toBe('done');
    expect((await at.step({ kind: 'run', command: 'echo after >> after' }, 'late')).ok).toBe(false);
    expect(existsSync(join(home, 'after'))).toBe(false);
  });

  it('a command decided before the cut and arriving after it never starts', async () => {
    const { jobId } = await working();
    await onRealShell(gateCommand(jobId, 5));
    const late = await onRealShell(runCommand({ jobId, stepId: 'late', seq: 5, command: 'echo x >> late', timeoutSeconds: 10, waitSeconds: 5 }));
    expect(late.stdout).toBe('hand=cut\n');
    expect(existsSync(join(home, 'late'))).toBe(false);
    const after = await onRealShell(runCommand({ jobId, stepId: 'after', seq: 6, command: 'echo x >> late', timeoutSeconds: 10, waitSeconds: 5 }));
    expect(after.stdout).toContain('hand=done');
  });

  it('ending one command also stops it from starting late', async () => {
    const { jobId } = await working();
    await onRealShell(gateCommand(jobId, 9, 'one'));
    const late = await onRealShell(runCommand({ jobId, stepId: 'one', seq: 3, command: 'echo x >> late', timeoutSeconds: 10, waitSeconds: 1 }));
    expect(late.stdout).toContain('hand=never');
    expect(existsSync(join(home, 'late'))).toBe(false);
  });

  it('says its own ending: a finished job is never reported, another ending only when nothing kept it told in time', async () => {
    const done = await working();
    await finishJob(done.jobId, 'done');
    const failed = await working();
    await finishJob(failed.jobId, 'failed');
    const offered = async (at: Date) => (await reportsToTell(200, at)).map((report) => report.jobId);
    const soon = new Date();
    expect(await offered(soon)).not.toContain(done.jobId);
    expect(await offered(soon)).not.toContain(failed.jobId);
    const later = new Date(Date.now() + HANDS_TELL_GRACE_MS + 10 * 60_000);
    expect(await offered(later)).not.toContain(done.jobId);
    expect(await offered(later)).toContain(failed.jobId);
    expect(await keepReportTold(failed.jobId, 'failed')).toBe(true);
    expect(await offered(later)).not.toContain(failed.jobId);
  });

  const jobRow = (jobId: string) => prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } });
  const after = (from: Date, seconds: number) => new Date(from.getTime() + seconds * 1000);

  it('keeps its time while its owner beats, and lets it lapse when the owner goes silent', async () => {
    const at = await working();
    await beatJob(at.jobId, minutes(9), { epoch: at.epoch });
    await sweepComputers(minutes(9));
    const renewed = await prisma.meterReservation.findUniqueOrThrow({ where: { reservationKey: (await jobRow(at.jobId)).reservationKey! } });
    expect(renewed.expiresAt.getTime()).toBeGreaterThan(minutes(18).getTime());
    expect((await jobRow(at.jobId)).status).toBe('running');
    // Nobody beats from here on: the room lapses as any worker's does
    await sweepComputers(minutes(30));
    expect((await jobRow(at.jobId)).status).toBe('stopped');
  });

  /** A pause takes the real time, so the stretch is moved back by as long as the test says it has run. */
  const ranFor = async (jobId: string, seconds: number) => (await prisma.computerJob.update({ where: { id: jobId }, data: { stretchStarted: new Date(Date.now() - seconds * 1000) } })).stretchStarted!;

  it('keeps a long job going past several renewals and counts its time once', async () => {
    const at = await working();
    await ranFor(at.jobId, 1500);
    for (const minute of [9, 18, 27, 36]) {
      await beatJob(at.jobId, minutes(minute), { epoch: at.epoch });
      await sweepComputers(minutes(minute));
      expect((await jobRow(at.jobId)).status).toBe('running');
    }
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId);
    const billed = (await jobRow(at.jobId)).secondsBilled;
    expect(billed).toBeGreaterThanOrEqual(1500);
    expect(billed).toBeLessThan(1510);
    const booked = await prisma.meterEvent.findMany({ where: { jobId: at.jobId } });
    expect(booked).toHaveLength(1);
  });

  it('does not count the time it waits for its person’s answer', async () => {
    const at = await working();
    const began = await ranFor(at.jobId, 420);
    expect(await answerWait(at.jobId, at.epoch, true, after(began, 60), true)).toEqual({ ok: true });
    // Said again, the wait is still from its first moment
    await answerWait(at.jobId, at.epoch, true, after(began, 200), true);
    await answerWait(at.jobId, at.epoch, false, after(began, 360));
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId);
    // What was waited is kept, for Usage to say it was not counted
    expect(await jobRow(at.jobId)).toMatchObject({ secondsBilled: 120, waitedSeconds: 300 });
  });

  it('counts neither the rest after work nor the minutes the model is down, and says neither as waiting for them', async () => {
    const at = await working();
    const began = await ranFor(at.jobId, 600);
    await answerWait(at.jobId, at.epoch, true, after(began, 90));
    await answerWait(at.jobId, at.epoch, false, after(began, 150));
    await answerWait(at.jobId, at.epoch, true, after(began, 200));
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId);
    expect(await jobRow(at.jobId)).toMatchObject({ secondsBilled: 140, waitedSeconds: 0 });
  });

  it('counts only up to the question when the job stops while it still waits', async () => {
    const at = await working();
    const began = await ranFor(at.jobId, 600);
    await answerWait(at.jobId, at.epoch, true, after(began, 90), true);
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId);
    expect((await jobRow(at.jobId)).secondsBilled).toBe(90);
    expect((await jobRow(at.jobId)).waitedSeconds).toBeGreaterThan(0);
    // Only the job's owner says it waits
    expect(await answerWait(at.jobId, at.epoch + 5, true, after(began, 700))).toMatchObject({ ok: false, reason: 'stale' });
  });

  it('counts nothing while the Brick waits for its person to step in, until they answer in words', async () => {
    const at = await working();
    const began = await ranFor(at.jobId, 420);
    await requestHandoverAs(at.jobId, 'signin', after(began, 100), null, { epoch: at.epoch });
    expect(await jobRow(at.jobId)).toMatchObject({ status: 'waiting', control: 'brick', waitingFor: 'signin', secondsRun: 100 });
    // A step is not let through while it waits
    expect(await answerWait(at.jobId, at.epoch, false, after(began, 400))).toEqual({ ok: true });
    expect(await jobRow(at.jobId)).toMatchObject({ status: 'running', control: 'brick', waitingFor: null, answerWaitSince: null, stretchStarted: after(began, 400), waitedSeconds: 300 });
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId);
    const billed = (await jobRow(at.jobId)).secondsBilled;
    expect(billed).toBeGreaterThanOrEqual(120);
    expect(billed).toBeLessThan(130);
  });

  it('counts the person’s own time on the computer from the moment they take it, and none of the wait before', async () => {
    const at = await working();
    const began = await ranFor(at.jobId, 420);
    await requestHandoverAs(at.jobId, 'signin', after(began, 100), null, { epoch: at.epoch });
    await takeOver(at.sara.brickId, at.sara.id, after(began, 400));
    expect(await jobRow(at.jobId)).toMatchObject({ status: 'waiting', control: 'person', secondsRun: 100, answerWaitSince: null, stretchStarted: after(began, 400), waitedSeconds: 300 });
  });

  const facts = (personId: string | null, costMicros = 700) => ({ costMicros, basis: 'measured' as const, payer: personId ? { kind: 'person' as const, personId } : { kind: 'universe' as const }, route: personId ? ('own-key' as const) : ('universe-ai' as const) });
  const call = (jobId: string, epoch: number, callId: string, more: { estimateMicros?: number; payer?: 'universe' | 'own-key' } = {}) => authorizeHandsCall({ jobId, epoch, callId, estimateMicros: 1000, payer: 'universe', route: 'universe-ai:p', ...more });

  it('holds room for each model call of the Brick’s loop, and books what it cost to the person who asked', async () => {
    const at = await working();
    expect(await call(at.jobId, at.epoch, 'c1')).toMatchObject({ ok: true, reservedMicros: 1000 });
    // Asked again it is the same call
    expect(await call(at.jobId, at.epoch, 'c1')).toMatchObject({ ok: true, reservedMicros: 1000 });
    expect(await call(at.jobId, at.epoch + 1, 'c2')).toEqual({ ok: false, reason: 'refused' });
    expect(await settleModelCall(at.jobId, 'c1', facts(null))).toEqual({ ok: true });
    await settleModelCall(at.jobId, 'c1', facts(null));
    const events = await prisma.meterEvent.findMany({ where: { jobId: at.jobId, kind: 'model_call' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pool: 'computer', personKey: `person:${at.sara.id}`, payerKind: 'universe' });
    expect(Number(events[0].costMicros)).toBe(700);
  });

  it('pauses the job when the person’s month has no room for the next call', async () => {
    const at = await working();
    expect(await call(at.jobId, at.epoch, 'big', { estimateMicros: 50_000_000 })).toEqual({ ok: false, reason: 'allowance' });
    expect(await jobRow(at.jobId)).toMatchObject({ status: 'queued', queuedFor: 'paused', pausedWhy: 'allowance' });
  });

  it('warns once a month, after finished work, when nine tenths of the month are used and some is left', async () => {
    const told = (personId: string) => prisma.computerJobTelling.findMany({ where: { kind: 'month_low', job: { personId } } });
    // Half used: nothing to say
    const half = await working();
    await call(half.jobId, half.epoch, 'c1');
    await settleModelCall(half.jobId, 'c1', { ...facts(null), costMicros: 500_000 });
    await finishJob(half.jobId, 'done');
    expect(await told(half.sara.id)).toEqual([]);
    const again = async (title: string) => {
      const started = await startJob({ botId: half.sara.brickId, personId: half.sara.id, title, hands: true }, NOW);
      if (!started.ok) throw new Error('the job did not start');
      const claimed = await claimJob(started.job.id, { run: 'run-2', seen: 0 });
      if (!claimed.ok) throw new Error('the job was not claimed');
      return { jobId: started.job.id, epoch: claimed.epoch };
    };
    // Nine tenths used: said once, whatever finishes after it
    const low = await again('Second');
    await call(low.jobId, low.epoch, 'c2');
    await settleModelCall(low.jobId, 'c2', { ...facts(null), costMicros: 420_000 });
    await finishJob(low.jobId, 'done');
    const third = await again('Third');
    await finishJob(third.jobId, 'done');
    expect(await told(half.sara.id)).toMatchObject([{ jobId: low.jobId }]);
    // Offered to a reader that asks for it, though its job has ended
    expect((await tellingsToTell(20, new Date(), ['month_low'])).filter((one) => one.jobId === low.jobId)).toHaveLength(1);
    // With some left a start fits; with nothing left the card is told the month is used up
    expect((await computerView(half.sara.brickId, half.sara.id))?.month?.out).toBe(false);
    await saveMeterSettings({ memberAllowanceMicros: 1, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
    expect((await computerView(half.sara.brickId, half.sara.id))?.month?.out).toBe(true);
  });

  it('books a call on the person’s own key with no room taken, and one that was ours against nobody', async () => {
    const at = await working();
    expect(await call(at.jobId, at.epoch, 'own', { payer: 'own-key' })).toMatchObject({ ok: true, reservedMicros: null });
    await settleModelCall(at.jobId, 'own', facts(at.sara.id));
    expect(await call(at.jobId, at.epoch, 'lost')).toMatchObject({ ok: true });
    await settleModelCall(at.jobId, 'lost', { ...facts(null), ours: true });
    expect(await call(at.jobId, at.epoch, 'unsent')).toMatchObject({ ok: true });
    await releaseModelCall(at.jobId, 'unsent');
    const events = await prisma.meterEvent.findMany({ where: { jobId: at.jobId, kind: 'model_call' }, orderBy: { eventId: 'asc' } });
    expect(events.map((event) => [event.eventId.split(':').at(-1), event.personKey, event.payerKind])).toEqual([
      ['lost', 'unknown', 'universe'],
      ['own', `person:${at.sara.id}`, 'person'],
    ]);
  });

  it('a wait left open by a server that stopped ends when another takes the job', async () => {
    const at = await working();
    const began = await ranFor(at.jobId, 1000);
    await answerWait(at.jobId, at.epoch, true, after(began, 100));
    await prisma.computerJob.update({ where: { id: at.jobId }, data: { ownerLeaseUntil: new Date(Date.now() - 1000) } });
    const again = await claimJob(at.jobId, { run: 'run-2', seen: at.epoch });
    expect(again.ok).toBe(true);
    expect((await jobRow(at.jobId)).answerWaitSince).toBeNull();
  });
  it('a call on their own key whose key owner could not be read is still in the books', async () => {
    const at = await working();
    expect(await call(at.jobId, at.epoch, 'own2', { payer: 'own-key' })).toMatchObject({ ok: true });
    const said = await settleModelCall(at.jobId, 'own2', { costMicros: 700, basis: 'measured', payer: { kind: 'universe' }, route: 'own-key' });
    expect(said).toEqual({ ok: true });
    expect(await prisma.meterEvent.count({ where: { jobId: at.jobId, kind: 'model_call' } })).toBe(1);
  });
  it('waiting for the person takes no more of their month', async () => {
    const at = await working();
    const first = await prisma.meterReservation.findUniqueOrThrow({ where: { reservationKey: (await jobRow(at.jobId)).reservationKey! } });
    const one = Number(first.amountMicros);
    await saveMeterSettings({ memberAllowanceMicros: one * 2 + 1, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
    await answerWait(at.jobId, at.epoch, true, minutes(1));
    for (const minute of [9, 18, 27, 36, 45]) {
      await beatJob(at.jobId, minutes(minute), { epoch: at.epoch });
      await sweepComputers(minutes(minute));
    }
    expect((await jobRow(at.jobId)).status).toBe('running');
  });
  it('taken over while a yes is open: the person\'s own time counts', async () => {
    const at = await working();
    const began = await ranFor(at.jobId, 420);
    await answerWait(at.jobId, at.epoch, true, after(began, 100));
    await takeOver(at.sara.brickId, at.sara.id, after(began, 200));
    await answerWait(at.jobId, at.epoch, false, after(began, 300));
    const row = await jobRow(at.jobId);
    expect(row).toMatchObject({ secondsRun: 100, stretchStarted: after(began, 200), answerWaitSince: null });
  });

  it('a paused job works again when it carries on', async () => {
    const at = await working();
    await at.done({ kind: 'run', command: 'echo one >> log' });
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId, minutes(1));
    expect(await resumeJob(at.sara.brickId, at.sara.id, at.jobId, minutes(2))).toMatchObject({ ok: true });
    // The pause moved the ownership on: the step of before is nobody's now, and the job is claimed again as it stands
    expect(await at.step({ kind: 'run', command: 'echo stale >> log' }, 'stale')).toEqual({ ok: false, reason: 'superseded' });
    const claimed = await claimJob(at.jobId, { run: 'run-2', seen: (await prisma.computerJob.findUniqueOrThrow({ where: { id: at.jobId } })).ownerEpoch }, minutes(3));
    if (!claimed.ok) throw new Error(`not claimed: ${JSON.stringify(claimed)}`);
    expect(await at.step({ kind: 'run', command: 'echo two >> log' }, 'two', { epoch: claimed.epoch })).toMatchObject({ ok: true, step: { state: 'done' } });
    expect(readFileSync(join(home, 'log'), 'utf8')).toBe('one\ntwo\n');
  });

  it('what could not be ended at the time is ended by the sweep', async () => {
    const at = await working();
    await at.done({ kind: 'run', command: tree('pids'), background: true }, 'long');
    const pids = await pidsIn('pids', 3);
    unanswered = (command) => command.startsWith('# universe-hand kill');
    await stopJobFor(at.sara.brickId, at.sara.id, minutes(1));
    expect(pids.every(alive)).toBe(true);
    unanswered = () => false;
    // the machine rested when the job ended; the sweep ends steps only on one that is working
    await prisma.brickComputer.updateMany({ where: { botId: at.sara.brickId }, data: { machine: 'working' } });
    await sweepComputers(minutes(2));
    expect(pids.filter(alive)).toEqual([]);
    const job = await prisma.computerJob.findUniqueOrThrow({ where: { id: at.jobId } });
    expect(job.handCutSeq).toBe(job.handSeq);
  });

  it('writes a file and reads it back in pieces, saying "saved" only for the very bytes', async () => {
    const { done } = await working();
    const bytes = randomBytes(300_000);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    expect(await done({ kind: 'put', path: 'made/a file\'s name.bin', data: bytes.toString('base64') })).toEqual({ state: 'done', sha256, size: bytes.length });
    const first = await done({ kind: 'get', path: 'made/a file\'s name.bin', length: 200_000 });
    const rest = await done({ kind: 'get', path: 'made/a file\'s name.bin', offset: 200_000 });
    expect(first).toMatchObject({ state: 'done', sha256, size: bytes.length });
    expect(Buffer.concat([Buffer.from(first.data!, 'base64'), Buffer.from(rest.data!, 'base64')]).equals(bytes)).toBe(true);
    expect(await done({ kind: 'get', path: 'nothing-there' })).toEqual({ state: 'failed', missing: true });
  });

  it('keeps long output’s start and end', async () => {
    const { done } = await working();
    const step = await done({ kind: 'run', command: 'echo first; head -c 200000 /dev/zero | tr "\\0" x; echo; echo last' });
    expect(step.stdout!.startsWith('first\n')).toBe(true);
    expect(step.stdout!.endsWith('last\n')).toBe(true);
    expect(step.stdout!).toContain('bytes left out');
    expect(step.stdout!.length).toBeLessThan(61_000);
  });

  it('an ended job leaves no output on the computer', async () => {
    const at = await working();
    await at.done({ kind: 'run', command: 'echo private-words' }, 'one');
    const folder = join(home, '.universe', 'hands', at.jobId);
    expect(existsSync(join(folder, 'one', 'out'))).toBe(true);
    await finishJob(at.jobId, 'done');
    expect(existsSync(join(folder, 'one'))).toBe(false);
    expect(existsSync(join(folder, 'gate'))).toBe(true);
  });

  it('the route takes one step, and says nothing of a body it cannot read', async () => {
    const { jobId, epoch } = await working();
    const post = async (body: unknown) => stepRoute(new NextRequest(`http://orbit.test/api/computer/jobs/${jobId}/step`, { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ jobId }) });
    const generation = await generationOf(jobId);
    const good = await post({ epoch, generation, stepId: 'r1', action: { kind: 'run', command: 'echo hi' } });
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ ok: true, step: { state: 'done', exitCode: 0, stdout: 'hi\n', stderr: '' } });
    for (const bad of [{ epoch, generation, stepId: '../x', action: { kind: 'run', command: 'secret' } }, { epoch: 0, generation, stepId: 'r2', action: { kind: 'run', command: 'secret' } }, { epoch, generation, stepId: 'r3', action: { kind: 'run', command: 'é'.repeat(40_000) } }]) {
      const response = await post(bad);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid input data' });
    }
    const stale = await post({ epoch: epoch + 1, generation, stepId: 'r4', action: { kind: 'run', command: 'true' } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ ok: false, reason: 'stale', run: 'superseded' });
  });

  /** Resumed and claimed again, as the bot server does it. */
  const again = async (at: Awaited<ReturnType<typeof working>>, m: number) => {
    expect(await resumeJob(at.sara.brickId, at.sara.id, at.jobId, minutes(m))).toMatchObject({ ok: true });
    const claimed = await claimJob(at.jobId, { run: 'run-2', seen: (await prisma.computerJob.findUniqueOrThrow({ where: { id: at.jobId } })).ownerEpoch }, minutes(m + 1));
    if (!claimed.ok) throw new Error('not claimed');
    return claimed.epoch;
  };

  it('a late sweep cut does not touch what the resumed job started', async () => {
    const at = await working();
    await at.done({ kind: 'run', command: 'echo one' });
    unanswered = (command) => command.startsWith('# universe-hand kill');
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId, minutes(1));
    unanswered = () => false;
    await prisma.brickComputer.updateMany({ where: { botId: at.sara.brickId }, data: { machine: 'working' } });
    // The sweep has picked the paused job; it resumes and starts new work before the sweep reaches it
    let pids: number[] = [];
    const { sweepHandSteps } = await import('@/lib/computer-hands-cut');
    const { handsReach } = await import('@/lib/computer');
    const real = prisma.$queryRaw.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    const spy = jest.spyOn(prisma, '$queryRaw').mockImplementationOnce((async (...args: unknown[]) => {
      const rows = await real(...args);
      const epoch = await again(at, 2);
      await at.step({ kind: 'run', command: tree('new'), background: true }, 'new', { epoch });
      pids = await pidsIn('new', 3);
      return rows;
    }) as never);
    await sweepHandSteps(handsReach, 50);
    spy.mockRestore();
    expect(pids.length).toBe(3);
    expect(pids.filter(alive).length).toBe(3);
  });

  it('a command a pause could not end is ended although the job carried on', async () => {
    const at = await working();
    await at.done({ kind: 'run', command: tree('old'), background: true }, 'old');
    const pids = await pidsIn('old', 3);
    unanswered = (command) => command.startsWith('# universe-hand kill');
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId, minutes(1));
    unanswered = () => false;
    await prisma.brickComputer.updateMany({ where: { botId: at.sara.brickId }, data: { machine: 'working' } });
    await again(at, 2);
    await sweepComputers(minutes(4));
    expect(pids.filter(alive)).toEqual([]);
  });

  it('an answer that said nothing does not hide a command that is running', async () => {
    const at = await working();
    let blank = true;
    const usual = fake.execAnswer;
    fake.execAnswer = async (command) => {
      const answer = await usual(command);
      if (blank && command.startsWith('# universe-hand run')) {
        blank = false;
        return { stdout: '', exitCode: 0 };
      }
      return answer;
    };
    const first = await at.done({ kind: 'run', command: 'sleep 3; echo finished', background: true }, 'x');
    const mid = await at.done({ kind: 'check', of: 'x', waitSeconds: 0 });
    const end = await at.done({ kind: 'check', of: 'x', waitSeconds: 8 });
    expect([first.state, mid.state, end.state]).toEqual(['unknown', 'running', 'done']);
  });

  it('a command that never reached the computer is said never to have run, and never runs', async () => {
    const at = await working();
    let lost = '';
    unanswered = (command) => {
      if (!command.startsWith('# universe-hand run')) return false;
      lost = command;
      return true;
    };
    expect(await at.done({ kind: 'run', command: 'touch late', background: true }, 'x')).toMatchObject({ state: 'unknown' });
    unanswered = () => false;
    await prisma.computerHandStep.updateMany({ where: { jobId: at.jobId, stepId: 'x' }, data: { startedAt: new Date(Date.now() - 180_000) } });
    expect(await at.done({ kind: 'check', of: 'x' })).toMatchObject({ state: 'failed', never: true });
    // The command arrives after all
    await onRealShell(lost);
    expect(existsSync(join(home, 'late'))).toBe(false);
  });

  it('ends a program that cleared its environment and made a session of its own', async () => {
    const at = await working();
    await at.done({ kind: 'run', command: 'env -i setsid /bin/sleep 60 > /dev/null 2>&1 & echo $! >> gone' });
    const pids = await pidsIn('gone', 1);
    expect(pids.filter(alive).length).toBe(1);
    await stopJobFor(at.sara.brickId, at.sara.id, minutes(1));
    expect(pids.filter(alive)).toEqual([]);
  });

  it('a command past its time is ended with what it put in a session of its own', async () => {
    const at = await working();
    expect(await at.done({ kind: 'run', command: tree('slow'), timeoutSeconds: 2 })).toMatchObject({ state: 'done', timedOut: true });
    expect((await pidsIn('slow', 3)).filter(alive)).toEqual([]);
  });

  it('never takes another program for a step’s runner because it has the same number', async () => {
    const at = await working();
    await at.done({ kind: 'run', command: 'echo one' }, 'one');
    const other = execFile('setsid', ['sleep', '60']);
    await new Promise((r) => setTimeout(r, 300));
    // The number written down for the step now belongs to a program that has nothing to do with it
    const sid = join(home, '.universe/hands', at.jobId, 'one/sid');
    const [, boot, start] = readFileSync(sid, 'utf8').trim().split(' ');
    writeFileSync(sid, `${other.pid} ${boot} ${start}\n`);
    await stopJobFor(at.sara.brickId, at.sara.id, minutes(1));
    expect(alive(other.pid!)).toBe(true);
    other.kill('SIGKILL');
  });

  it('writes a file sent in several steps, and leaves the old file whole when the new one does not check out', async () => {
    const { step, done } = await working();
    writeFileSync(join(home, 'song.bin'), 'what was there', { mode: 0o755 });
    symlinkSync('song.bin', join(home, 'link'));
    const whole = randomBytes(150_000);
    const sum = createHash('sha256').update(whole).digest('hex');
    const half = (from: number, to: number) => whole.subarray(from, to).toString('base64');
    expect(await done({ kind: 'put', path: '~/link', data: half(0, 70_000), upload: 'u1', offset: 0 }, 'a')).toMatchObject({ state: 'done', size: 70_000 });
    expect(readFileSync(join(home, 'song.bin'), 'utf8')).toBe('what was there');
    // A last part that does not make the file promised changes nothing
    expect(await step({ kind: 'put', path: '~/link', data: half(70_000, 149_999), upload: 'u1', offset: 70_000, sha256: sum }, 'b')).toMatchObject({ step: { state: 'failed' } });
    expect(readFileSync(join(home, 'song.bin'), 'utf8')).toBe('what was there');
    await done({ kind: 'put', path: '~/link', data: half(0, 70_000), upload: 'u2', offset: 0 }, 'c');
    expect(await done({ kind: 'put', path: '~/link', data: half(70_000, 150_000), upload: 'u2', offset: 70_000, sha256: sum }, 'd')).toMatchObject({ state: 'done', sha256: sum, size: 150_000 });
    expect(readFileSync(join(home, 'song.bin')).equals(whole)).toBe(true);
    // The link is followed and the file keeps its mode; nothing is left beside it
    expect(lstatSync(join(home, 'link')).isSymbolicLink()).toBe(true);
    expect(statSync(join(home, 'song.bin')).mode & 0o777).toBe(0o755);
    expect(readdirSync(home).filter((name) => name.includes('universe-part'))).toEqual([]);
  });
});

run('the record of a job the Brick does itself', () => {
  jest.setTimeout(60_000);

  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
  });
  beforeEach(async () => {
    await wipe();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    fake = new FakeComputerProvider();
    machineDoesSignIns(fake);
    setComputerProviderForTests(fake);
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
  });
  afterAll(async () => {
    await wipe();
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  const entry = (n: number, kind: string, data: Record<string, unknown>) => ({ n, at: Date.now(), kind, data });

  it('is written and read by the job’s owner only, once each, and goes when the job is over', async () => {
    const { jobId, epoch } = await working();
    const first = [entry(1, 'message', { id: 'm1', text: 'private words' }), entry(2, 'step', { id: 'e1-s1', what: 'run' })];
    expect(await writeRecord(jobId, epoch, first)).toEqual({ ok: true });
    // Written again, it changes nothing
    expect(await writeRecord(jobId, epoch, [entry(1, 'message', { id: 'm1', text: 'other' })])).toEqual({ ok: true });
    const read = await readRecord(jobId, epoch);
    expect(read).toMatchObject({ ok: true, entries: [{ n: 1, kind: 'message', data: { text: 'private words' } }, { n: 2, kind: 'step' }] });
    expect(await writeRecord(jobId, epoch + 1, first)).toEqual({ ok: false, reason: 'superseded' });
    expect(await readRecord(jobId, epoch + 1)).toEqual({ ok: false, reason: 'superseded' });
    await finishJob(jobId, 'done');
    expect(await prisma.computerHandRecord.count({ where: { jobId } })).toBe(0);
    expect(await writeRecord(jobId, epoch, first)).toMatchObject({ ok: false });
    // It was delivered in the chat as it went: no ending message follows
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).endToldAt).not.toBeNull();
  });

  it('keeps what is on the computer and where it came from after the job, for the same Brick and person', async () => {
    const at = await working();
    const file = { path: 'inbox/m1/song.mp3', sha256: 'a'.repeat(64), from: 'message m1' };
    await writeRecord(at.jobId, at.epoch, [entry(1, 'message', { id: 'm1', text: 'private words' }), entry(2, 'file', file), entry(3, 'measured', { path: file.path, seconds: 12 })]);
    // Written again later: the next job hears of the file once, as it is now
    await writeRecord(at.jobId, at.epoch, [entry(4, 'file', { ...file, sha256: 'b'.repeat(64) })]);
    await finishJob(at.jobId, 'done');
    expect((await prisma.computerHandRecord.findMany({ where: { jobId: at.jobId }, orderBy: { n: 'asc' } })).map((r) => r.kind)).toEqual(['file', 'measured', 'file']);
    // Its files went to the chat as it worked: none is handed over again
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: at.jobId } })).handOverAliveAt).toBeNull();
    const started = await startJob({ botId: at.sara.brickId, personId: at.sara.id, title: 'What is on your computer?', hands: true }, minutes(1));
    if (!started.ok) throw new Error(`no job: ${started.reason}`);
    const claimed = await claimJob(started.job.id, { run: 'r2', seen: 0 }, minutes(1));
    if (!claimed.ok) throw new Error(`not claimed: ${claimed.reason}`);
    expect(await readRecord(started.job.id, claimed.epoch)).toMatchObject({ ok: true, entries: [], earlier: [{ kind: 'measured' }, { kind: 'file', data: { ...file, sha256: 'b'.repeat(64) } }] });
  });

  it('keeps words Postgres would refuse without the characters it refuses, and reads a long record a page at a time', async () => {
    const at = await working();
    expect(await writeRecord(at.jobId, at.epoch, [entry(1, 'message', { id: 'm1', text: 'a\u0000b\ud800c \ud83d\ude00', ['k\u0000']: ['\u0000'] })])).toEqual({ ok: true });
    expect(await readRecord(at.jobId, at.epoch)).toMatchObject({ ok: true, next: null, entries: [{ data: { text: 'ab\uFFFDc \ud83d\ude00', k: [''] } }] });
    for (let from = 2; from <= 602; from += 100) await writeRecord(at.jobId, at.epoch, Array.from({ length: 100 }, (_, i) => entry(from + i, 'step', { id: `s${from + i}` })));
    const first = await readRecord(at.jobId, at.epoch);
    if (!first.ok) throw new Error(first.reason);
    expect(first.entries).toHaveLength(500);
    expect(first.next).toBe(500);
    const rest = await readRecord(at.jobId, at.epoch, first.next!);
    if (!rest.ok) throw new Error(rest.reason);
    expect(rest.entries).toHaveLength(201);
    expect(rest).toMatchObject({ next: null, steps: [], earlier: [] });
  });

  it('stays through a pause, for whoever carries the job on', async () => {
    const at = await working();
    await writeRecord(at.jobId, at.epoch, [entry(1, 'message', { id: 'm1', text: 'keep' })]);
    await pauseJob(at.sara.brickId, at.sara.id, at.jobId, minutes(1));
    expect(await prisma.computerHandRecord.count({ where: { jobId: at.jobId } })).toBe(1);
  });
});

run('moving a job from an agent to the Brick that does its own work', () => {
  jest.setTimeout(60_000);

  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    process.env.BOT_SERVICE_TOKEN = process.env.BOT_SERVICE_TOKEN || 'service-secret-for-tickets';
  });
  beforeEach(async () => {
    await wipe();
    fake = new FakeComputerProvider();
    machineDoesSignIns(fake);
    const usual = fake.execAnswer;
    fake.execAnswer = async (command) => (isFenceCheckCommand(command) ? { stdout: 'remaining=0\n' } : usual(command));
    setComputerProviderForTests(fake);
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
  });
  afterAll(async () => {
    await wipe();
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
  });

  const ask = (accepts: string[]) => reportsToTell(50, new Date(Date.now() + 2 * 60 * 60_000), { accepts });

  it('stops what an agent was working or had in line, leaves the Brick’s own, and tells only a reader that knows the word', async () => {
    const old = await working('omar', false);
    const inLine = await startJob({ botId: old.sara.brickId, personId: old.sara.id, title: 'In line' }, NOW);
    if (!inLine.ok) throw new Error('the second job was not made');
    expect(inLine.job.status).toBe('queued');
    const mine = await working('nora', true);

    const response = await sweepRoute(new NextRequest('http://orbit.test/api/computer/sweep', { method: 'POST', headers: { 'x-computer-hands': '1' } }));
    expect(response.status).toBe(200);

    const rows = await prisma.computerJob.findMany({ where: { id: { in: [old.jobId, inLine.job.id, mine.jobId] } }, select: { id: true, status: true, endedBy: true, startedAt: true } });
    const of = (id: string) => rows.find((row) => row.id === id);
    expect(of(old.jobId)).toMatchObject({ status: 'stopped', endedBy: 'updated' });
    // Never put on the machine on the way: it was ended where it stood
    expect(of(inLine.job.id)).toMatchObject({ status: 'stopped', endedBy: 'updated', startedAt: null });
    expect(of(mine.jobId)).toMatchObject({ status: 'running', endedBy: null });

    const theirs = [old.jobId, inLine.job.id];
    expect((await ask([])).filter((report) => theirs.includes(report.jobId))).toEqual([]);
    const told = (await ask(['moved'])).filter((report) => theirs.includes(report.jobId));
    expect(told.map((report) => [report.jobId, report.kind]).sort()).toEqual(theirs.map((id) => [id, 'moved']).sort());
    // The one still in line made nothing, and is told so
    expect(told.map((report) => [report.jobId, report.notStarted === true]).sort()).toEqual([[old.jobId, false], [inLine.job.id, true]].sort());

    const confirmed = await reportsRoute(new NextRequest('http://orbit.test/api/computer/jobs/reports', { method: 'POST', body: JSON.stringify({ jobId: old.jobId, kind: 'moved' }) }));
    expect(confirmed.status).toBe(200);
    expect((await ask(['moved'])).map((report) => report.jobId)).not.toContain(old.jobId);
  });

  it('moves nothing for a server that does not say it works the jobs itself', async () => {
    const old = await working('omar', false);
    await sweepRoute(new NextRequest('http://orbit.test/api/computer/sweep', { method: 'POST' }));
    expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: old.jobId } })).toMatchObject({ status: 'running' });
  });

  it('leaves a job alone while its person has the screen', async () => {
    const old = await working('omar', false);
    await takeOver(old.sara.brickId, old.sara.id);
    expect(await moveOldJobs()).toBe(0);
    expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: old.jobId } })).not.toMatchObject({ status: 'stopped' });
  });

  for (const how of ['updated', 'error'] as const) {
    it(`makes good a give-back whose first write failed, at the next sweep (ended as ${how})`, async () => {
      const old = await working('omar', false);
      await prisma.computerJob.update({ where: { id: old.jobId }, data: { stretchStarted: new Date(Date.now() - 5 * 60_000), startedAt: new Date(Date.now() - 5 * 60_000) } });
      expect(await moveOldJobs()).toBe(1);
      await prisma.computerJob.update({ where: { id: old.jobId }, data: { endedBy: how, ...(how === 'error' ? { status: 'failed' } : {}) } });
      const id = `computer:${old.jobId}:time`;
      expect((await prisma.meterEvent.findFirstOrThrow({ where: { eventId: id } })).personKey).not.toBe(`person:${old.sara.id}`);
      // The write that gives it back failed: the time still stands against the person
      await prisma.meterEvent.updateMany({ where: { eventId: id }, data: { personKey: `person:${old.sara.id}` } });
      await sweepComputers(new Date(Date.now() + 60 * 60_000));
      expect((await prisma.meterEvent.findFirstOrThrow({ where: { eventId: id } })).personKey).not.toBe(`person:${old.sara.id}`);
    });
  }

  it('takes the confirmation of every kind it offers', async () => {
    const at = await working('omar', true);
    for (const kind of OPT_IN_KINDS) {
      if (kind === 'screen_yours' || kind === 'late') continue;
      const answered = await reportsRoute(new NextRequest('http://orbit.test/api/computer/jobs/reports', { method: 'POST', body: JSON.stringify({ jobId: at.jobId, kind, seq: 1 }) }));
      expect([kind, answered.status === 400]).toEqual([kind, false]);
    }
  });
});
