/**
 * The screen the person had is gone, and a job still waits for them (8 Dec): Orbit hands the computer back by itself and writes one line for Brick to say; a wait is told whoever holds the screen, and
 * reminded once, halfway through the wait. Against a real database and the pretend provider. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-screen-gone-db.test.ts --runInBand
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { waitForLockWait } from '../helpers/wait-for-lock';
import { giveComputer, handBack, handBackWhenScreenGone, recoverControl, remindWaitingJobs, requestHandover, screenIsGone, startJob, takeOver } from '@/lib/computer';
import { authorizeHumanInput, beginTransition, CONTROL_TIMING, readControl } from '@/lib/computer-control';
import { keepReportTold, reportsToTell } from '@/lib/computer-report';
import { tellingsToTell } from '@/lib/computer-tellings';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date('2026-12-08T12:00:00Z');
const people: string[] = [];
let made = 0;
const env = process.env.COMPUTER_PROVIDER;
let fake: FakeComputerProvider;
const savedTiming = { ...CONTROL_TIMING };
const ACCEPTS = ['paused', 'carried_on', 'can_carry_on', 'back_in_line', 'screen_back', 'reminder', 'screen_yours'];

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  return { id: user.id, brickId: brick.id };
}

const wipe = async () => {
  await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
  await prisma.brickInputSocket.deleteMany({});
  await prisma.meterEvent.deleteMany({});
  await prisma.meterReservation.deleteMany({});
  await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits'] } } });
};

/** A job that is running; the person has not taken over. */
async function running(name = 'sara') {
  const sara = await person(name);
  await giveComputer(sara.brickId, sara.id);
  const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Avatar render' }, NOW);
  if (!started.ok) throw new Error('the job did not start');
  return { sara, jobId: started.job.id };
}

/** The person took over a job that was running: control is theirs, the job waits for them. The moment they got it is moved back in time. */
async function held(minutesAgo: number, name = 'sara') {
  const { sara, jobId } = await running(name);
  expect((await takeOver(sara.brickId, sara.id, NOW)).ok).toBe(true);
  await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { humanReadyAt: new Date(Date.now() - minutesAgo * 60_000) } });
  return { sara, jobId };
}

const tellings = (jobId: string) => prisma.computerJobTelling.findMany({ where: { jobId }, orderBy: { seq: 'asc' }, select: { kind: true, seq: true } });
const mine = async (jobId: string, now: Date = new Date()) => (await reportsToTell(200, now, { accepts: ACCEPTS })).filter((one) => one.jobId === jobId);

