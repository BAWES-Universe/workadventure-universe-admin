/**
 * Who has a Brick's computer while it changes hands (audit F02, acceptance A17 and A18), against a real database and the pretend provider.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-control-db.test.ts --runInBand
 *
 * The rule under test: the person's screen input and the agent's work are never both authorized, a take over answers only once its
 * fence is PROVED, a hand back resumes the agent only after the person's input has been revoked and drained, and a change of hands a
 * request died in is finished by the next one.
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
// The real Home page writer, watched: what is asked of it when the hands change
jest.mock('@/lib/computer-screen-home', () => {
  const actual = jest.requireActual('@/lib/computer-screen-home');
  return { ...actual, showAfterHandsChanged: jest.fn(actual.showAfterHandsChanged) };
});

import { prisma } from '@/lib/db';
import { showAfterHandsChanged } from '@/lib/computer-screen-home';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';
import { createBrick } from '@/lib/brick-create';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { isFenceCheckCommand, isFenceCommand } from '@/lib/computer-fence-script';
const isPlainFence = (command: string) => isFenceCommand(command) && !isFenceCheckCommand(command);
import { fenceMachine, finishJob, giveComputer, handBack, recoverControl, requestHandover, startJob, sweepComputers, takeOver, planEffect, fillInDetails } from '@/lib/computer';
import { authorizeHumanInput, beginTransition, CONTROL_TIMING, closeInputSocket, drainHumanInput, finishTransition, readControl, releaseIfUnheld, resumeTransition, UNHELD_RETURN } from '@/lib/computer-control';
import { checkScreen, openScreen, releaseScreen, screenTicket, switchScreen } from '@/lib/computer-screen';
import { mintJobToken, verifyJobToken } from '@/lib/computer-token';
import { prepareJob, startTurn } from '@/lib/computer-broker';
import { FILES_LIST_COMMAND } from '@/lib/computer-files';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date('2026-11-15T12:00:00Z');
const people: string[] = [];
let made = 0;
const env = process.env.COMPUTER_PROVIDER;
let fake: FakeComputerProvider;
const savedTiming = { ...CONTROL_TIMING };

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  return { id: user.id, brickId: brick.id };
}

const setUp = () =>
  saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');

const wipe = async () => {
  await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
  await prisma.brickInputSocket.deleteMany({});
  await prisma.meterEvent.deleteMany({});
  await prisma.meterReservation.deleteMany({});
  await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits'] } } });
};

async function running(name = 'sara') {
  const sara = await person(name);
  await giveComputer(sara.brickId, sara.id);
  const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Job' }, NOW);
  if (!started.ok) throw new Error('the job did not start');
  return { sara, jobId: started.job.id };
}

/**
 * A fence that cannot be proved: the computer has no note to fence by (`unmarked=1`, exit 3), so nothing can be said about what runs on it. The machine is stopped (a still running program, `remaining=N`, is a different
 * answer: see "the honest check before take over" below).
 */
const UNPROVABLE = { stdout: 'unmarked=1\n', exitCode: 3 };

/** A fence that stays pending until the test lets it go (the machine is slow to stop what the agent started). */
function slowFence() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  fake.execAnswer = async (command) => {
    if (isPlainFence(command)) await gate;
    return isFenceCheckCommand(command) ? { stdout: 'remaining=0\n' } : {};
  };
  return release;
}

