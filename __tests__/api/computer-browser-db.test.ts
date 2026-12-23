/**
 * "Open browser": the owner uses their Brick's browser themselves, against a real database with the PRETEND provider. It is counted as computer time, is theirs from the
 * start (no runner is offered it), new jobs wait, and it closes when they hand back, lose its screen, or leave it idle past the Limits value. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database (see computer-db.test.ts).
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { prisma } from '@/lib/db';
import { seedGiveBackLimits, clearGiveBackLimits } from '../helpers/give-back-limits';
import { memoryStore } from '../helpers/archive-store';
import { setArchiveStoreForTests } from '@/lib/computer-archives';
import { createBrick } from '@/lib/brick-create';
import { saveServerLimits } from '@/lib/bot-limits';
import { saveMeterSettings } from '@/lib/meter';
import { CONTROL_TIMING } from '@/lib/computer-control';
import { checkScreen, openScreen, screenTicket } from '@/lib/computer-screen';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { cancelJob, pauseJob } from '@/lib/computer-job-controls';
import { jobsNow } from '@/lib/computer-jobs-now';
import { browserPage, claimJob, computerView, forgetSignIns, giveComputer, handBack, openBrowser, recoverControl, runnableJobs, startJob, stopJobFor, sweepBrowserSessions, sweepComputers } from '@/lib/computer';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date();
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const people: string[] = [];
let made = 0;
let provider: FakeComputerProvider;
/** What the pretend browser says it holds, and what the sign-in commands were asked to do. */
let cookies = 0;
let asked: string[] = [];
let loadFails = false;
let keepFails = false;
/** Run as a command reaches the machine, before it is answered: a test holds one back, or changes something under it. */
let during: (command: string) => Promise<void> = async () => undefined;
let pageUrl = 'https://museum.example/tickets?ref=private';
const env = process.env.COMPUTER_PROVIDER;

async function person(name: string): Promise<{ id: string; brickId: string }> {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  await giveComputer(brick.id, user.id);
  return { id: user.id, brickId: brick.id };
}

const setUp = (over: Record<string, number | null> = {}) =>
  saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10, ...over }, 'admin');

const wipe = async () => {
  await prisma.computerStartMark.deleteMany({});
  await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
  await prisma.meterEvent.deleteMany({});
  await prisma.meterReservation.deleteMany({});
  await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits'] } } });
};

const jobsOf = (brickId: string) => prisma.computerJob.findMany({ where: { botId: brickId }, orderBy: { createdAt: 'asc' } });
const signIns = () => [...asked];
const computerOf = (brickId: string) => prisma.brickComputer.findUniqueOrThrow({ where: { botId: brickId } });

async function until(done: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 400; tries++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Did not happen in time');
}
/** A hand back is answered once the ending is written: this waits for what follows it. */
const settled = (brickId: string) => until(async () => (await prisma.computerJob.count({ where: { botId: brickId, status: { in: ['done', 'stopped', 'failed'] }, endClosedAt: null } })) === 0);
const timeOf = async (jobId: string) => prisma.meterEvent.findUnique({ where: { eventId: `computer:${jobId}:time` } });