run('a screen that is gone, and a wait that is told (8 Dec)', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    process.env.BOT_SERVICE_TOKEN ||= 'a-test-service-token';
  });
  beforeEach(async () => {
    await wipe();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    fake = new FakeComputerProvider();
    setComputerProviderForTests(fake);
    Object.assign(CONTROL_TIMING, savedTiming, { pollMs: 10, joinMs: 2000, inputLeaseMs: 300, openLeaseMs: 300, screenGoneMs: 60_000 });
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
  });
  afterAll(async () => {
    Object.assign(CONTROL_TIMING, savedTiming);
    await wipe();
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  describe('Orbit hands back by itself', () => {
    it('hands the computer back when the screen was never opened past the wait, and says so once', async () => {
      const { sara, jobId } = await held(5);
      expect(await screenIsGone(sara.brickId)).toBe(true);
      expect(await recoverControl(NOW)).toBeGreaterThanOrEqual(1);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: 'running', control: 'brick', waitingFor: null });
      expect((await tellings(jobId)).map((one) => one.kind)).toEqual(['screen_back']);
      const [said] = await mine(jobId);
      expect(said).toMatchObject({ kind: 'screen_back', title: 'Avatar render', key: `computer-told:${jobId}:screen_back:1` });
      // Said once: confirmed, it is never offered again, and a second sweep writes nothing
      expect(await keepReportTold(jobId, 'screen_back', said.seq, { delivered: true })).toBe(true);
      await recoverControl(NOW);
      expect(await mine(jobId)).toEqual([]);
      expect(await tellings(jobId)).toHaveLength(1);
    });

    it('does not take a screen that is not gone: the moment of the take over is recent, or a socket asked inside the wait', async () => {
      const recent = await held(0.2, 'recent');
      expect(await screenIsGone(recent.sara.brickId)).toBe(false);
      await recoverControl(NOW);
      expect((await readControl(recent.sara.brickId))?.state).toBe('human_ready');
      // An open screen: its socket asked just now, so the person is there, however long ago they took over
      const open = await held(30, 'open');
      const epoch = (await readControl(open.sara.brickId))?.epoch ?? 0;
      expect(await authorizeHumanInput(open.sara.brickId, epoch, CONTROL_TIMING.inputLeaseMs, 'sock-1')).toBe(true);
      expect(await screenIsGone(open.sara.brickId)).toBe(false);
      await recoverControl(NOW);
      expect((await readControl(open.sara.brickId))?.state).toBe('human_ready');
      expect(await tellings(open.jobId)).toEqual([]);
    });

    it('takes the screen once the last socket has been gone past the wait: a reload that came back inside the wait kept it', async () => {
      const { sara, jobId } = await held(30);
      const epoch = (await readControl(sara.brickId))?.epoch ?? 0;
      expect(await authorizeHumanInput(sara.brickId, epoch, CONTROL_TIMING.inputLeaseMs, 'sock-1')).toBe(true);
      // The socket's last ask was two minutes ago: gone
      await prisma.brickInputSocket.updateMany({ where: { botId: sara.brickId }, data: { until: new Date(Date.now() - 120_000) } });
      expect(await screenIsGone(sara.brickId)).toBe(true);
      // ...but a screen that asked again 20 s ago is not
      await prisma.brickInputSocket.updateMany({ where: { botId: sara.brickId }, data: { until: new Date(Date.now() - 20_000) } });
      expect(await screenIsGone(sara.brickId)).toBe(false);
      await prisma.brickInputSocket.updateMany({ where: { botId: sara.brickId }, data: { until: new Date(Date.now() - 120_000) } });
      await recoverControl(NOW);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect((await tellings(jobId)).map((one) => one.kind)).toEqual(['screen_back']);
    });

    it('an older bot server that names no socket is read by its one shared lease', async () => {
      const { sara } = await held(30);
      const epoch = (await readControl(sara.brickId))?.epoch ?? 0;
      expect(await authorizeHumanInput(sara.brickId, epoch, CONTROL_TIMING.inputLeaseMs)).toBe(true);
      expect(await screenIsGone(sara.brickId)).toBe(false);
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { humanInputUntil: new Date(Date.now() - 120_000) } });
      expect(await screenIsGone(sara.brickId)).toBe(true);
    });

    it('a screen that comes back after the look, while the hand back waits for the computer’s row, keeps the screen and writes no line', async () => {
      const { sara, jobId } = await held(30);
      const epoch = (await readControl(sara.brickId))?.epoch ?? 0;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let holding: () => void = () => undefined;
      const holds = new Promise<void>((resolve) => (holding = resolve));
      // A grant in flight: it holds the computer's row (as a named grant does) and writes its socket after the hand back has looked and is waiting
      const grant = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "brick_computers" WHERE "bot_id" = ${sara.brickId} FOR SHARE`;
        holding();
        await gate;
        await tx.brickInputSocket.create({ data: { id: 'sock-late', botId: sara.brickId, epoch, until: new Date(Date.now() + 8000) } });
      });
      await holds;
      const back = handBackWhenScreenGone(sara.brickId);
      // The look found the screen gone and the hand back now waits on the row
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await grant;
      expect(await back).toBe('skipped');
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      expect(await tellings(jobId)).toEqual([]);
    });

    it('a computer another request holds just now (a person’s tap takes its row first) is not waited for: it is left for the next sweep, so the two can never deadlock', async () => {
      const { sara, jobId } = await held(30);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let holding: () => void = () => undefined;
      const holds = new Promise<void>((resolve) => (holding = resolve));
      const tap = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "brick_computers" WHERE "bot_id" = ${sara.brickId} FOR SHARE`;
        holding();
        await gate;
      });
      await holds;
      const started = Date.now();
      // it answers at once, with the job row free: the tap can go on to write it
      expect(await handBackWhenScreenGone(sara.brickId)).toBe('skipped');
      expect(Date.now() - started).toBeLessThan(2000);
      release();
      await tap;
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      expect(await tellings(jobId)).toEqual([]);
      // and the next sweep hands it back
      expect(await handBackWhenScreenGone(sara.brickId)).toBe('back');
      expect((await tellings(jobId)).map((one) => one.kind)).toEqual(['screen_back']);
    });

    it('a screen that comes back after the first look, while the hand back waits for the job’s row, is seen by the second look made under the lock: it keeps the screen and writes no line', async () => {
      const { sara, jobId } = await held(30);
      const epoch = (await readControl(sara.brickId))?.epoch ?? 0;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let holding: () => void = () => undefined;
      const holds = new Promise<void>((resolve) => (holding = resolve));
      // The job's row is held: the hand back has passed its first look (the screen is gone) and waits here, before it takes the computer's row
      const hold = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "computer_jobs" WHERE "id" = ${jobId} FOR UPDATE`;
        holding();
        await gate;
      });
      await holds;
      const back = handBackWhenScreenGone(sara.brickId);
      // Proof that the hand back is really waiting for the job's row (so its first look is behind it), not a delay that may be too short
      await waitForLockWait(prisma, '%computer_jobs%FOR UPDATE%');
      // The person's screen asks for input now (a named socket, fully written) and only then does the hand back get the rows
      await prisma.brickInputSocket.create({ data: { id: 'sock-between', botId: sara.brickId, epoch, until: new Date(Date.now() + 8000) } });
      release();
      await hold;
      expect(await back).toBe('skipped');
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      expect(await tellings(jobId)).toEqual([]);
    });

    it('asking to take the computer again while the person already has it starts the wait for their screen again from that tap', async () => {
      const { sara } = await held(30);
      expect(await screenIsGone(sara.brickId)).toBe(true);
      expect((await takeOver(sara.brickId, sara.id, NOW)).ok).toBe(true);
      expect(await screenIsGone(sara.brickId)).toBe(false);
      const row = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId }, select: { humanReadyAt: true } });
      expect(Date.now() - (row.humanReadyAt?.getTime() ?? 0)).toBeLessThan(10_000);
    });

    it('two sweeps at the same moment hand back once and write one line', async () => {
      const { sara, jobId } = await held(5);
      const [a, b] = await Promise.all([handBackWhenScreenGone(sara.brickId), handBackWhenScreenGone(sara.brickId)]);
      expect([a, b].filter((one) => one === 'back')).toHaveLength(1);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect(await tellings(jobId)).toHaveLength(1);
    });

    it('a computer whose screen is gone but whose job already ended has no job to say it about: the usual release takes it, with no line', async () => {
      const { sara, jobId } = await held(5);
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      expect(await handBackWhenScreenGone(sara.brickId)).toBe('skipped');
      await recoverControl(NOW);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect(await tellings(jobId)).toEqual([]);
    });

    it('the line is not said when the person took the screen again before it was said', async () => {
      const { sara, jobId } = await held(5);
      await recoverControl(NOW);
      expect((await tellings(jobId)).map((one) => one.kind)).toEqual(['screen_back']);
      expect((await takeOver(sara.brickId, sara.id, NOW)).ok).toBe(true);
      expect(await mine(jobId)).toEqual([]);
    });

    it('the line is kept, not made stale, while the computer is still going back, and said once the job is Brick’s again', async () => {
      const { sara, jobId } = await held(5);
      const row = await readControl(sara.brickId);
      expect(await beginTransition(sara.brickId, 'human_ready', row?.epoch ?? 0, 'returning')).not.toBeNull();
      await prisma.computerJobTelling.create({ data: { jobId, seq: 1, kind: 'screen_back', createdAt: NOW } });
      // A read of what is to be told in the middle of the return: not offered, and not marked stale
      expect(await mine(jobId)).toEqual([]);
      expect((await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId } })).staleAt).toBeNull();
      // The leader died: the sweep finishes the return, and the line is offered
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      await recoverControl(NOW);
      expect((await mine(jobId)).map((one) => one.kind)).toEqual(['screen_back']);
    });

    it('the line is kept too when the job is already Brick’s again but the computer is still going back (the wake is pending), and said once the return is done', async () => {
      const { sara, jobId } = await held(5);
      const row = await readControl(sara.brickId);
      expect(await beginTransition(sara.brickId, 'human_ready', row?.epoch ?? 0, 'returning')).not.toBeNull();
      await prisma.computerJob.update({ where: { id: jobId }, data: { control: 'brick' } });
      await prisma.computerJobTelling.create({ data: { jobId, seq: 1, kind: 'screen_back', createdAt: NOW } });
      expect(await mine(jobId)).toEqual([]);
      expect((await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId } })).staleAt).toBeNull();
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlState: 'agent' } });
      expect((await mine(jobId)).map((one) => one.kind)).toEqual(['screen_back']);
    });

    it('a screen_back never said is made stale when the person takes the screen again, so their own Hand back later never brings it back to life', async () => {
      const { sara, jobId } = await held(5);
      expect(await recoverControl(NOW)).toBeGreaterThanOrEqual(1);
      const said = await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId, kind: 'screen_back' } });
      expect(said.staleAt).toBeNull();
      // The person takes the screen again before the line was said, then hands it back themselves
      expect((await takeOver(sara.brickId, sara.id, NOW)).ok).toBe(true);
      expect((await prisma.computerJobTelling.findUniqueOrThrow({ where: { id: said.id } })).staleAt).not.toBeNull();
      expect((await handBack(sara.brickId, sara.id)).ok).toBe(true);
      expect((await mine(jobId)).filter((one) => one.kind === 'screen_back')).toEqual([]);
    });

    it('a screen_back never said is made stale too when the sweep finishes a take over whose leader stopped (not only a take over that ran here)', async () => {
      const { sara, jobId } = await held(5);
      expect(await recoverControl(NOW)).toBeGreaterThanOrEqual(1);
      const said = await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId, kind: 'screen_back' } });
      expect(said.staleAt).toBeNull();
      // The person's take over began its fence and its leader stopped
      const row = await readControl(sara.brickId);
      expect(await beginTransition(sara.brickId, 'agent', row?.epoch ?? 0, 'fencing')).not.toBeNull();
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      await recoverControl(NOW);
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      expect((await prisma.computerJobTelling.findUniqueOrThrow({ where: { id: said.id } })).staleAt).not.toBeNull();
      // Their own Hand back later brings nothing back to life
      expect((await handBack(sara.brickId, sara.id)).ok).toBe(true);
      expect((await mine(jobId)).filter((one) => one.kind === 'screen_back')).toEqual([]);
    });

    it('a leader whose number was taken over while its fence ran retires nothing: a newer screen_back is kept', async () => {
      const { sara, jobId } = await held(5);
      expect(await recoverControl(NOW)).toBeGreaterThanOrEqual(1);
      const row = await readControl(sara.brickId);
      expect(await beginTransition(sara.brickId, 'agent', row?.epoch ?? 0, 'fencing')).not.toBeNull();
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      // While this leader's fence runs, another one takes the number over and a newer line is written
      const original = prisma.computerJob.count.bind(prisma.computerJob) as (args: never) => Promise<number>;
      let done = false;
      const spy = jest.spyOn(prisma.computerJob, 'count').mockImplementation(((args: never) => {
        // The look at the end of the fence's rounds (any job still running?): the last thing before the person gets the screen
        const where = (args as { where?: { status?: string; OR?: unknown } }).where;
        if (!done && where?.status === 'running' && !where.OR) {
          done = true;
          return (async () => {
            await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlEpoch: { increment: 1 } } });
            await prisma.computerJobTelling.create({ data: { jobId, seq: 99, kind: 'screen_back', createdAt: NOW } });
            return original(args);
          })();
        }
        return original(args);
      }) as never);
      try {
        await recoverControl(NOW);
      } finally {
        spy.mockRestore();
      }
      expect(done).toBe(true);
      expect((await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId, seq: 99 } })).staleAt).toBeNull();
    });

    it('the person’s own Hand back is never told back to them, and writes no line', async () => {
      const { sara, jobId } = await held(5);
      expect((await handBack(sara.brickId, sara.id)).ok).toBe(true);
      expect(await tellings(jobId)).toEqual([]);
    });
  });

  describe('a wait is told whoever holds the screen', () => {
    it('is offered once for a job the person took over before they heard of it, and for a screen that was already theirs', async () => {
      const { sara, jobId } = await running();
      expect((await requestHandover(jobId, 'signin', NOW))?.status).toBe('waiting');
      expect((await takeOver(sara.brickId, sara.id, NOW)).ok).toBe(true);
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: 'waiting', control: 'person', waitingFor: 'signin', handoverUntold: true });
      // A reader that does not say it knows `screen_yours` (today's game) is not told a wait the person already holds the screen for: it would say "Tap Take over"
      expect((await reportsToTell(200, new Date(), { accepts: ['screen_back', 'reminder'] })).filter((one) => one.jobId === jobId)).toEqual([]);
      const [needs] = await mine(jobId);
      expect(needs).toMatchObject({ kind: 'needs', waitingFor: 'signin', seq: 1, screenYours: true });
      await keepReportTold(jobId, 'needs', needs.seq);
      expect(await mine(jobId)).toEqual([]);
    });
  });

  describe('a take over whose check is still running', () => {
    it('is not told yet (it would go out without the screen being theirs, and a wait is told once); it is told as theirs when the check is over', async () => {
      const { sara, jobId } = await running();
      await requestHandover(jobId, 'signin', NOW);
      await takeOver(sara.brickId, sara.id, NOW);
      // The check is running: the computer is `fencing` under a live lease, the check has not said it is blocked
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'fencing', controlLeaseUntil: new Date(Date.now() + 60_000), takeOverCheck: null } });
      expect(await mine(jobId)).toEqual([]);
      expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).handoverUntold).toBe(true);
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'human_ready', controlLeaseUntil: null } });
      expect((await mine(jobId))[0]).toMatchObject({ kind: 'needs', screenYours: true });
    });

    it('a wait the person holds while the computer is going back to Brick is not told: that return ends it, and "Tap Take over" would be about a wait that is ending', async () => {
      const { sara, jobId } = await running();
      await requestHandover(jobId, 'signin', NOW);
      await takeOver(sara.brickId, sara.id, NOW);
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'returning' } });
      expect(await mine(jobId)).toEqual([]);
      expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).handoverUntold).toBe(true);
      // Not going back any more: told as before
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'human_ready' } });
      expect((await mine(jobId))[0]).toMatchObject({ kind: 'needs', screenYours: true });
    });

    it('is told at once, without the screen being theirs, when the check said it is blocked (they are to be asked)', async () => {
      const { sara, jobId } = await running();
      await requestHandover(jobId, 'signin', NOW);
      await takeOver(sara.brickId, sara.id, NOW);
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'fencing', controlLeaseUntil: new Date(Date.now() + 60_000), takeOverCheck: 'blocked' } });
      const [needs] = await mine(jobId);
      expect(needs).toMatchObject({ kind: 'needs', waitingFor: 'signin' });
      expect(needs.screenYours).toBeUndefined();
    });
  });

  describe('waits held back never take the places of the batch', () => {
    it('a wait in a take over check does not keep a newer wait out of a batch of one', async () => {
      const a = await running('checking');
      await requestHandover(a.jobId, 'signin', NOW);
      await takeOver(a.sara.brickId, a.sara.id, NOW);
      await prisma.brickComputer.update({ where: { botId: a.sara.brickId }, data: { controlState: 'fencing', controlLeaseUntil: new Date(Date.now() + 60_000), takeOverCheck: null } });
      await prisma.computerJob.update({ where: { id: a.jobId }, data: { stretchStarted: new Date(NOW.getTime() - 60 * 60_000) } });
      const b = await running('free');
      await requestHandover(b.jobId, 'signin', NOW);
      await prisma.computerJob.update({ where: { id: b.jobId }, data: { stretchStarted: new Date(NOW.getTime() - 5 * 60_000) } });
      const batch = (await reportsToTell(1, new Date(), { accepts: ACCEPTS })).filter((one) => one.jobId === a.jobId || one.jobId === b.jobId);
      expect(batch.map((one) => one.jobId)).toEqual([b.jobId]);
    });

    it('a screen_back held back while its computer returns does not keep a newer telling out of a batch of one', async () => {
      const old = await held(5, 'returning');
      const row = await readControl(old.sara.brickId);
      expect(await beginTransition(old.sara.brickId, 'human_ready', row?.epoch ?? 0, 'returning')).not.toBeNull();
      await prisma.computerJobTelling.create({ data: { jobId: old.jobId, seq: 1, kind: 'screen_back', createdAt: new Date(NOW.getTime() - 60 * 60_000) } });
      const young = await running('reminded');
      await requestHandover(young.jobId, 'signin', NOW);
      await prisma.computerJob.update({ where: { id: young.jobId }, data: { handoverUntold: false, stretchStarted: new Date(NOW.getTime() - 7 * 60_000) } });
      expect(await remindWaitingJobs(NOW, 10)).toBe(1);
      const told = await tellingsToTell(1, new Date(), ['screen_back', 'reminder']);
      expect(told.map((one) => `${one.jobId}:${one.kind}`)).toEqual([`${young.jobId}:reminder`]);
      // the held one stays pending, not stale
      expect((await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId: old.jobId } })).staleAt).toBeNull();
    });
  });

  describe('what a newer telling replaces', () => {
    it('a reminder written while a carried_on waited unsaid does not make it stale: the job is still on the machine, and both are said', async () => {
      const { jobId } = await running('carry');
      await prisma.computerJobTelling.create({ data: { jobId, seq: 1, kind: 'carried_on', createdAt: new Date(NOW.getTime() - 3 * 60_000) } });
      await prisma.computerJobTelling.create({ data: { jobId, seq: 2, kind: 'reminder', createdAt: new Date(NOW.getTime() - 2 * 60_000) } });
      // The reminder itself is only true of a wait this stretch: give the job one
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', control: 'brick', waitingFor: 'signin', stretchStarted: new Date(NOW.getTime() - 10 * 60_000) } });
      const told = await tellingsToTell(10, new Date(), ['carried_on', 'reminder']);
      expect(told.filter((one) => one.jobId === jobId).map((one) => one.kind)).toEqual(['carried_on', 'reminder']);
      expect((await prisma.computerJobTelling.findMany({ where: { jobId } })).every((one) => one.staleAt === null)).toBe(true);
    });

    it('a newer telling of the same kind, or of a kind that says the job\'s state as it was, still replaces the older one', async () => {
      const { jobId } = await running('replaced');
      await prisma.computerJobTelling.create({ data: { jobId, seq: 1, kind: 'carried_on', createdAt: new Date(NOW.getTime() - 3 * 60_000) } });
      await prisma.computerJobTelling.create({ data: { jobId, seq: 2, kind: 'carried_on', createdAt: new Date(NOW.getTime() - 2 * 60_000) } });
      const told = await tellingsToTell(10, new Date(), ['carried_on']);
      expect(told.filter((one) => one.jobId === jobId).map((one) => one.seq)).toEqual([2]);
      expect((await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId, seq: 1 } })).staleAt).not.toBeNull();
    });
  });

  describe('a wait whose take over was blocked', () => {
    it('is told, but never as a screen that is the person’s: the computer is still being checked and refuses input', async () => {
      const { sara, jobId } = await running();
      await requestHandover(jobId, 'signin', NOW);
      await takeOver(sara.brickId, sara.id, NOW);
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'fencing' } });
      const [needs] = await mine(jobId);
      expect(needs).toMatchObject({ kind: 'needs', waitingFor: 'signin' });
      expect(needs.screenYours).toBeUndefined();
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'human_ready' } });
      expect((await mine(jobId))[0]).toMatchObject({ screenYours: true });
    });
  });

  describe('one reminder halfway through the wait', () => {
    async function waiting(startedMinutesAgo: number, name = 'sara') {
      const { sara, jobId } = await running(name);
      await requestHandover(jobId, 'signin', NOW);
      await prisma.computerJob.update({ where: { id: jobId }, data: { handoverUntold: false, stretchStarted: new Date(NOW.getTime() - startedMinutesAgo * 60_000) } });
      return { sara, jobId };
    }

    it('is written once, after half the wait and before the end, and is said once', async () => {
      const { jobId } = await waiting(7);
      // The wait is 10 minutes in this test: half is 5
      expect(await remindWaitingJobs(NOW, 10)).toBe(1);
      expect(await remindWaitingJobs(NOW, 10)).toBe(0);
      expect((await tellings(jobId)).map((one) => one.kind)).toEqual(['reminder']);
      const [said] = await mine(jobId, NOW);
      expect(said).toMatchObject({ kind: 'reminder', title: 'Avatar render' });
      await keepReportTold(jobId, 'reminder', said.seq, { delivered: true });
      expect(await mine(jobId, NOW)).toEqual([]);
    });

    it('is not written before half the wait, after its end, for a wait not yet told, or for a screen that is the person’s', async () => {
      const early = await waiting(3, 'early');
      const late = await waiting(11, 'late');
      const untold = await waiting(7, 'untold');
      await prisma.computerJob.update({ where: { id: untold.jobId }, data: { handoverUntold: true } });
      const theirs = await waiting(7, 'theirs');
      await prisma.computerJob.update({ where: { id: theirs.jobId }, data: { control: 'person' } });
      expect(await remindWaitingJobs(NOW, 10)).toBe(0);
      for (const one of [early, late, untold, theirs]) expect(await tellings(one.jobId)).toEqual([]);
    });

    it('is not said when the wait was answered meanwhile', async () => {
      const { jobId } = await waiting(7);
      await remindWaitingJobs(NOW, 10);
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'running', waitingFor: null } });
      expect(await mine(jobId, NOW)).toEqual([]);
    });

    it('a reminder not said yet is stale once its wait was answered and a new wait began: only the wait it was written in hears it', async () => {
      const { jobId } = await waiting(7);
      expect(await remindWaitingJobs(NOW, 10)).toBe(1);
      expect(await mine(jobId, NOW)).toHaveLength(1);
      // The job went on and asks again: a new stretch that began after the reminder was written
      await prisma.computerJob.update({ where: { id: jobId }, data: { stretchStarted: new Date(NOW.getTime() + 1000) } });
      expect(await mine(jobId, NOW)).toEqual([]);
      expect((await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId } })).staleAt).not.toBeNull();
    });

    it('waits that already had their reminder never take the places of the batch: a later wait still gets its own', async () => {
      const older = await waiting(8, 'older');
      const newer = await waiting(6, 'newer');
      // One place in the batch: the older wait is reminded first
      expect(await remindWaitingJobs(NOW, 10, 1)).toBe(1);
      expect((await tellings(older.jobId)).map((one) => one.kind)).toEqual(['reminder']);
      // The next sweep passes over it and reaches the newer one, though the older still matches the window
      expect(await remindWaitingJobs(NOW, 10, 1)).toBe(1);
      expect((await tellings(newer.jobId)).map((one) => one.kind)).toEqual(['reminder']);
      expect(await remindWaitingJobs(NOW, 10, 1)).toBe(0);
    });

    it('pages by the last wait read, never by an offset: a wait answered between two pages never makes the next due wait lose its reminder', async () => {
      const first = await waiting(9, 'first');
      const second = await waiting(8, 'second');
      // The first wait already had its reminder, so the first page holds nothing due and the second page is read
      await prisma.computerJobTelling.create({ data: { jobId: first.jobId, seq: 1, kind: 'reminder', createdAt: new Date(NOW.getTime() - 4 * 60_000) } });
      const original = prisma.computerJob.findMany.bind(prisma.computerJob) as (args: unknown) => Promise<unknown>;
      let pages = 0;
      const spy = jest.spyOn(prisma.computerJob, 'findMany').mockImplementation((async (args: unknown) => {
        const page = await original(args);
        pages += 1;
        // After the first page is read, the first wait is answered: with an offset of one, the second wait would slide into the place that is skipped
        if (pages === 1) await prisma.computerJob.update({ where: { id: first.jobId }, data: { status: 'running', waitingFor: null } });
        return page;
      }) as never);
      try {
        expect(await remindWaitingJobs(NOW, 10, 1)).toBe(1);
      } finally {
        spy.mockRestore();
      }
      expect((await tellings(second.jobId)).map((one) => one.kind)).toEqual(['reminder']);
    });

    it('a finish the runner committed after the candidates were read ends the wait: it is not reminded, the finish is told instead', async () => {
      const { jobId } = await waiting(7);
      const original = prisma.computerJob.findMany.bind(prisma.computerJob) as (args: unknown) => Promise<unknown>;
      const spy = jest.spyOn(prisma.computerJob, 'findMany').mockImplementation((async (args: unknown) => {
        const page = await original(args);
        await prisma.computerFinishIntent.create({ data: { jobId, outcome: 'done' } });
        return page;
      }) as never);
      try {
        expect(await remindWaitingJobs(NOW, 10)).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect(await tellings(jobId)).toEqual([]);
    });

    it('a later wait of the same job gets its own reminder', async () => {
      const { jobId } = await waiting(7);
      expect(await remindWaitingJobs(NOW, 10)).toBe(1);
      // The job went on and asks again: a new stretch, and a reminder that was written before it does not count for it
      await prisma.computerJob.update({ where: { id: jobId }, data: { stretchStarted: new Date(NOW.getTime() + 1000 - 7 * 60_000) } });
      const first = await prisma.computerJobTelling.findFirstOrThrow({ where: { jobId } });
      await prisma.computerJobTelling.update({ where: { id: first.id }, data: { createdAt: new Date(NOW.getTime() - 20 * 60_000) } });
      expect(await remindWaitingJobs(new Date(NOW.getTime() + 1000), 10)).toBe(1);
      expect(await tellings(jobId)).toHaveLength(2);
    });
  });
});