const fences = () => fake.commands.filter((entry) => isPlainFence(entry.command)).length;
const until = async (ok: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waited too long');
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settled = async <T,>(promise: Promise<T>, ms = 250): Promise<{ done: true; value: T } | { done: false }> =>
  Promise.race([promise.then((value) => ({ done: true as const, value })), pause(ms).then(() => ({ done: false as const }))]);

run('who has a Brick’s computer while it changes hands (F02, A17, A18)', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    process.env.BOT_SERVICE_TOKEN ||= 'a-test-service-token';
  });
  beforeEach(async () => {
    await wipe();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    fake = new FakeComputerProvider();
    setComputerProviderForTests(fake);
    Object.assign(CONTROL_TIMING, savedTiming, { pollMs: 10, joinMs: 2000, inputLeaseMs: 300, openLeaseMs: 300 });
    await setUp();
  });
  afterAll(async () => {
    Object.assign(CONTROL_TIMING, savedTiming);
    await wipe();
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  describe('the take over (A17)', () => {
    it('gives the person no input while the fence is still pending, and the take over does not answer until it is proved', async () => {
      const { sara } = await running();
      const release = slowFence();
      const first = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() === 1);
      // The jobs are already the person's (nothing runs under Brick's hands), but the fence is not proved: there is no input to ask for
      expect(await prisma.computerJob.findFirstOrThrow({ where: { botId: sara.brickId } })).toMatchObject({ status: 'waiting', control: 'person' });
      expect(await screenTicket(sara.brickId, sara.id, 'input', NOW)).toEqual({ ok: false, reason: 'securing' });
      expect((await readControl(sara.brickId))?.state).toBe('fencing');
      expect((await settled(first)).done).toBe(false);
      release();
      expect(await first).toMatchObject({ ok: true, job: { control: 'person' } });
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      const ticket = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      expect(ticket.ok).toBe(true);
      expect(await openScreen(ticket.ok ? ticket.ticket : '', NOW)).toMatchObject({ ok: true, mode: 'input' });
    });

    it('refuses an input socket opened with a ticket made before the fence was proved', async () => {
      const { sara } = await running();
      // A watch ticket is allowed (it only looks); an input ticket made by any other means cannot be opened mid-fence either
      const release = slowFence();
      const first = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() === 1);
      const control = await readControl(sara.brickId);
      // Whatever epoch a page guessed: the control is not human_ready, so every input ask is refused
      expect(control?.state).toBe('fencing');
      const watch = await screenTicket(sara.brickId, sara.id, 'watch', NOW);
      expect(watch.ok).toBe(true);
      release();
      await first;
      const ticket = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      if (!ticket.ok) throw new Error('no ticket');
      expect(await checkScreen(ticket.ticket, NOW)).toEqual({ ok: true, mode: 'input' });
    });

    it('two tabs taking over at the same moment share one fence, and neither is told it is done before it is', async () => {
      const { sara } = await running();
      const release = slowFence();
      const tabA = takeOver(sara.brickId, sara.id, NOW);
      const tabB = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() >= 1);
      await pause(150);
      expect(fences()).toBe(1);
      expect((await settled(tabA, 50)).done).toBe(false);
      expect((await settled(tabB, 50)).done).toBe(false);
      release();
      const [a, b] = await Promise.all([tabA, tabB]);
      expect(a).toMatchObject({ ok: true });
      expect(b).toMatchObject({ ok: true });
      expect(fences()).toBe(1);
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
    });

    it('a second take over that comes while the fence is slow waits for it and says "still going" if it takes too long, never success', async () => {
      const { sara } = await running();
      const release = slowFence();
      const first = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() === 1);
      CONTROL_TIMING.joinMs = 200;
      expect(await takeOver(sara.brickId, sara.id, NOW)).toEqual({ ok: false, reason: 'in_progress' });
      release();
      expect(await first).toMatchObject({ ok: true });
    });

    it('two app servers: only one of two compare-and-sets begins the transition', async () => {
      const { sara } = await running();
      const row = await readControl(sara.brickId);
      const results = await Promise.all([1, 2, 3, 4].map(() => beginTransition(sara.brickId, 'agent', row?.epoch ?? 0, 'fencing')));
      expect(results.filter((epoch) => epoch !== null)).toHaveLength(1);
    });

    it('a fence that cannot be proved leaves no input: the machine is stopped, and a stop that is not proved keeps control closed until it is', async () => {
      const { sara, jobId } = await running();
      fake.execAnswer = async (command) => (isFenceCheckCommand(command) ? UNPROVABLE : {});
      const row = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } });
      // The stop does not take: the machine stays awake
      fake.stuckAwake.add(row.providerRef as string);
      expect(await takeOver(sara.brickId, sara.id, NOW)).toEqual({ ok: false, reason: 'not_secured' });
      expect((await readControl(sara.brickId))?.state).toBe('fencing');
      expect(await screenTicket(sara.brickId, sara.id, 'input', NOW)).toEqual({ ok: false, reason: 'securing' });
      expect(await mintJobToken(jobId, 'model', NOW)).toEqual({ ok: false, reason: 'not_running' });
      // The machine is proved stopped later: the sweep completes the take over (nothing can act on a stopped machine; the person has no screen until it wakes)
      fake.stuckAwake.clear();
      await sweepComputers(NOW);
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      expect(await screenTicket(sara.brickId, sara.id, 'input', NOW)).toEqual({ ok: false, reason: 'resting' });
    });

    it('a fence that is not proved but whose machine IS proved stopped is closed: no screen, and the agent is not admitted', async () => {
      const { sara, jobId } = await running();
      fake.execAnswer = async (command) => (isFenceCheckCommand(command) ? UNPROVABLE : {});
      expect(await takeOver(sara.brickId, sara.id, NOW)).toMatchObject({ ok: true });
      expect(await screenTicket(sara.brickId, sara.id, 'input', NOW)).toEqual({ ok: false, reason: 'resting' });
      expect(await mintJobToken(jobId, 'model', NOW)).toEqual({ ok: false, reason: 'not_running' });
    });

    it('a read-only job alongside another one: the take over is refused as shared (the keyboard rule, GPT audit finding 5), nothing is fenced, both keep running under Brick', async () => {
      const { sara, jobId } = await running();
      // Only jobs that read run side by side (a job that may sign in has the machine alone): the first one only looks too
      await prisma.computerJob.update({ where: { id: jobId }, data: { writes: false } });
      const reader = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Read', writes: false }, NOW);
      if (!reader.ok) throw new Error('no reader');
      expect(await takeOver(sara.brickId, sara.id, NOW)).toEqual({ ok: false, reason: 'shared' });
      expect(fences()).toBe(0);
      const jobs = await prisma.computerJob.findMany({ where: { botId: sara.brickId } });
      expect(jobs.map((job) => `${job.status}/${job.control}/${job.writes}`).sort()).toEqual(['running/brick/false', 'running/brick/false']);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      // The agent's keys still work: nothing was taken from it
      expect(await mintJobToken(jobId, 'model', NOW)).toMatchObject({ token: expect.any(String) });
    });

    it('a job asked for while the fence is pending waits in line, and runs once the job the person had ends', async () => {
      const { sara, jobId } = await running();
      await prisma.computerJob.update({ where: { id: jobId }, data: { writes: false } });
      const release = slowFence();
      const first = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() === 1);
      const reader = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Read', writes: false }, NOW);
      expect(reader.ok && reader.job.status).toBe('queued');
      release();
      await first;
      await handBack(sara.brickId, sara.id);
      await sweepComputers(new Date(NOW.getTime() + 60_000));
      // The job the person had became a writer when they took it (GPT audit finding 5): the reader waits until it ends and its browser is cleared
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: 'running', writes: true });
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: reader.ok ? reader.job.id : '' } })).toMatchObject({ status: 'queued' });
      await finishJob(jobId, 'done', new Date(NOW.getTime() + 120_000));
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: reader.ok ? reader.job.id : '' } })).toMatchObject({ status: 'running' });
    });

    it('the agent’s work is not authorized while the fence is pending or after: no key, no relay, no turn, no effect', async () => {
      const { sara, jobId } = await running();
      const before = (await mintJobToken(jobId, 'model', NOW)) as { token: string };
      const release = slowFence();
      const first = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() === 1);
      expect((await verifyJobToken(before.token, 'model', NOW)).ok).toBe(false);
      expect(await mintJobToken(jobId, 'model', NOW)).toEqual({ ok: false, reason: 'not_running' });
      expect(await prepareJob(jobId, 'https://bot-server.example.test', NOW)).toMatchObject({ ok: false, reason: 'person_has_it' });
      expect(await startTurn(jobId, 'carry on')).toMatchObject({ ok: false, reason: 'person_has_it' });
      release();
      await first;
      expect(await prepareJob(jobId, 'https://bot-server.example.test', NOW)).toMatchObject({ ok: false, reason: 'person_has_it' });
    });

    it('the person’s "fill in my details" tap is only taken once the fence is proved', async () => {
      const { sara, jobId } = await running();
      const ready = { what: 'Your details', where: 'Step 1' };
      await requestHandover(jobId, 'details', NOW, ready);
      const release = slowFence();
      const first = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() === 1);
      expect(await fillInDetails(sara.brickId, sara.id, ready)).toEqual({ ok: false, reason: 'not_in_control' });
      release();
      await first;
      const asked = await fillInDetails(sara.brickId, sara.id, ready);
      expect(asked.ok).toBe(true);
      const key = asked.ok ? asked.job.detailsToFill[0].key : '';
      expect(await planEffect(jobId, { key, kind: 'details' })).toEqual({ ok: true, already: false });
    });
  });

  describe('a tap that is spent while control is going back to Brick (the claim holds the computer’s row)', () => {
    /** After the first read of the computer's row, control starts going back to Brick: what a hand back does in the gap between a check and the write that follows it. */
    function handBackAfterFirstRead(botId: string) {
      const original = prisma.brickComputer.findUnique.bind(prisma.brickComputer) as (args: unknown) => Promise<unknown>;
      let flipped = false;
      return jest.spyOn(prisma.brickComputer, 'findUnique').mockImplementation((async (args: unknown) => {
        const row = await original(args);
        if (!flipped) {
          flipped = true;
          await prisma.brickComputer.update({ where: { botId }, data: { controlState: 'returning' } });
        }
        return row;
      }) as never);
    }

    async function approved() {
      const { sara, jobId } = await running();
      const ready = { what: 'Your details', where: 'Step 1' };
      await requestHandover(jobId, 'details', NOW, ready);
      await takeOver(sara.brickId, sara.id, NOW);
      const asked = await fillInDetails(sara.brickId, sara.id, ready);
      if (!asked.ok) throw new Error('not approved');
      return { sara, jobId, ready, key: asked.job.detailsToFill[0].key };
    }

    it('is not claimed once control has started going back: the effect stays approved, never planned', async () => {
      const { sara, jobId, key } = await approved();
      const spy = handBackAfterFirstRead(sara.brickId);
      try {
        expect(await planEffect(jobId, { key, kind: 'details' })).toEqual({ ok: false, reason: 'hand_over_first' });
      } finally {
        spy.mockRestore();
      }
      expect((await prisma.computerEffect.findFirstOrThrow({ where: { jobId, effectKey: key } })).state).toBe('approved');
    });

    it('is not written once control has started going back: the person is told they do not have the machine', async () => {
      const { sara, jobId } = await running('omar');
      const ready = { what: 'Your details', where: 'Step 1' };
      await requestHandover(jobId, 'details', NOW, ready);
      await takeOver(sara.brickId, sara.id, NOW);
      const spy = handBackAfterFirstRead(sara.brickId);
      try {
        expect(await fillInDetails(sara.brickId, sara.id, ready)).toEqual({ ok: false, reason: 'not_in_control' });
      } finally {
        spy.mockRestore();
      }
      expect(await prisma.computerEffect.count({ where: { jobId } })).toBe(0);
    });

    it('two tries at the same moment still claim it once', async () => {
      const { jobId, key } = await approved();
      const answers = await Promise.all([planEffect(jobId, { key, kind: 'details' }), planEffect(jobId, { key, kind: 'details' })]);
      expect(answers.filter((answer) => answer.ok && answer.already === false)).toHaveLength(1);
      expect(answers.filter((answer) => !answer.ok)).toHaveLength(1);
    });
  });

  describe('crashes between stages (A17)', () => {
    it('a take over whose leader died after moving the jobs is finished by the next take over, and the fence is run', async () => {
      const { sara } = await running();
      // The leader got as far as claiming the transition and moving the job, then the server died
      const row = await readControl(sara.brickId);
      const epoch = await beginTransition(sara.brickId, 'agent', row?.epoch ?? 0, 'fencing');
      expect(epoch).not.toBeNull();
      await prisma.computerJob.updateMany({ where: { botId: sara.brickId }, data: { status: 'waiting', control: 'person' } });
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      expect(fences()).toBe(0);
      expect(await takeOver(sara.brickId, sara.id, NOW)).toMatchObject({ ok: true });
      expect(fences()).toBe(1);
      // The next take over took the lease over under a new number, so the leader that died cannot finish what it began
      expect(await readControl(sara.brickId)).toMatchObject({ state: 'human_ready', epoch: (epoch as number) + 1 });
    });

    it('a leader that stalled past its lease cannot stop the machine after another request took the transition over and proved the fence', async () => {
      const { sara } = await running();
      let calls = 0;
      let failChecks = false;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      // Only the first leader's fence waits at the gate; every later one (the second leader's) goes straight through and is proved
      fake.execAnswer = async (command) => {
        if (isPlainFence(command)) {
          if (++calls === 1) await gate;
          return {};
        }
        return isFenceCheckCommand(command) ? (failChecks ? UNPROVABLE : { stdout: 'remaining=0\n' }) : {};
      };
      const stalled = takeOver(sara.brickId, sara.id, NOW);
      await until(() => calls === 1);
      // Its lease runs out while it is stuck, and the next take over resumes the same transition and proves the fence
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      expect(await takeOver(sara.brickId, sara.id, NOW)).toMatchObject({ ok: true });
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      const before = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } });
      // The stalled leader wakes up with a fence that does not prove: it must not stop the machine the person now holds
      failChecks = true;
      release();
      expect(await stalled).toMatchObject({ ok: true });
      const after = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } });
      expect(after.machine).toBe(before.machine);
      expect(after.controlState).toBe('human_ready');
      // ...and it sends nothing more on the way out: the second leader's one fence and the stalled leader's own one, not another attempt after its check failed
      expect(fences()).toBe(2);
    });

    it('a leader that passed its check and then stalls inside the stop cannot have the person given the screen while the stop may still take effect', async () => {
      const { sara } = await running();
      // The fence never proves, so the leader goes on to stop the machine; the stop is slow
      fake.execAnswer = async (command) => (isFenceCheckCommand(command) ? UNPROVABLE : {});
      let reached!: () => void;
      const inStop = new Promise<void>((resolve) => (reached = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const stop = fake.stop.bind(fake);
      fake.stop = async (ref: string) => {
        reached();
        await gate;
        return stop(ref);
      };
      const leader = takeOver(sara.brickId, sara.id, NOW);
      await inStop;
      const control = await readControl(sara.brickId);
      expect(control?.state).toBe('fencing');
      // Another leader proved the fence and tries to give the person the screen while the first one's stop is still out
      let moved = false;
      const finishing = finishTransition(sara.brickId, 'fencing', control!.epoch, 'human_ready').then((done) => { moved = done; return done; });
      await waitUntilBlockedOnLock();
      // It has not been able to: the stop holds the computer's row until it is over
      expect(moved).toBe(false);
      expect((await readControl(sara.brickId))?.state).toBe('fencing');
      release();
      await leader;
      expect(await finishing).toBeDefined();
    });

    it('the record of a stop is written while the computer\'s row is still held: a state a replacement transition writes afterwards is never overwritten by it', async () => {
      const { sara } = await running();
      fake.execAnswer = async (command) => (isFenceCheckCommand(command) ? UNPROVABLE : {});
      let reached!: () => void;
      const inStop = new Promise<void>((resolve) => (reached = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const stop = fake.stop.bind(fake);
      let replacement: Promise<unknown> = Promise.resolve();
      fake.stop = async (ref: string) => {
        reached();
        // A replacement writes the machine's state while the stop is out: it waits for the row, so it can only come after the stop is recorded.
        // It is started here with then() (a Prisma query is lazy and runs only when awaited), and not waited for: it stays blocked on the row lock
        replacement = prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { machine: 'resting' } }).then((result) => result);
        await gate;
        return stop(ref);
      };
      // Where the stop was recorded after the lock was let go, the replacement is made to come first (the order a slow write could give), so the stop record
      // would overwrite it
      const update = prisma.brickComputer.updateMany.bind(prisma.brickComputer);
      const spy = jest.spyOn(prisma.brickComputer, 'updateMany').mockImplementation(((args: { data?: { machine?: string } }) => {
        const isStopRecord = args?.data?.machine === 'stopped' || args?.data?.machine === 'stopping';
        return isStopRecord ? replacement.then(() => update(args as never)) : update(args as never);
      }) as never);
      try {
        const leader = takeOver(sara.brickId, sara.id, NOW);
        await inStop;
        // Wait until the database shows the replacement's UPDATE waiting on a lock (not a fixed delay): only then has it reached the row the stop holds
        await waitUntilBlockedOnLock();
        expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } })).machine).not.toBe('resting');
        release();
        await leader;
        await replacement;
      } finally {
        spy.mockRestore();
      }
      expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } })).machine).toBe('resting');
    });

    it('a leader whose lease was taken over before it started sends no cancel and no fence at all', async () => {
      const { sara, jobId } = await running();
      await prisma.computerJob.update({ where: { id: jobId }, data: { agentResponseId: 'resp-1' } });
      const row = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } });
      const cancels: string[] = [];
      const original = fake.cancelTurn.bind(fake);
      fake.cancelTurn = async (ref: string, id: string) => {
        cancels.push(id);
        return original(ref, id);
      };
      const lost = await fenceMachine(sara.brickId, async () => false);
      expect(lost).toBe('lost');
      expect(cancels).toEqual([]);
      expect(fences()).toBe(0);
      expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } })).machine).toBe(row.machine);
    });

    it('a fence that fails before it could stop the machine is not proved while the machine is still working', async () => {
      const { sara, jobId } = await running();
      await prisma.computerJob.update({ where: { id: jobId }, data: { agentResponseId: 'resp-1' } });
      // The turn is cancelled, then noting that fails (the database away a moment): the fence ends in an error before it could stop anything
      const real = prisma.computerJob.updateMany.bind(prisma.computerJob);
      const spy = jest.spyOn(prisma.computerJob, 'updateMany').mockImplementation(((args: { data?: { agentResponseId?: unknown } }) => {
        if (args?.data && 'agentResponseId' in args.data && args.data.agentResponseId === null) return Promise.reject(new Error('database away'));
        return real(args as never);
      }) as unknown as typeof prisma.computerJob.updateMany);
      try {
        expect(await takeOver(sara.brickId, sara.id, NOW)).toEqual({ ok: false, reason: 'not_secured' });
      } finally {
        spy.mockRestore();
      }
      expect((await readControl(sara.brickId))?.state).toBe('fencing');
      expect(await screenTicket(sara.brickId, sara.id, 'input', NOW)).toEqual({ ok: false, reason: 'securing' });
    });

    it('a take over whose leader is alive (its lease has not run out) is joined, never taken over', async () => {
      const { sara } = await running();
      const row = await readControl(sara.brickId);
      await beginTransition(sara.brickId, 'agent', row?.epoch ?? 0, 'fencing');
      CONTROL_TIMING.joinMs = 200;
      expect(await takeOver(sara.brickId, sara.id, NOW)).toEqual({ ok: false, reason: 'in_progress' });
      expect(fences()).toBe(0);
    });

    it('the sweep finishes a take over its leader died in', async () => {
      const { sara } = await running();
      const row = await readControl(sara.brickId);
      await beginTransition(sara.brickId, 'agent', row?.epoch ?? 0, 'fencing');
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      expect(await recoverControl(NOW)).toBeGreaterThanOrEqual(1);
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
      expect(await prisma.computerJob.findFirstOrThrow({ where: { botId: sara.brickId } })).toMatchObject({ status: 'waiting', control: 'person' });
    });

    it('a hand back whose leader died after moving the jobs is finished: keys made before still end, and only then is Brick admitted', async () => {
      const { sara, jobId } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      const row = await readControl(sara.brickId);
      const epoch = await beginTransition(sara.brickId, 'human_ready', row?.epoch ?? 0, 'returning');
      expect(epoch).not.toBeNull();
      // The jobs went back, then the server died before the keys were ended and control was given back
      await prisma.computerJob.updateMany({ where: { botId: sara.brickId }, data: { status: 'running', control: 'brick' } });
      const generation = (await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).controlGeneration;
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      // Brick is not admitted yet: control is still being handed back
      expect(await mintJobToken(jobId, 'model', NOW)).toEqual({ ok: false, reason: 'not_running' });
      expect(await startTurn(jobId, 'carry on')).toMatchObject({ ok: false, reason: 'person_has_it' });
      expect((await handBack(sara.brickId, sara.id)).ok).toBe(true);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).controlGeneration).toBeGreaterThan(generation);
      expect((await mintJobToken(jobId, 'model', NOW)).ok).toBe(true);
    });

    it('the sweep finishes a hand back its leader died in', async () => {
      const { sara } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      const row = await readControl(sara.brickId);
      await beginTransition(sara.brickId, 'human_ready', row?.epoch ?? 0, 'returning');
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      await recoverControl(NOW);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect(await prisma.computerJob.findFirstOrThrow({ where: { botId: sara.brickId } })).toMatchObject({ status: 'running', control: 'brick' });
    });

    it('computers the person is still using never keep a transition whose leader died out of the sweep, however small the page is', async () => {
      // Three people hold their computers with a job waiting for them: nothing is to be done for those
      for (const name of ['a', 'b', 'c']) {
        const held = await running(name);
        await takeOver(held.sara.brickId, held.sara.id, NOW);
      }
      const { sara } = await running('stuck');
      const row = await readControl(sara.brickId);
      await beginTransition(sara.brickId, 'agent', row?.epoch ?? 0, 'fencing');
      await prisma.brickComputer.updateMany({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
      // A page of one: the held computers are not candidates, so the one transition is the one looked at
      expect(await recoverControl(NOW, 1)).toBe(1);
      expect((await readControl(sara.brickId))?.state).toBe('human_ready');
    });

    it('a computer the person holds after their jobs are over goes back to Brick’s, so the next job can start', async () => {
      const { sara, jobId } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      // The job ended some way that did not go through the usual end (a row put right by hand): the sweep still puts control right
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      await recoverControl(NOW);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      const next = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Next' }, NOW);
      expect(next.ok && next.job.status).toBe('running');
    });
  });

  describe('input grants are never taken back or missed (F02)', () => {
    it('a shorter check after a longer grant does not shorten it: a hand back waits for the longest grant given', async () => {
      const { sara } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      const epoch = (await readControl(sara.brickId))?.epoch as number;
      expect(await authorizeHumanInput(sara.brickId, epoch, 10_000)).toBe(true);
      const long = (await readControl(sara.brickId))?.humanInputUntil as Date;
      // The gateway's check, a moment after the socket was opened: its own lease is shorter
      expect(await authorizeHumanInput(sara.brickId, epoch, 8_000)).toBe(true);
      expect((await readControl(sara.brickId))?.humanInputUntil?.getTime()).toBe(long.getTime());
      // A longer one still extends it
      expect(await authorizeHumanInput(sara.brickId, epoch, 20_000)).toBe(true);
      expect((await readControl(sara.brickId))?.humanInputUntil?.getTime()).toBeGreaterThan(long.getTime());
    });

    it('a grant (named or not) that races the release is either refused, or covered by the return lease: Brick is never admitted while a granted socket can still be used', async () => {
      for (let round = 0; round < 8; round++) {
        const named = round % 2 === 0;
        const { sara, jobId } = await running(`rel${round}`);
        await takeOver(sara.brickId, sara.id, NOW);
        const epoch = (await readControl(sara.brickId))?.epoch as number;
        await authorizeHumanInput(sara.brickId, epoch, 300);
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
        // A much longer grant lands at the very moment the release reads and moves control
        const [granted] = await Promise.all([authorizeHumanInput(sara.brickId, epoch, 60_000, named ? `rel-${round}` : undefined), releaseIfUnheld(sara.brickId)]);
        const after = await readControl(sara.brickId);
        if (granted) {
          // Whichever came first, the longer grant was seen: the hand back's lease runs to the end of it, and Brick is not admitted
          expect(after?.state).toBe('returning');
          expect(after?.leaseUntil?.getTime()).toBeGreaterThan(Date.now() + 50_000);
        } else {
          // Refused: the grant came after the state moved, and nothing is waited for beyond the short lease
          expect(['returning', 'agent']).toContain(after?.state);
        }
      }
    }, 60_000);
  });

  describe('the release and a grant, in both lock orders (no grant between the lease read and the state update)', () => {
    const gate = () => {
      let open: () => void = () => undefined;
      const wait = new Promise<void>((resolve) => (open = resolve));
      return { open, wait };
    };
    const ready = async (name: string) => {
      const { sara, jobId } = await running(name);
      await takeOver(sara.brickId, sara.id, NOW);
      const epoch = (await readControl(sara.brickId))?.epoch as number;
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      return { sara, epoch };
    };

    for (const named of [true, false]) {
      it(`${named ? 'a named' : 'an unnamed'} grant that is in flight (written, not yet committed) is waited for by the release, and its lease covers it`, async () => {
        const { sara, epoch } = await ready(named ? 'gate-n1' : 'gate-u1');
        const written = gate();
        const commit = gate();
        // The grant takes the computer's row first and writes, as a grant does, and holds its transaction open
        const grant = prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "brick_computers" WHERE "bot_id" = ${sara.brickId} FOR SHARE`;
            if (named) await tx.brickInputSocket.create({ data: { id: 'g-1', botId: sara.brickId, epoch, until: new Date(Date.now() + 60_000) } });
            else await tx.$executeRaw`UPDATE "brick_computers" SET "human_input_until" = ${new Date(Date.now() + 60_000)} WHERE "bot_id" = ${sara.brickId}`;
            written.open();
            await commit.wait;
          },
          { timeout: 30_000 },
        );
        await written.wait;
        const release = releaseIfUnheld(sara.brickId);
        // The release is shown waiting for the row: it takes it before it reads what was granted
        await waitUntilBlockedOnLock(1);
        commit.open();
        await grant;
        expect(await release).toBe(false);
        const after = await readControl(sara.brickId);
        expect(after?.state).toBe('returning');
        expect(after?.leaseUntil?.getTime()).toBeGreaterThan(Date.now() + 50_000);
      }, 30_000);

      it(`${named ? 'a named' : 'an unnamed'} grant that comes while the release holds the computer's row waits for it, and is refused once control has moved`, async () => {
        const { sara, epoch } = await ready(named ? 'gate-n2' : 'gate-u2');
        const holding = gate();
        const finish = gate();
        // The release's own first step: the row held for update, the state moved only when it is let go
        const moving = prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "brick_computers" WHERE "bot_id" = ${sara.brickId} FOR UPDATE`;
            holding.open();
            await finish.wait;
            await tx.brickComputer.updateMany({ where: { botId: sara.brickId, controlState: 'human_ready', controlEpoch: epoch }, data: { controlState: 'returning', controlEpoch: epoch + 1, controlLeaseUntil: new Date(Date.now() + 100) } });
          },
          { timeout: 30_000 },
        );
        await holding.wait;
        const grant = authorizeHumanInput(sara.brickId, epoch, 60_000, named ? 'g-2' : undefined);
        await waitUntilBlockedOnLock(1);
        finish.open();
        await moving;
        expect(await grant).toBe(false);
        expect(await prisma.brickInputSocket.count({ where: { botId: sara.brickId } })).toBe(0);
        expect((await readControl(sara.brickId))?.humanInputUntil).toBeNull();
      }, 30_000);
    }
  });

  describe('closed sockets and the return to Brick', () => {
    it('a closed socket keeps its row while its epoch can still authorize input, so a late check cannot open it again; the row goes once the epoch is over', async () => {
      const { sara } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      const epoch = (await readControl(sara.brickId))?.epoch as number;
      expect(await authorizeHumanInput(sara.brickId, epoch, 10_000, 'tab-a')).toBe(true);
      expect(await closeInputSocket(sara.brickId, 'tab-a', epoch)).toBe(true);
      // The row's time ran out long ago, and another Brick's hand back (any drain) cleans up: this row is still the proof that this socket was closed
      await prisma.brickInputSocket.updateMany({ where: { botId: sara.brickId }, data: { until: new Date(Date.now() - 5 * 60_000) } });
      await drainHumanInput(sara.brickId);
      expect(await prisma.brickInputSocket.count({ where: { botId: sara.brickId, id: 'tab-a' } })).toBe(1);
      // A delayed check with the same name does not give a second lease
      expect(await authorizeHumanInput(sara.brickId, epoch, 10_000, 'tab-a')).toBe(false);
      expect(await prisma.brickInputSocket.findFirstOrThrow({ where: { botId: sara.brickId, id: 'tab-a' } })).toMatchObject({ until: expect.any(Date) });
      // Once the epoch cannot authorize input any more (the computer left human_ready), it is only a row to forget
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'agent', controlEpoch: epoch + 1 } });
      await drainHumanInput(sara.brickId);
      expect(await prisma.brickInputSocket.count({ where: { botId: sara.brickId } })).toBe(0);
    });

    it('a no-job return ends once every named socket has closed, not when the lease written at the transition runs out; and the sweep ends it too', async () => {
      for (const bySweep of [false, true]) {
        const { sara, jobId } = await running(bySweep ? 'sweep' : 'again');
        await takeOver(sara.brickId, sara.id, NOW);
        const epoch = (await readControl(sara.brickId))?.epoch as number;
        const name = bySweep ? 'tab-sweep' : 'tab-again';
        expect(await authorizeHumanInput(sara.brickId, epoch, 60_000, name)).toBe(true);
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
        // No job left: control goes back through returning, with a lease that covers the open socket (a minute)
        expect(await releaseIfUnheld(sara.brickId)).toBe(false);
        const returning = await readControl(sara.brickId);
        expect(returning?.state).toBe('returning');
        expect(returning?.leaseUntil?.getTime()).toBeGreaterThan(Date.now() + 50_000);
        // The socket closes: its row is cut to the settle time, so the return is over a moment later, not after the minute
        expect(await closeInputSocket(sara.brickId, name, epoch)).toBe(true);
        await pause(CONTROL_TIMING.settleMs + 80);
        if (bySweep) {
          await recoverControl(new Date(Date.now() + 1000));
          expect((await readControl(sara.brickId))?.state).toBe('agent');
        } else {
          expect(await releaseIfUnheld(sara.brickId)).toBe(true);
          expect((await readControl(sara.brickId))?.state).toBe('agent');
        }
      }
    });

    it('leaves a restart that is being led alone: no job and no input is no reason to take its lease or end it', async () => {
      const { sara, jobId } = await running('restart');
      await takeOver(sara.brickId, sara.id, NOW);
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      const epoch = (await readControl(sara.brickId))?.epoch as number;
      const lease = new Date(Date.now() + 5 * 60_000);
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'returning', controlEpoch: epoch + 1, controlLeaseUntil: lease, takeOverCheck: 'restarting' } });
      expect(await releaseIfUnheld(sara.brickId)).toBe(false);
      await recoverControl(new Date(Date.now() + 1000));
      expect(await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } })).toMatchObject({ controlState: 'returning', controlEpoch: epoch + 1, controlLeaseUntil: lease, takeOverCheck: 'restarting' });
    });

    it('leaves an ordinary hand back that is being led alone: its leader still holds the lease until its own fence is done (no job is admitted meanwhile)', async () => {
      const { sara, jobId } = await running('leader');
      await takeOver(sara.brickId, sara.id, NOW);
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      const before = await readControl(sara.brickId);
      // The person's own hand back began: a leader holds the return and is working on its fence (nothing granted, no job left)
      const epoch = await beginTransition(sara.brickId, 'human_ready', before?.epoch as number, 'returning');
      expect(epoch).not.toBeNull();
      const led = await readControl(sara.brickId);
      expect(await releaseIfUnheld(sara.brickId)).toBe(false);
      await recoverControl(new Date(Date.now() + 1000));
      const after = await readControl(sara.brickId);
      expect(after).toMatchObject({ state: 'returning', epoch });
      expect(after?.leaseUntil?.getTime()).toBe(led?.leaseUntil?.getTime());
    });

    it('the Home page is told when a return ends without a hand back request waiting on it: the sweep finishing a hand back, and a release ending a lapsed return', async () => {
      const shown = showAfterHandsChanged as jest.Mock;
      for (const bySweep of [true, false]) {
        const { sara, jobId } = await running(bySweep ? 'shown-sweep' : 'shown-release');
        await takeOver(sara.brickId, sara.id, NOW);
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
        const before = await readControl(sara.brickId);
        // A return whose leader is gone: its lease ran out
        await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'returning', controlEpoch: (before?.epoch as number) + 1, controlLeaseUntil: new Date(Date.now() - 1000), takeOverCheck: null } });
        shown.mockClear();
        if (bySweep) await recoverControl(new Date(Date.now() + 1000));
        else expect(await releaseIfUnheld(sara.brickId)).toBe(true);
        expect((await readControl(sara.brickId))?.state).toBe('agent');
        expect(shown).toHaveBeenCalledWith(sara.brickId);
      }
    });

    it('the Home page is told when a take over finds nothing to take (the last job ended while it was fencing) and control goes straight back to Brick', async () => {
      const shown = showAfterHandsChanged as jest.Mock;
      const { sara, jobId } = await running('idle-fence');
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      shown.mockClear();
      await takeOver(sara.brickId, sara.id, NOW);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect(shown).toHaveBeenCalledWith(sara.brickId);
    });

    it('a lapsed return that nobody led (the release began it) is resumed as an ordinary return: its new leader keeps the lease, and the sweep does not end it under its leader; a restart keeps its check', async () => {
      for (const check of [UNHELD_RETURN, 'restarting'] as const) {
        const { sara, jobId } = await running(`resume-${check}`);
        await takeOver(sara.brickId, sara.id, NOW);
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
        const before = await readControl(sara.brickId);
        // A return whose lease ran out, left by whoever began it
        await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'returning', controlEpoch: (before?.epoch as number) + 1, controlLeaseUntil: new Date(Date.now() - 1000), takeOverCheck: check } });
        const lapsed = await readControl(sara.brickId);
        const epoch = await resumeTransition(sara.brickId, lapsed!);
        expect(epoch).toBe((lapsed?.epoch as number) + 1);
        const resumed = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } });
        // The resumed return has a leader now: only a restart's own check stays
        expect(resumed.takeOverCheck).toBe(check === 'restarting' ? 'restarting' : null);
        // The leader is working under its lease (no job, no input): neither the release nor the sweep may take the lease or end control
        expect(await releaseIfUnheld(sara.brickId)).toBe(false);
        await recoverControl(new Date(Date.now() + 1000));
        expect(await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } })).toMatchObject({ controlState: 'returning', controlEpoch: epoch, controlLeaseUntil: resumed.controlLeaseUntil });
      }
    });

    it('a return that the release itself began (nobody leads it) is the only one whose lease comes down', async () => {
      const { sara, jobId } = await running('released');
      await takeOver(sara.brickId, sara.id, NOW);
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      expect(await releaseIfUnheld(sara.brickId)).toBe(true);
      expect(await prisma.brickComputer.findUniqueOrThrow({ where: { botId: sara.brickId } })).toMatchObject({ controlState: 'agent', controlLeaseUntil: null, takeOverCheck: null });
    });

    it('does not end a return early while a named socket is still open', async () => {
      const { sara, jobId } = await running('open');
      await takeOver(sara.brickId, sara.id, NOW);
      const epoch = (await readControl(sara.brickId))?.epoch as number;
      await authorizeHumanInput(sara.brickId, epoch, 60_000, 'tab-open');
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done', control: 'brick', endedAt: NOW } });
      expect(await releaseIfUnheld(sara.brickId)).toBe(false);
      await recoverControl(new Date(Date.now() + 1000));
      expect(await releaseIfUnheld(sara.brickId)).toBe(false);
      expect((await readControl(sara.brickId))?.state).toBe('returning');
    });
  });

  describe('ending a job that the person holds', () => {
    it('a job that ends while the person holds the computer gives control back, after what the gateway was granted has drained', async () => {
      // The grant must still stand when the next job is asked for below, with room for what the test itself does while it drains: the file's 300 ms runs out first on a busy machine
      CONTROL_TIMING.openLeaseMs = 2000;
      const { sara, jobId } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      const ticket = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      if (!ticket.ok) throw new Error('no ticket');
      await openScreen(ticket.ticket, NOW);
      // Who had the computer each time its files were listed: what a person adds on their turn is not read until it is over
      const listedUnder: (string | undefined)[] = [];
      fake.execAnswer = async (command) => {
        if (command === FILES_LIST_COMMAND) listedUnder.push((await readControl(sara.brickId))?.state);
        return isFenceCheckCommand(command) ? { stdout: 'remaining=0\n' } : {};
      };
      // The ending waits for the computer to be Brick's again before it reads it
      const ending = finishJob(jobId, 'done', NOW);
      for (let tries = 0; tries < 200 && (await readControl(sara.brickId))?.state !== 'returning'; tries++) await pause(5);
      // The input is dead at once (the computer rests too); Brick is admitted only once the grant has run out
      expect((await checkScreen(ticket.ticket, NOW)).ok).toBe(false);
      expect((await readControl(sara.brickId))?.state).toBe('returning');
      const early = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Next' }, NOW);
      expect(early.ok && early.job.status).toBe('queued');
      expect(listedUnder).toEqual([]);
      await ending;
      expect(new Set(listedUnder)).toEqual(new Set(['agent']));
      await sweepComputers(new Date(NOW.getTime() + 60_000));
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: early.ok ? early.job.id : '' } })).toMatchObject({ status: 'running' });
    });
  });

  describe('named input sockets: a hand back stops waiting for a socket that says it is closed', () => {
    const LEASE = 2500;
    beforeEach(() => {
      Object.assign(CONTROL_TIMING, { inputLeaseMs: LEASE, openLeaseMs: LEASE });
    });
    const sockets = (botId: string) => prisma.brickInputSocket.count({ where: { botId } });
    /** The sockets whose grant is still running (a released one is cut to a short settle, and lapses a moment later) */
    const running_ = (botId: string) => prisma.brickInputSocket.count({ where: { botId, until: { gt: new Date() } } });
    async function takenOver(name = 'sara') {
      const { sara, jobId } = await running(name);
      await takeOver(sara.brickId, sara.id, NOW);
      const ticket = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      if (!ticket.ok) throw new Error('no ticket');
      return { sara, jobId, ticket: ticket.ticket };
    }

    it('Brick resumes as soon as the socket is released, not when its lease runs out, and not one moment before it is released', async () => {
      const { sara, jobId, ticket } = await takenOver();
      expect(await openScreen(ticket, NOW, 'sock-a-0')).toMatchObject({ ok: true, mode: 'input' });
      expect(await checkScreen(ticket, NOW, 'sock-a-0')).toEqual({ ok: true, mode: 'input' });
      expect(await sockets(sara.brickId)).toBe(1);
      const startedAt = Date.now();
      const back = handBack(sara.brickId, sara.id);
      await until(async () => (await readControl(sara.brickId))?.state === 'returning');
      // The gateway is told no at once, and Brick is not admitted while the socket has not said it is closed
      expect(await checkScreen(ticket, NOW, 'sock-a-0')).toEqual({ ok: false, reason: 'not_taken_over' });
      expect(await mintJobToken(jobId, 'model', NOW)).toEqual({ ok: false, reason: 'not_running' });
      expect((await settled(back, 300)).done).toBe(false);
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: 'waiting', control: 'person' });
      // The gateway proved nothing of what was typed is on its way, and says so
      const releasedAt = Date.now();
      expect(await releaseScreen(ticket, 'sock-a-0')).toEqual({ ok: true });
      expect(await back).toMatchObject({ ok: true, job: { status: 'running', control: 'brick' } });
      // Not at the same moment as the release: a settle is left for the last hop to the screen program
      expect(Date.now() - releasedAt).toBeGreaterThanOrEqual(CONTROL_TIMING.settleMs - 30);
      expect(Date.now() - startedAt).toBeLessThan(LEASE - 500);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
      expect(await running_(sara.brickId)).toBe(0);
    });

    it('a socket that never says it is closed (the bot server died) is waited out to the end of its lease, as before', async () => {
      const { sara, ticket } = await takenOver();
      await openScreen(ticket, NOW, 'sock-b-0');
      const startedAt = Date.now();
      expect(await handBack(sara.brickId, sara.id)).toMatchObject({ ok: true, job: { control: 'brick' } });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(LEASE - 80);
    });

    it('with two sockets it waits for both: one released is not enough', async () => {
      const { sara, ticket } = await takenOver();
      await openScreen(ticket, NOW, 'sock-c-0');
      await openScreen(ticket, NOW, 'sock-d-0');
      const startedAt = Date.now();
      const back = handBack(sara.brickId, sara.id);
      await until(async () => (await readControl(sara.brickId))?.state === 'returning');
      await releaseScreen(ticket, 'sock-c-0');
      expect((await settled(back, 400)).done).toBe(false);
      await releaseScreen(ticket, 'sock-d-0');
      expect(await back).toMatchObject({ ok: true });
      expect(Date.now() - startedAt).toBeLessThan(LEASE - 500);
    });

    it('an older bot server that names no socket is still waited out to its lease, and a named one releasing does not end that wait', async () => {
      const { sara, ticket } = await takenOver();
      await openScreen(ticket, NOW);
      await openScreen(ticket, NOW, 'sock-e-0');
      const startedAt = Date.now();
      const back = handBack(sara.brickId, sara.id);
      await until(async () => (await readControl(sara.brickId))?.state === 'returning');
      await releaseScreen(ticket, 'sock-e-0');
      expect(await back).toMatchObject({ ok: true });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(LEASE - 80);
    });

    it('nothing is granted once the hand back has begun, whatever the name: a late check cannot bring a released socket back', async () => {
      const { sara, ticket } = await takenOver();
      await openScreen(ticket, NOW, 'sock-f-0');
      const back = handBack(sara.brickId, sara.id);
      await until(async () => (await readControl(sara.brickId))?.state === 'returning');
      expect(await checkScreen(ticket, NOW, 'sock-f-0')).toEqual({ ok: false, reason: 'not_taken_over' });
      expect(await checkScreen(ticket, NOW, 'sock-new-0')).toEqual({ ok: false, reason: 'not_taken_over' });
      expect(await openScreen(ticket, NOW, 'sock-new-1')).toEqual({ ok: false, reason: 'not_taken_over' });
      expect(await prisma.brickInputSocket.count({ where: { botId: sara.brickId, id: { in: ['sock-new-0', 'sock-new-1'] } } })).toBe(0);
      await releaseScreen(ticket, 'sock-f-0');
      expect(await back).toMatchObject({ ok: true });
      // After it all, the released socket stays released
      expect(await checkScreen(ticket, NOW, 'sock-f-0')).toEqual({ ok: false, reason: 'not_taken_over' });
      expect(await running_(sara.brickId)).toBe(0);
    });

    it('a grant racing the hand back is either refused, or waited for: Brick is never admitted while a socket that was granted has not said it is closed or run out', async () => {
      for (let round = 0; round < 6; round++) {
        const { sara, ticket } = await takenOver(`racer${round}`);
        const begun = Date.now();
        const [granted, back] = await Promise.all([
          openScreen(ticket, NOW, `race-${round}`).then((answer) => answer.ok),
          handBack(sara.brickId, sara.id).then((answer) => ({ answer, at: Date.now() })),
        ]);
        expect(back.answer.ok).toBe(true);
        // A yes that was given is one the hand back waited for: it did not return before the lease, because nobody released the socket
        if (granted) expect(back.at - begun).toBeGreaterThanOrEqual(LEASE - 80);
      }
    }, 60_000);

    it('the same socket name on two Bricks is two sockets: both are granted, and releasing one leaves the other', async () => {
      const mine = await takenOver('twin-a');
      const other = await takenOver('twin-b');
      expect(await openScreen(mine.ticket, NOW, 'same-0')).toMatchObject({ ok: true });
      expect(await openScreen(other.ticket, NOW, 'same-0')).toMatchObject({ ok: true });
      expect(await sockets(mine.sara.brickId)).toBe(1);
      expect(await sockets(other.sara.brickId)).toBe(1);
      expect(await releaseScreen(mine.ticket, 'same-0')).toEqual({ ok: true });
      expect(await prisma.brickInputSocket.findUniqueOrThrow({ where: { botId_id: { botId: mine.sara.brickId, id: 'same-0' } } })).toMatchObject({ closedAt: expect.any(Date) });
      expect(await prisma.brickInputSocket.findUniqueOrThrow({ where: { botId_id: { botId: other.sara.brickId, id: 'same-0' } } })).toMatchObject({ closedAt: null });
    });

    it('a late check from a socket that already said it is closed does not bring its lease back', async () => {
      const { sara, ticket } = await takenOver();
      expect(await openScreen(ticket, NOW, 'late-0')).toMatchObject({ ok: true });
      expect(await releaseScreen(ticket, 'late-0')).toEqual({ ok: true });
      // A check that was already on its way arrives after the release: it is told no, and the short settle stays as it was
      expect((await checkScreen(ticket, NOW, 'late-0')).ok).toBe(false);
      expect((await openScreen(ticket, NOW, 'late-0')).ok).toBe(false);
      const row = await prisma.brickInputSocket.findUniqueOrThrow({ where: { botId_id: { botId: sara.brickId, id: 'late-0' } } });
      expect(row.until.getTime()).toBeLessThan(Date.now() + CONTROL_TIMING.settleMs + 200);
      expect(row.closedAt).not.toBeNull();
    });

    it('releasing is the owner’s own socket only: a ticket of another Brick, or a ticket that is not for input, ends nothing', async () => {
      const mine = await takenOver('mine');
      const other = await takenOver('other');
      await openScreen(mine.ticket, NOW, 'sock-g-0');
      expect(await releaseScreen(other.ticket, 'sock-g-0')).toEqual({ ok: true });
      expect(await sockets(mine.sara.brickId)).toBe(1);
      const watch = await screenTicket(mine.sara.brickId, mine.sara.id, 'watch', NOW);
      expect(await releaseScreen(watch.ok ? watch.ticket : '', 'sock-g-0')).toEqual({ ok: false });
      expect(await releaseScreen('garbage', 'sock-g-0')).toEqual({ ok: false });
      expect(await releaseScreen(mine.ticket, '')).toEqual({ ok: false });
      expect(await sockets(mine.sara.brickId)).toBe(1);
    });

    it('a watch socket takes the keyboard on the same screen: the input ticket is looked at as for an open, and must be for the same Brick and person', async () => {
      const { sara, ticket } = await takenOver();
      const watch = await screenTicket(sara.brickId, sara.id, 'watch', NOW);
      if (!watch.ok) throw new Error('no watch ticket');
      const strangerWatch = await (async () => {
        const other = await running('stranger');
        const t = await screenTicket(other.sara.brickId, other.sara.id, 'watch', NOW);
        return t.ok ? t.ticket : '';
      })();
      expect(await switchScreen(ticket, strangerWatch, 'sw-0', NOW)).toEqual({ ok: false, reason: 'invalid' });
      expect(await switchScreen(watch.ticket, watch.ticket, 'sw-0', NOW)).toEqual({ ok: false, reason: 'invalid' });
      expect(await switchScreen(ticket, ticket, 'sw-0', NOW)).toEqual({ ok: false, reason: 'invalid' });
      expect(await switchScreen(ticket, watch.ticket, '', NOW)).toEqual({ ok: false, reason: 'invalid' });
      expect(await switchScreen(ticket, watch.ticket, 'x'.repeat(65), NOW)).toEqual({ ok: false, reason: 'invalid' });
      expect(await switchScreen(ticket, watch.ticket, 'sw-0', new Date(NOW.getTime() + 120_000))).toEqual({ ok: false, reason: 'expired' });
      expect(await sockets(sara.brickId)).toBe(0);
      expect(await switchScreen(ticket, watch.ticket, 'sw-0', NOW)).toMatchObject({ ok: true, mode: 'input' });
      expect(await sockets(sara.brickId)).toBe(1);
      // Its checks go on under the input ticket and the same name, and its release ends the hand back's wait
      expect(await checkScreen(ticket, NOW, 'sw-0')).toEqual({ ok: true, mode: 'input' });
      const startedAt = Date.now();
      const back = handBack(sara.brickId, sara.id);
      await until(async () => (await readControl(sara.brickId))?.state === 'returning');
      expect(await switchScreen(ticket, watch.ticket, 'sw-1', NOW)).toEqual({ ok: false, reason: 'not_taken_over' });
      await releaseScreen(ticket, 'sw-0');
      expect(await back).toMatchObject({ ok: true });
      expect(Date.now() - startedAt).toBeLessThan(LEASE - 500);
      // The watch ticket still watches
      expect(await checkScreen(watch.ticket, NOW)).toEqual({ ok: true, mode: 'watch' });
    });

    it('a take over that begins again after a hand back is not held up by a socket of the one before that was released', async () => {
      const { sara, ticket } = await takenOver();
      await openScreen(ticket, NOW, 'again-0');
      const back = handBack(sara.brickId, sara.id);
      await until(async () => (await readControl(sara.brickId))?.state === 'returning');
      await releaseScreen(ticket, 'again-0');
      await back;
      expect(await takeOver(sara.brickId, sara.id, NOW)).toMatchObject({ ok: true, job: { control: 'person' } });
      const next = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      if (!next.ok) throw new Error('no ticket');
      expect(await openScreen(next.ticket, NOW, 'again-1')).toMatchObject({ ok: true });
      // The old ticket and the old name are dead
      expect(await openScreen(ticket, NOW, 'again-0')).toEqual({ ok: false, reason: 'not_taken_over' });
    });

    it('a name left over from an older take over (never released) is taken again by the next one, and a release with the older ticket does not touch it', async () => {
      const { sara, ticket } = await takenOver();
      await openScreen(ticket, NOW, 'left-0');
      await handBack(sara.brickId, sara.id);
      expect(await takeOver(sara.brickId, sara.id, NOW)).toMatchObject({ ok: true });
      const next = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      if (!next.ok) throw new Error('no ticket');
      expect(await openScreen(next.ticket, NOW, 'left-0')).toMatchObject({ ok: true });
      // The old ticket's release is of the old take over: the new one's grant stays
      await releaseScreen(ticket, 'left-0');
      const row = await prisma.brickInputSocket.findUniqueOrThrow({ where: { botId_id: { botId: sara.brickId, id: 'left-0' } } });
      expect(row.until.getTime()).toBeGreaterThan(Date.now() + 1000);
    });
  });

  describe('the hand back (A18)', () => {
    it('revokes the person’s input first and waits out what the gateway was granted: Brick resumes only after the input has drained', async () => {
      const { sara, jobId } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      const ticket = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      if (!ticket.ok) throw new Error('no ticket');
      // The gateway opened a socket and asked: input is good for the lease
      expect(await openScreen(ticket.ticket, NOW)).toMatchObject({ ok: true });
      expect(await checkScreen(ticket.ticket, NOW)).toEqual({ ok: true, mode: 'input' });
      const startedAt = Date.now();
      const back = handBack(sara.brickId, sara.id);
      await until(async () => (await readControl(sara.brickId))?.state === 'returning');
      // From the first moment the old ticket is dead (the gateway is told no) and Brick is still not admitted
      expect(await checkScreen(ticket.ticket, NOW)).toEqual({ ok: false, reason: 'not_taken_over' });
      expect(await mintJobToken(jobId, 'model', NOW)).toEqual({ ok: false, reason: 'not_running' });
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: 'waiting', control: 'person' });
      expect((await settled(back, 50)).done).toBe(false);
      expect(await back).toMatchObject({ ok: true, job: { status: 'running', control: 'brick' } });
      // It did not return before the granted lease ran out (the delayed check could have been the last yes)
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(CONTROL_TIMING.inputLeaseMs - 60);
      expect((await readControl(sara.brickId))?.state).toBe('agent');
    });

    it('a reconnect with an old ticket after the hand back is refused, and so is one racing the hand back: no yes is given that the hand back did not wait for', async () => {
      for (let round = 0; round < 4; round++) {
        const { sara } = await running(`racer${round}`);
        await takeOver(sara.brickId, sara.id, NOW);
        const ticket = await screenTicket(sara.brickId, sara.id, 'input', NOW);
        if (!ticket.ok) throw new Error('no ticket');
        const begun = Date.now();
        const [opened, back] = await Promise.all([openScreen(ticket.ticket, NOW).then((answer) => ({ answer, at: Date.now() })), handBack(sara.brickId, sara.id).then((answer) => ({ answer, at: Date.now() }))]);
        expect(back.answer.ok).toBe(true);
        if (opened.answer.ok) {
          // A yes that was given is one the hand back waited for
          expect(back.at - begun).toBeGreaterThanOrEqual(CONTROL_TIMING.openLeaseMs - 80);
        }
        expect(await openScreen(ticket.ticket, NOW)).toEqual({ ok: false, reason: 'not_taken_over' });
        expect(await checkScreen(ticket.ticket, NOW)).toEqual({ ok: false, reason: 'not_taken_over' });
      }
    });

    it('a hand back asked while the take over is still fencing waits for the fence, then hands back', async () => {
      const { sara } = await running();
      const release = slowFence();
      const taking = takeOver(sara.brickId, sara.id, NOW);
      await until(() => fences() === 1);
      const back = handBack(sara.brickId, sara.id);
      expect((await settled(back, 100)).done).toBe(false);
      expect(await prisma.computerJob.findFirstOrThrow({ where: { botId: sara.brickId } })).toMatchObject({ status: 'waiting', control: 'person' });
      release();
      await taking;
      expect(await back).toMatchObject({ ok: true, job: { status: 'running', control: 'brick' } });
      expect((await readControl(sara.brickId))?.state).toBe('agent');
    });

    it('two hand backs at the same moment are one, and a second one later is the same', async () => {
      const { sara } = await running();
      await takeOver(sara.brickId, sara.id, NOW);
      const [a, b] = await Promise.all([handBack(sara.brickId, sara.id), handBack(sara.brickId, sara.id)]);
      expect(a).toMatchObject({ ok: true, job: { status: 'running' } });
      expect(b).toMatchObject({ ok: true, job: { status: 'running' } });
      expect(await handBack(sara.brickId, sara.id)).toMatchObject({ ok: true, job: { status: 'running' } });
      expect((await prisma.computerJob.findFirstOrThrow({ where: { botId: sara.brickId } })).controlGeneration).toBe(2);
    });

    it('stale credentials are refused at every stage: a key from before the take over, a screen ticket from an earlier take over, a ticket after the hand back', async () => {
      const { sara, jobId } = await running();
      const key = (await mintJobToken(jobId, 'model', NOW)) as { token: string };
      await takeOver(sara.brickId, sara.id, NOW);
      expect((await verifyJobToken(key.token, 'model', NOW)).ok).toBe(false);
      const first = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      if (!first.ok) throw new Error('no ticket');
      await handBack(sara.brickId, sara.id);
      expect((await verifyJobToken(key.token, 'model', NOW)).ok).toBe(false);
      expect(await checkScreen(first.ticket, NOW)).toEqual({ ok: false, reason: 'not_taken_over' });
      await takeOver(sara.brickId, sara.id, NOW);
      // The same job taken over again is a new take over: the old ticket stays dead, and a new one works
      expect(await checkScreen(first.ticket, NOW)).toEqual({ ok: false, reason: 'not_taken_over' });
      const second = await screenTicket(sara.brickId, sara.id, 'input', NOW);
      expect(second.ok).toBe(true);
      expect(await checkScreen(second.ok ? second.ticket : '', NOW)).toEqual({ ok: true, mode: 'input' });
    });

    it('while control changes hands and after, the person’s input and Brick are never both authorized', async () => {
      const { sara, jobId } = await running();
      let stop = false;
      const violations: string[] = [];
      const watcher = (async () => {
        while (!stop) {
          // One read of the state and the lease: input granted to a person while Brick is admitted is the thing that must never be seen
          const rows = await prisma.$queryRaw<Array<{ control_state: string; granted: boolean }>>`SELECT control_state, (human_input_until IS NOT NULL AND human_input_until > now()) AS granted FROM brick_computers WHERE bot_id = ${sara.brickId}`;
          const row = rows[0];
          if (row && row.control_state === 'agent' && row.granted) violations.push('agent admitted while input still granted');
          await pause(2);
        }
      })();
      for (let round = 0; round < 3; round++) {
        await takeOver(sara.brickId, sara.id, NOW);
        const ticket = await screenTicket(sara.brickId, sara.id, 'input', NOW);
        if (ticket.ok) {
          await openScreen(ticket.ticket, NOW);
          await checkScreen(ticket.ticket, NOW);
        }
        await handBack(sara.brickId, sara.id);
        expect((await mintJobToken(jobId, 'model', NOW)).ok).toBe(true);
      }
      stop = true;
      await watcher;
      expect(violations).toEqual([]);
    });
  });
});