run('“Open browser”, in a real database', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    process.env.BOT_SERVICE_TOKEN ||= 'a-test-service-token';
    Object.assign(CONTROL_TIMING, { openLeaseMs: 60, inputLeaseMs: 60, pollMs: 10, joinMs: 4000 });
  });
  beforeEach(async () => {
    await wipe();
    await seedGiveBackLimits();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    cookies = 0;
    asked = [];
    loadFails = false;
    keepFails = false;
    during = async () => undefined;
    provider = new FakeComputerProvider();
    const machine = provider.execAnswer;
    provider.execAnswer = async (command: string) => {
      const action = /^ACTION="(keep|load|drop|forget)"$/m.exec(command)?.[1];
      await during(command);
      if (action && command.includes('owner-signins')) {
        asked.push(action);
        if ((action === 'load' && loadFails) || (action === 'keep' && keepFails)) return { exitCode: 1, stdout: '' };
        return { stdout: `signins=1 cookies=${cookies}\n` };
      }
      if (command.includes('/json/list')) return { stdout: JSON.stringify([{ type: 'page', url: pageUrl }]) };
      // Everything else (the take-over fence among them) as the pretend machine always answers
      return machine(command);
    };
    setComputerProviderForTests(provider);
    setArchiveStoreForTests(memoryStore().store);
    await setUp();
  });
  afterAll(async () => {
    await wipe();
    await clearGiveBackLimits();
    setArchiveStoreForTests(null);
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('wakes the computer and is the owner’s at once: their screen takes input, and no runner is offered it or can claim it', async () => {
    const sara = await person('sara');
    const before = await computerView(sara.brickId, sara.id, NOW);
    expect(before?.browser).toEqual({ idleMinutes: 0, size: { cpu: 2, memoryGb: 4, diskGb: 4 } });
    const opened = await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    expect(opened.ok && opened.job).toMatchObject({ kind: 'browser', status: 'waiting', control: 'person', title: 'Browser' });
    const view = await computerView(sara.brickId, sara.id, NOW);
    expect(view).toMatchObject({ machine: 'working', job: { kind: 'browser', screenHeldByPerson: true } });
    const ticket = await screenTicket(sara.brickId, sara.id, 'input');
    expect(ticket.ok && ticket.mode).toBe('input');
    expect((await runnableJobs()).filter((job) => job.botId === sara.brickId)).toEqual([]);
    const [job] = await jobsOf(sara.brickId);
    expect(await claimJob(job.id, { run: 'r', seen: job.ownerEpoch })).toEqual({ ok: false, reason: 'not_running' });
    // It is no job of Brick's: not listed to it, never paused or cancelled as one
    expect((await jobsNow(sara.brickId, sara.id, NOW)).live).toEqual([]);
    expect(await pauseJob(sara.brickId, sara.id, job.id, NOW)).toEqual({ ok: false, reason: 'not_found' });
    expect(await cancelJob(sara.brickId, sara.id, job.id, NOW)).toEqual({ ok: false, reason: 'not_found' });
    // Asked again it is the same session, and it is only theirs
    const again = await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    expect(again.ok && again.job.id).toBe(job.id);
    expect(await jobsOf(sara.brickId)).toHaveLength(1);
    const omar = await person('omar');
    expect(await openBrowser(sara.brickId, omar.id, 'Browser', NOW)).toEqual({ ok: false, reason: 'not_found' });
    expect(await browserPage(sara.brickId, omar.id)).toBe('not_found');
  });

  it('says only the site the open page is on, and nothing once it is handed back', async () => {
    const sara = await person('sara');
    expect(await browserPage(sara.brickId, sara.id)).toBeNull();
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    expect(await browserPage(sara.brickId, sara.id)).toEqual({ host: 'museum.example', secure: true });
    pageUrl = 'chrome://newtab/';
    expect(await browserPage(sara.brickId, sara.id)).toBeNull();
    pageUrl = 'https://museum.example/tickets?ref=private';
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect(await browserPage(sara.brickId, sara.id)).toBeNull();
  });

  it('counts as computer time, new jobs wait, and handing back closes it (nothing is told, nothing is left to resume)', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', new Date(Date.now() - 5 * 60_000));
    const next = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect(next.ok && next.job).toMatchObject({ status: 'queued', queuedFor: 'turn' });
    const back = await handBack(sara.brickId, sara.id);
    expect(back.ok && back.job).toMatchObject({ kind: 'browser', status: 'stopped', endedBy: 'person' });
    await settled(sara.brickId);
    await until(async () => (await jobsOf(sara.brickId))[1].status === 'running');
    const [browser, visa] = await jobsOf(sara.brickId);
    expect(browser.secondsRun).toBeGreaterThanOrEqual(299);
    expect(browser.endToldAt).not.toBeNull();
    expect(await prisma.meterEvent.findUnique({ where: { eventId: `computer:${browser.id}:time` } })).toMatchObject({ personId: sara.id, kind: 'computer_time' });
    expect((await computerView(sara.brickId, sara.id))?.notice).toBeNull();
    expect(visa.status).toBe('running');
  });

  it('Stop closes it too', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await stopJobFor(sara.brickId, sara.id);
    expect((await jobsOf(sara.brickId))[0]).toMatchObject({ status: 'stopped', endedBy: 'person' });
    expect((await computerView(sara.brickId, sara.id))?.machine).toBe('resting');
  });

  it('does not open over a working job, or without room in the person’s month, and leaves nothing behind', async () => {
    const sara = await person('sara');
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect(await openBrowser(sara.brickId, sara.id, 'Browser')).toEqual({ ok: false, reason: 'busy' });
    expect(await jobsOf(sara.brickId)).toHaveLength(1);
    const omar = await person('omar');
    await setUp({ memberAllowanceMicros: 1 });
    expect(await openBrowser(omar.brickId, omar.id, 'Browser')).toEqual({ ok: false, reason: 'allowance' });
    expect(await jobsOf(omar.brickId)).toEqual([]);
  });

  it('closes when its screen is gone, without saying Brick took anything back', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    const gone = CONTROL_TIMING.screenGoneMs;
    Object.assign(CONTROL_TIMING, { screenGoneMs: 20 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      await recoverControl(new Date());
    } finally {
      Object.assign(CONTROL_TIMING, { screenGoneMs: gone });
    }
    const [job] = await jobsOf(sara.brickId);
    expect(job).toMatchObject({ status: 'stopped', endedBy: 'person' });
    expect(await prisma.computerJobTelling.count({ where: { jobId: job.id } })).toBe(0);
    expect((await prisma.brickComputer.findUnique({ where: { botId: sara.brickId } }))?.controlState).toBe('agent');
  });

  it('is left open by default however long it sits, and is closed when idle once a super admin sets the minutes; typing keeps it open', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    expect(await sweepBrowserSessions(minutes(600))).toBe(0);
    await saveServerLimits({ bricks: { browserIdleMinutes: 15 } }, 'admin');
    expect((await computerView(sara.brickId, sara.id))?.browser?.idleMinutes).toBe(15);
    expect(await sweepBrowserSessions(minutes(10))).toBe(0);
    // The bot server says they typed at +12: the 15 minutes start again
    const ticket = await screenTicket(sara.brickId, sara.id, 'input');
    if (!ticket.ok) throw new Error('no ticket');
    expect((await openScreen(ticket.ticket)).ok).toBe(true);
    await checkScreen(ticket.ticket, minutes(12), undefined, false);
    expect(await checkScreen(ticket.ticket, minutes(12), undefined, true)).toEqual({ ok: true, mode: 'input' });
    expect((await jobsOf(sara.brickId))[0].browserUsedAt).toEqual(minutes(12));
    expect(await sweepBrowserSessions(minutes(20))).toBe(0);
    expect(await sweepBrowserSessions(minutes(28))).toBe(1);
    expect((await jobsOf(sara.brickId))[0]).toMatchObject({ status: 'stopped', endedBy: 'person' });
  });

  it('closes one nobody holds (its opening died), and removes one that never started', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await prisma.computerJob.updateMany({ where: { botId: sara.brickId }, data: { status: 'running', control: 'brick' } });
    expect(await sweepBrowserSessions(minutes(1))).toBe(0);
    await sweepComputers(minutes(3));
    expect((await jobsOf(sara.brickId))[0].status).toBe('stopped');
    const omar = await person('omar');
    await prisma.computerJob.create({ data: { botId: omar.brickId, personId: omar.id, title: 'Browser', route: 'browser' } });
    await sweepBrowserSessions(minutes(10));
    expect(await jobsOf(omar.brickId)).toEqual([]);
  });

  it('keeps the sign-ins of the owner’s own session and puts them back for their later jobs, and only then', async () => {
    const sara = await person('sara');
    // Nothing kept yet: neither a job nor the first session asks the machine for any
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    expect(signIns()).toEqual([]);
    cookies = 3;
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect(signIns()).toEqual(['keep']);
    expect((await prisma.brickComputer.findUnique({ where: { botId: sara.brickId } }))?.signInsKeptFor).toBe(sara.id);
    asked = [];
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect(signIns()).toEqual(['load']);
    // A job of Brick's never changes what is kept
    await stopJobFor(sara.brickId, sara.id);
    expect(signIns()).toEqual(['load']);
    // Signed out of everything in a later session: nothing is kept any more
    asked = [];
    cookies = 0;
    await openBrowser(sara.brickId, sara.id, 'Browser');
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect(signIns()).toEqual(['load', 'keep']);
    expect((await prisma.brickComputer.findUnique({ where: { botId: sara.brickId } }))?.signInsKeptFor).toBeNull();
  });

  it('does not hand over a browser whose kept sign-ins could not be put back, and keeps them as they were', async () => {
    const sara = await person('sara');
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { signInsKeptFor: sara.id } });
    loadFails = true;
    expect(await openBrowser(sara.brickId, sara.id, 'Browser', NOW)).toEqual({ ok: false, reason: 'failed' });
    expect(signIns()).toEqual(['load']);
    expect((await prisma.brickComputer.findUnique({ where: { botId: sara.brickId } }))?.signInsKeptFor).toBe(sara.id);
  });

  /** A Brick whose owner signed in with the browser and handed back: three cookies are kept. */
  async function signedIn(name: string) {
    const one = await person(name);
    await openBrowser(one.brickId, one.id, 'Browser', NOW);
    cookies = 3;
    await handBack(one.brickId, one.id);
    await settled(one.brickId);
    expect((await computerOf(one.brickId)).signInsKeptFor).toBe(one.id);
    asked = [];
    return one;
  }

  it('books no time for an opening that fails before the screen is handed over', async () => {
    const sara = await person('sara');
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { signInsKeptFor: sara.id } });
    loadFails = true;
    let id = '';
    during = async (command) => {
      if (command.includes('owner-signins')) id = (await jobsOf(sara.brickId))[0].id;
    };
    expect(await openBrowser(sara.brickId, sara.id, 'Browser', new Date(Date.now() - 5 * 60_000))).toEqual({ ok: false, reason: 'failed' });
    expect((await jobsOf(sara.brickId))[0]).toMatchObject({ id, status: 'stopped', secondsRun: 0 });
    expect(await timeOf(id)).toBeNull();
    expect(await prisma.meterReservation.count({ where: { personId: sara.id, state: { not: 'released' }, reservationKey: { contains: id } } })).toBe(0);
    expect((await computerView(sara.brickId, sara.id))?.month?.leftFraction).toBe(1);
    // Nor when the sweep writes what is missing from the books
    await sweepComputers(minutes(60));
    expect(await timeOf(id)).toBeNull();
  });

  it('books no time for an opening the sweep or a Stop ends before the hand-over', async () => {
    for (const how of ['sweep', 'stop']) {
      const sara = await person(how);
      await openBrowser(sara.brickId, sara.id, 'Browser', new Date(Date.now() - 5 * 60_000));
      // As an opening that died half way left it: claimed and awake, the screen never theirs
      await prisma.computerJob.updateMany({ where: { botId: sara.brickId }, data: { status: 'running', control: 'brick', browserUsedAt: null } });
      if (how === 'sweep') expect(await sweepBrowserSessions(minutes(3))).toBe(1);
      else await stopJobFor(sara.brickId, sara.id);
      const [job] = await jobsOf(sara.brickId);
      expect(job).toMatchObject({ status: 'stopped', secondsRun: 0 });
      expect(await timeOf(job.id)).toBeNull();
    }
  });

  it('starts the time when the screen is handed over, not while it is being made ready', async () => {
    const sara = await person('sara');
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { signInsKeptFor: sara.id } });
    during = async (command) => {
      if (command.includes('owner-signins')) await new Promise((resolve) => setTimeout(resolve, 700));
    };
    const at = new Date();
    await openBrowser(sara.brickId, sara.id, 'Browser', at);
    const [job] = await jobsOf(sara.brickId);
    expect(job.secondsRun).toBe(0);
    expect(job.stretchStarted!.getTime() - at.getTime()).toBeGreaterThanOrEqual(700);
    expect(job.stretchStarted).toEqual(job.browserUsedAt);
  });

  it('is not closed by the sweep while its computer is changing hands', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await prisma.computerJob.updateMany({ where: { botId: sara.brickId }, data: { status: 'running', control: 'brick', browserUsedAt: null } });
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'fencing', controlLeaseUntil: new Date(Date.now() + 60_000) } });
    expect(await sweepBrowserSessions(minutes(3))).toBe(0);
    // Its leader is gone and nothing finished it: closed
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlLeaseUntil: new Date(Date.now() - 1000) } });
    expect(await sweepBrowserSessions(minutes(3))).toBe(1);
  });

  it('answers a hand back once the ending is written, before the files, the clean-up and the rest', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    during = async (command) => {
      if (command === 'universe-clean') await held;
    };
    const back = await handBack(sara.brickId, sara.id);
    expect(back.ok && back.job.status).toBe('stopped');
    expect((await jobsOf(sara.brickId))[0].endClosedAt).toBeNull();
    release();
    await settled(sara.brickId);
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting');
  });

  it('puts kept sign-ins in only when no other job is on the machine', async () => {
    const sara = await signedIn('sara');
    const one = await startJob({ botId: sara.brickId, personId: sara.id, title: 'look one', writes: false });
    expect(one.ok && one.job.status).toBe('running');
    expect(signIns()).toEqual(['load']);
    const two = await startJob({ botId: sara.brickId, personId: sara.id, title: 'look two', writes: false });
    expect(two.ok && two.job.status).toBe('running');
    expect(signIns()).toEqual(['load']);
  });

  it('forgets the sign-ins when the owner says so: the machine deletes them and no job gets them again', async () => {
    const sara = await signedIn('sara');
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'look', writes: false });
    expect((await computerView(sara.brickId, sara.id))?.signInsKept).toBe(true);
    const omar = await person('omar');
    expect(await forgetSignIns(sara.brickId, omar.id)).toBeNull();
    asked = [];
    const view = await forgetSignIns(sara.brickId, sara.id);
    expect(view?.signInsKept).toBeUndefined();
    expect(signIns()).toEqual(['forget']);
    expect(await computerOf(sara.brickId)).toMatchObject({ signInsKeptFor: null, signInsDeleteDue: null });
    await stopJobFor(sara.brickId, sara.id);
    asked = [];
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect(signIns()).toEqual([]);
  });

  it('wakes a resting computer to delete them, and rests it again', async () => {
    const sara = await signedIn('sara');
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting');
    await forgetSignIns(sara.brickId, sara.id);
    await until(async () => (await computerOf(sara.brickId)).signInsDeleteDue === null);
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting');
    expect(signIns()).toEqual(['forget']);
  });

  it('deletes what a computer could not be reached for before anything runs on it, and leaves a turned-off one stopped', async () => {
    const sara = await signedIn('sara');
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting');
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { machine: 'broken' } });
    await forgetSignIns(sara.brickId, sara.id);
    expect(await computerOf(sara.brickId)).toMatchObject({ signInsKeptFor: null, signInsDeleteDue: 'all' });
    expect(signIns()).toEqual([]);
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { machine: 'resting' } });
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect(signIns()).toEqual(['forget']);
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBeNull();
  });

  it('throws away the older copy when a save does not reach the machine, or is refused by it', async () => {
    for (const how of ['refused', 'asleep']) {
      const sara = await signedIn(how);
      await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
      asked = [];
      if (how === 'refused') keepFails = true;
      else await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { machine: 'resting' } });
      await handBack(sara.brickId, sara.id);
      await settled(sara.brickId);
      expect((await computerOf(sara.brickId)).signInsKeptFor).toBeNull();
      if (how === 'refused') expect(signIns()).toEqual(['keep', 'drop']);
      else {
        // Deleted as the computer next comes up
        await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { machine: 'resting' } });
        await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
        expect(signIns()).toEqual(['drop']);
      }
      expect((await computerOf(sara.brickId)).signInsDeleteDue).toBeNull();
      keepFails = false;
    }
  });

  it('does not keep sign-ins that were forgotten while they were being saved', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    cookies = 3;
    during = async (command) => {
      if (!/^ACTION="keep"$/m.test(command)) return;
      during = async () => undefined;
      await forgetSignIns(sara.brickId, sara.id);
    };
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect(await computerOf(sara.brickId)).toMatchObject({ signInsKeptFor: null, signInsDeleteDue: null });
    expect(signIns()).toEqual(['forget', 'keep', 'drop']);
  });
});
