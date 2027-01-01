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
import { loadOwnerSignIns } from '@/lib/computer-owner-signins';
import { endPhonePage } from '@/lib/computer-phone';
import { underLookLock } from '@/lib/computer-look-lock';

jest.mock('@/lib/computer-look-lock', () => {
  const actual = jest.requireActual('@/lib/computer-look-lock');
  return { ...actual, underLookLock: jest.fn(actual.underLookLock) };
});
import { checkScreen, openScreen, screenTicket } from '@/lib/computer-screen';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { cancelJob, pauseJob, resumeJob } from '@/lib/computer-job-controls';
import { machineDoesSignIns } from '../helpers/working-signins';
import { jobsNow } from '@/lib/computer-jobs-now';
import { browserPage, claimJob, computerTimeInBooks, computerView, forgetSignIns, giveComputer, handBack, hidePhonePage, openBrowser, recoverControl, runnableJobs, showPhonePage, startJob, stopJobFor, sweepBrowserSessions, sweepComputers, takeOver } from '@/lib/computer';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date();
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const people: string[] = [];
let made = 0;
let provider: FakeComputerProvider;
/** What the pretend browser says it holds, and what the sign-in commands were asked to do. */
let cookies = 0;
let replayed = false;
let asked: string[] = [];
let loadFails = false;
let keepFails = false;
let deleteFails = false;
let phoneFails = false;
/** Who had the computer's keyboard each time a phone page was switched off. */
let phoneOffUnder: string[] = [];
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

async function until(done: () => Promise<boolean>, looks = 400): Promise<void> {
  for (let tries = 0; tries < looks; tries++) {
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
    jest.mocked(underLookLock).mockReset().mockImplementation(jest.requireActual('@/lib/computer-look-lock').underLookLock);
    await wipe();
    await seedGiveBackLimits();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    cookies = 0;
    replayed = false;
    asked = [];
    loadFails = false;
    keepFails = false;
    deleteFails = false;
    phoneFails = false;
    phoneOffUnder = [];
    during = async () => undefined;
    provider = new FakeComputerProvider();
    const machine = provider.execAnswer;
    provider.execAnswer = async (command: string) => {
      const action = /^ACTION="(keep|load|drop|forget)"$/m.exec(command)?.[1];
      await during(command);
      if (action && command.includes('owner-signins')) {
        asked.push(action);
        if ((action === 'load' && loadFails) || (action === 'keep' && keepFails) || ((action === 'forget' || action === 'drop') && deleteFails)) return { exitCode: 1, stdout: '' };
        return { stdout: `signins=1 cookies=${cookies}${action === 'load' && replayed ? ' replayed=1' : ''}\n` };
      }
      const phone = command.includes('phone-layout.py') ? /^ACTION="(on|off)"$/m.exec(command)?.[1] : undefined;
      if (phone) {
        asked.push(`phone-${phone}`);
        if (phoneFails) return { exitCode: 1, stdout: 'phone=0 reason=browser\n' };
        if (phone === 'off') return { stdout: 'phone=0 off=1\n' };
        return { stdout: `phone=1 w=${/^WIDE="([0-9]+)"$/m.exec(command)?.[1]} h=${/^HIGH="([0-9]+)"$/m.exec(command)?.[1]} y=0\n` };
      }
      if (/^ACTION="where"$/m.test(command)) return /^https?:/.test(pageUrl) ? { stdout: `phone=2 secure=1 at=https://${new URL(pageUrl).host}\n` } : { exitCode: 1, stdout: 'phone=0 reason=browser\n' };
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

  it('keeps input closed until the browser is initialized, including on a previously interrupted opening', async () => {
    const sara = await person('sara');
    const botId = sara.brickId;
    await prisma.brickComputer.update({ where: { botId }, data: { signInsKeptFor: sara.id } });
    cookies = 1;
    const seen: unknown[] = [];
    during = async (command) => {
      if (/^ACTION="load"$/m.test(command)) seen.push([(await computerOf(botId)).controlState, (await screenTicket(botId, sara.id, 'input')).ok]);
    };
    expect((await openBrowser(botId, sara.id, 'Browser')).ok).toBe(true);
    const ticket = await screenTicket(botId, sara.id, 'input');
    expect(ticket.ok).toBe(true);
    await prisma.computerJob.updateMany({ where: { botId }, data: { browserUsedAt: null, createdAt: minutes(-5) } });
    expect(await screenTicket(botId, sara.id, 'input')).toMatchObject({ ok: false, reason: 'not_taken_over' });
    if (ticket.ok) expect(await checkScreen(ticket.ticket)).toMatchObject({ ok: false, reason: 'not_taken_over' });
    expect((await openBrowser(botId, sara.id, 'Browser')).ok).toBe(true);
    // A take-over that finds an unfinished browser cannot grant input either. The next explicit opening resumes its fence, once.
    await prisma.computerJob.updateMany({ where: { botId }, data: { browserUsedAt: null, createdAt: minutes(-5) } });
    await prisma.brickComputer.update({ where: { botId }, data: { controlState: 'fencing', controlLeaseUntil: null } });
    expect((await takeOver(botId, sara.id)).ok).toBe(false);
    expect((await screenTicket(botId, sara.id, 'input')).ok).toBe(false);
    expect((await openBrowser(botId, sara.id, 'Browser')).ok).toBe(true);
    expect(seen).toEqual([['fencing', false], ['fencing', false], ['fencing', false]]);
    expect((await screenTicket(botId, sara.id, 'input')).ok).toBe(true);
  });

  it('drains input before saving a browser and holds the job until the save finishes', async () => {
    const sara = await person('sara');
    const botId = sara.brickId;
    await openBrowser(botId, sara.id, 'Browser');
    const until = new Date(Date.now() + 500);
    await prisma.brickComputer.update({ where: { botId }, data: { humanInputUntil: until } });
    const seen: unknown[] = [];
    during = async (command) => {
      if (/^ACTION="keep"$/m.test(command)) {
        seen.push([Date.now() >= until.getTime(), (await computerOf(botId)).controlState, (await jobsOf(botId))[0].status, (await screenTicket(botId, sara.id, 'input')).ok]);
      }
    };
    expect((await handBack(botId, sara.id)).ok).toBe(true);
    await settled(botId);
    expect(seen).toEqual([[true, 'returning', 'waiting', false]]);
  });

  it('rechecks the control epoch before asking where the browser is', async () => {
    const sara = await person('sara');
    const botId = sara.brickId;
    await openBrowser(botId, sara.id, 'Browser');
    let sent = false;
    during = async (command) => { if (/^ACTION="where"$/m.test(command)) sent = true; };
    jest.mocked(underLookLock).mockImplementationOnce(async (id, run) => {
      await prisma.brickComputer.update({ where: { botId }, data: { controlEpoch: { increment: 1 } } });
      return jest.requireActual('@/lib/computer-look-lock').underLookLock(id, run);
    });
    expect(await browserPage(botId, sara.id)).toBeNull();
    expect(sent).toBe(false);
  });

  it('does not wake a machine that rested before phone cleanup, and retries during return', async () => {
    const sara = await person('sara');
    const botId = sara.brickId;
    await openBrowser(botId, sara.id, 'Browser');
    await prisma.brickComputer.update({ where: { botId }, data: { phonePageOn: true, controlState: 'returning' } });
    jest.mocked(underLookLock).mockImplementationOnce(async (id, run) => {
      await prisma.brickComputer.update({ where: { botId }, data: { machine: 'resting' } });
      return jest.requireActual('@/lib/computer-look-lock').underLookLock(id, run);
    });
    expect(await endPhonePage(botId)).toBe(false);
    expect(asked).not.toContain('phone-off');
    await prisma.brickComputer.update({ where: { botId }, data: { machine: 'working' } });
    expect(await endPhonePage(botId)).toBe(true);
    expect(asked).toContain('phone-off');
  });

  it('checks pending deletion even when no retained owner is marked', async () => {
    const sara = await person('sara');
    const botId = sara.brickId;
    await openBrowser(botId, sara.id, 'Browser');
    await prisma.brickComputer.update({ where: { botId }, data: { signInsKeptFor: null, signInsDeleteDue: 'all' } });
    expect(await loadOwnerSignIns(botId, sara.id)).toBe(false);
    expect(signIns()).toEqual([]);
  });

  it('retires a missing copy without clearing a newer save for the same owner', async () => {
    const sara = await person('sara');
    const botId = sara.brickId;
    await openBrowser(botId, sara.id, 'Browser');
    await prisma.brickComputer.update({ where: { botId }, data: { signInsKeptFor: sara.id } });
    // A replay that accepted nothing still had a saved copy.
    replayed = true;
    expect(await loadOwnerSignIns(botId, sara.id)).toBe(true);
    expect((await computerOf(botId)).signInsKeptFor).toBe(sara.id);
    replayed = false;
    expect(await loadOwnerSignIns(botId, sara.id)).toBe(true);
    expect((await computerOf(botId)).signInsKeptFor).toBeNull();
    expect((await computerView(botId, sara.id))?.signInsKept).toBeUndefined();
    await prisma.brickComputer.update({ where: { botId }, data: { signInsKeptFor: sara.id, updatedAt: minutes(-5) } });
    during = async (command) => {
      if (/^ACTION="load"$/m.test(command)) await prisma.brickComputer.update({ where: { botId }, data: { signInsKeptFor: sara.id } });
    };
    expect(await loadOwnerSignIns(botId, sara.id)).toBe(true);
    expect((await computerOf(botId)).signInsKeptFor).toBe(sara.id);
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

  it('shows a phone page only while the computer is in their hands, and switches it off before Brick has it back', async () => {
    const sara = await person('sara');
    const omar = await person('omar');
    const size = { width: 390, height: 760 };
    const flag = async () => (await computerOf(sara.brickId)).phonePageOn;
    expect(await showPhonePage(sara.brickId, omar.id, size)).toBe('not_found');
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    // Brick is at work: the page it sees is never changed under it
    expect(await showPhonePage(sara.brickId, sara.id, size)).toBe('not_yours');
    expect(asked.filter((one) => one.startsWith('phone'))).toEqual([]);

    expect((await takeOver(sara.brickId, sara.id)).ok).toBe(true);
    // The address is read for a job they took over too, not only for their own browser
    expect(await browserPage(sara.brickId, sara.id)).toEqual({ host: 'museum.example', secure: true });
    expect(await showPhonePage(sara.brickId, sara.id, size)).toEqual({ width: 390, height: 760, top: 0 });
    expect(await flag()).toBe(true);

    during = async (command) => {
      if (/^ACTION="off"$/m.test(command) && command.includes('phone-layout.py')) phoneOffUnder.push((await computerOf(sara.brickId)).controlState);
    };
    expect((await handBack(sara.brickId, sara.id)).ok).toBe(true);
    // Switched off while the computer was still on its way back, not after Brick had it
    expect(phoneOffUnder).toEqual(['returning']);
    expect(await flag()).toBe(false);
    expect(await showPhonePage(sara.brickId, sara.id, size)).toBe('not_yours');

    // A hand back with no phone page asked for runs no command for one
    await takeOver(sara.brickId, sara.id);
    asked = [];
    await handBack(sara.brickId, sara.id);
    expect(asked.filter((one) => one.startsWith('phone'))).toEqual([]);
  });

  it('their own browser: a phone page, Whole screen, and off again at hand back; a command that fails is asked again', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    phoneFails = true;
    expect(await showPhonePage(sara.brickId, sara.id, { width: 390, height: 760 })).toBe('failed');
    phoneFails = false;
    expect(await showPhonePage(sara.brickId, sara.id, { width: 390, height: 760 })).toMatchObject({ width: 390 });
    expect(await hidePhonePage(sara.brickId, sara.id)).toBe('off');
    expect((await computerOf(sara.brickId)).phonePageOn).toBe(false);

    await showPhonePage(sara.brickId, sara.id, { width: 390, height: 760 });
    phoneFails = true;
    expect(await hidePhonePage(sara.brickId, sara.id)).toBe('failed');
    // Not reached: the mark stays, and the hand back asks again
    expect((await computerOf(sara.brickId)).phonePageOn).toBe(true);
    phoneFails = false;
    asked = [];
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect(asked).toContain('phone-off');
    expect((await computerOf(sara.brickId)).phonePageOn).toBe(false);
  });

  it('keeps the mark of a phone page asked for while an earlier switch-off was on its way', async () => {
    const sara = await person('sara');
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect((await takeOver(sara.brickId, sara.id)).ok).toBe(true);
    await showPhonePage(sara.brickId, sara.id, { width: 390, height: 760 });
    const before = during;
    during = async (command) => {
      if (!/^ACTION="off"$/m.test(command) || !command.includes('phone-layout.py')) return;
      during = before;
      expect(await showPhonePage(sara.brickId, sara.id, { width: 390, height: 760 })).toMatchObject({ width: 390 });
    };
    expect(await hidePhonePage(sara.brickId, sara.id)).toBe('failed');
    expect((await computerOf(sara.brickId)).phonePageOn).toBe(true);
    expect(await hidePhonePage(sara.brickId, sara.id)).toBe('off');
    expect((await computerOf(sara.brickId)).phonePageOn).toBe(false);
  });

  it('switches the phone page off when a held job is stopped, and sends nothing when only the books are closed', async () => {
    const sara = await person('sara');
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect((await takeOver(sara.brickId, sara.id)).ok).toBe(true);
    await showPhonePage(sara.brickId, sara.id, { width: 390, height: 760 });
    asked = [];
    await stopJobFor(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect(asked).toContain('phone-off');
    expect((await computerOf(sara.brickId)).phonePageOn).toBe(false);

    const omar = await person('omar');
    await startJob({ botId: omar.brickId, personId: omar.id, title: 'Visa form' });
    expect((await takeOver(omar.brickId, omar.id)).ok).toBe(true);
    await showPhonePage(omar.brickId, omar.id, { width: 390, height: 760 });
    asked = [];
    await computerTimeInBooks(omar.brickId);
    expect(asked.filter((one) => one.startsWith('phone'))).toEqual([]);
  });

  it('keeps a hand back pending while the computer layout cannot be put back, and finishes it once it can', async () => {
    const sara = await person('sara');
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect((await takeOver(sara.brickId, sara.id)).ok).toBe(true);
    await showPhonePage(sara.brickId, sara.id, { width: 390, height: 760 });
    phoneFails = true;
    expect(await handBack(sara.brickId, sara.id)).toEqual({ ok: false, reason: 'in_progress' });
    expect((await computerOf(sara.brickId)).controlState).toBe('returning');
    phoneFails = false;
    expect((await handBack(sara.brickId, sara.id)).ok).toBe(true);
    expect(await computerOf(sara.brickId)).toMatchObject({ controlState: 'agent', phonePageOn: false });
  });

  it('is woken before it is theirs again when the computer had been stopped', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { machine: 'stopped' } });
    expect((await openBrowser(sara.brickId, sara.id, 'Browser', NOW)).ok).toBe(true);
    expect((await computerOf(sara.brickId)).machine).toBe('working');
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

  it('leaves open one the person used while the sweep was about to close it for being idle', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await saveServerLimits({ bricks: { browserIdleMinutes: 15 } }, 'admin');
    // They type as the sweep's ending is already under way
    during = async (command) => {
      if (command.includes('owner-signins')) await prisma.computerJob.updateMany({ where: { botId: sara.brickId }, data: { browserUsedAt: minutes(20) } });
    };
    expect(await sweepBrowserSessions(minutes(20))).toBe(0);
    expect((await jobsOf(sara.brickId))[0]).toMatchObject({ status: 'waiting', control: 'person' });
  });

  it('looks at the computer’s hands again as it writes the ending: a change begun since the pick keeps the session', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await saveServerLimits({ bricks: { browserIdleMinutes: 15 } }, 'admin');
    let lease = 60_000;
    // The sign-ins are read between the sweep's pick and its ending: the change of hands starts there
    during = async (command) => {
      if (command.includes('owner-signins')) await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'returning', controlLeaseUntil: new Date(Date.now() + lease) } });
    };
    expect(await sweepBrowserSessions(minutes(20))).toBe(0);
    expect((await jobsOf(sara.brickId))[0]).toMatchObject({ status: 'waiting', control: 'person' });
    // A change nobody is leading any more does not keep it
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { controlState: 'human_ready' } });
    lease = -1000;
    expect(await sweepBrowserSessions(minutes(20))).toBe(1);
    expect((await jobsOf(sara.brickId))[0]).toMatchObject({ status: 'stopped', endedBy: 'person' });
  });

  it('counts a tap on Open browser as use of one already open, and counts no time for it', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await saveServerLimits({ bricks: { browserIdleMinutes: 15 } }, 'admin');
    const before = (await jobsOf(sara.brickId))[0];
    expect((await openBrowser(sara.brickId, sara.id, 'Browser', minutes(20))).ok).toBe(true);
    expect(await sweepBrowserSessions(minutes(21))).toBe(0);
    const after = (await jobsOf(sara.brickId))[0];
    expect(after).toMatchObject({ status: 'waiting', browserUsedAt: minutes(20), secondsRun: before.secondsRun, stretchStarted: before.stretchStarted });
  });

  it('takes the screen back before it closes one whose screen is gone, so a screen that returns is never closed under them', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    let heldAs: string | undefined;
    during = async (command) => {
      if (command.includes('owner-signins') && /^ACTION="keep"$/m.test(command)) heldAs = (await computerOf(sara.brickId)).controlState;
    };
    const gone = CONTROL_TIMING.screenGoneMs;
    Object.assign(CONTROL_TIMING, { screenGoneMs: 20 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      await recoverControl(new Date());
    } finally {
      Object.assign(CONTROL_TIMING, { screenGoneMs: gone });
    }
    expect(heldAs).toBe('agent');
    expect((await jobsOf(sara.brickId))[0]).toMatchObject({ status: 'stopped', endedBy: 'person' });
  });

  it('turns a second tap away while the first is still opening, and finishes one left half opened', async () => {
    const sara = await person('sara');
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { signInsKeptFor: sara.id } });
    let second: unknown;
    during = async (command) => {
      if (command.includes('owner-signins') && second === undefined) {
        second = null;
        second = await openBrowser(sara.brickId, sara.id, 'Browser', new Date());
      }
    };
    const first = await openBrowser(sara.brickId, sara.id, 'Browser', new Date());
    expect(second).toEqual({ ok: false, reason: 'busy' });
    expect(first.ok && first.job.status).toBe('waiting');
    expect(signIns()).toEqual(['load']);
    // As an opening that died left it, some minutes ago: the next tap finishes it
    await prisma.computerJob.updateMany({ where: { botId: sara.brickId }, data: { browserUsedAt: null, createdAt: minutes(-5) } });
    const again = await openBrowser(sara.brickId, sara.id, 'Browser', new Date());
    expect(again.ok && again.job.id).toBe(first.ok && first.job.id);
    expect((await jobsOf(sara.brickId))[0].browserUsedAt).not.toBeNull();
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

  it('starts no new job while the computer has not deleted what the person said to forget', async () => {
    const sara = await signedIn('sara');
    deleteFails = true;
    await forgetSignIns(sara.brickId, sara.id);
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting' || (await computerOf(sara.brickId)).machine === 'working');
    const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    expect(started.ok && started.job).toMatchObject({ status: 'queued' });
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBe('all');
    deleteFails = false;
    await sweepComputers(new Date(NOW.getTime() + 10 * 60_000));
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBeNull();
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: started.ok ? started.job.id : '' } })).status).toBe('running');
  }, 30_000);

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

  it('keeps nothing and hands no screen over while a forget is still due', async () => {
    const sara = await signedIn('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    asked = [];
    deleteFails = true;
    await forgetSignIns(sara.brickId, sara.id);
    cookies = 3;
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect(signIns()).not.toContain('keep');
    expect(await computerOf(sara.brickId)).toMatchObject({ signInsKeptFor: null, signInsDeleteDue: 'all' });
    expect(await openBrowser(sara.brickId, sara.id, 'Browser', NOW)).toEqual({ ok: false, reason: 'failed' });
    expect(signIns()).not.toContain('load');
    deleteFails = false;
    expect((await openBrowser(sara.brickId, sara.id, 'Browser', NOW)).ok).toBe(true);
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBeNull();
  });

  it('writes nothing as kept when a delete became due while the save ran', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    cookies = 3;
    during = async (command) => {
      if (!/^ACTION="keep"$/m.test(command)) return;
      await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { signInsDeleteDue: 'all' } });
    };
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    expect((await computerOf(sara.brickId)).signInsKeptFor).toBeNull();
  });

  it('answers a hand back before deleting a copy that could not be replaced, and deletes it before the clean-up and the next job', async () => {
    const sara = await signedIn('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    keepFails = true;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const seen: string[] = [];
    during = async (command) => {
      if (command === 'universe-clean') seen.push('clean');
      if (!/^ACTION="drop"$/m.test(command)) return;
      seen.push('drop');
      await held;
    };
    const back = await handBack(sara.brickId, sara.id);
    expect(back.ok && back.job.status).toBe('stopped');
    expect((await jobsOf(sara.brickId)).at(-1)?.status).toBe('queued');
    release();
    await settled(sara.brickId);
    await until(async () => (await jobsOf(sara.brickId)).at(-1)?.status === 'running');
    expect(seen).toEqual(['drop', 'clean']);
  });

  it('wakes nothing when there is nothing to forget', async () => {
    const sara = await person('sara');
    await openBrowser(sara.brickId, sara.id, 'Browser', NOW);
    await handBack(sara.brickId, sara.id);
    await settled(sara.brickId);
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting');
    asked = [];
    await forgetSignIns(sara.brickId, sara.id);
    expect(await computerOf(sara.brickId)).toMatchObject({ machine: 'resting', signInsForgottenAt: null, signInsDeleteDue: null });
    expect(signIns()).toEqual([]);
  });

  it('leaves a delete due while a park or a restore holds the machine, and deletes it after', async () => {
    const sara = await signedIn('sara');
    await startJob({ botId: sara.brickId, personId: sara.id, title: 'look', writes: false });
    asked = [];
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { cleanClaimedAt: new Date() } });
    await forgetSignIns(sara.brickId, sara.id);
    expect(signIns()).toEqual([]);
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBe('all');
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { cleanClaimedAt: null } });
    await sweepComputers(new Date());
    expect(signIns()).toEqual(['forget']);
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBeNull();
  }, 20_000);

  it('still clears the browser after a job that ends while a delete holds the machine', async () => {
    const sara = await signedIn('sara');
    const look = await startJob({ botId: sara.brickId, personId: sara.id, title: 'look', writes: false });
    expect(look.ok).toBe(true);
    await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { cleanClaimedAt: new Date(), signInsDeleteDue: 'all' } });
    let cleaned = false;
    during = async (command) => {
      if (command === 'universe-clean') cleaned = true;
    };
    setTimeout(() => void prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { cleanClaimedAt: null } }).then(), 600);
    await stopJobFor(sara.brickId, sara.id);
    expect(cleaned).toBe(true);
  });

  /** What the paused jobs' browser command was asked to do (not the owner's sign-ins one), and what runs as it does. */
  let profile: string[] = [];
  let onProfile: (action: string) => Promise<void> = async () => undefined;

  /** A writing job that was paused, its browser parked on the machine. */
  async function paused(name: string) {
    const sara = await signedIn(name);
    machineDoesSignIns(provider);
    const working = provider.execAnswer;
    profile = [];
    onProfile = async () => undefined;
    provider.execAnswer = async (command: string) => {
      const action = /^ACTION="(park|restore|clear)"$/m.exec(command)?.[1];
      if (action) {
        profile.push(action);
        await onProfile(action);
      }
      return working(command);
    };
    const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Visa form' });
    if (!started.ok) throw new Error('not started');
    expect((await pauseJob(sara.brickId, sara.id, started.job.id)).ok).toBe(true);
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting');
    expect(profile).toEqual(['park']);
    profile = [];
    return { ...sara, jobId: started.job.id };
  }

  it('brings no paused job’s browser back while a forget is still due', async () => {
    const sara = await paused('sara');
    deleteFails = true;
    await forgetSignIns(sara.brickId, sara.id);
    // A parked browser is something to forget, so the resting computer is woken for it
    await until(async () => signIns().includes('forget'));
    await until(async () => (await computerOf(sara.brickId)).machine === 'resting');
    // The person is told it could not carry on yet, and nobody works on it
    expect(await resumeJob(sara.brickId, sara.id, sara.jobId)).toMatchObject({ ok: false });
    expect((await jobsOf(sara.brickId)).at(-1)?.prepState).toBe('recover');
    expect(profile).toEqual([]);
    deleteFails = false;
    await sweepComputers(new Date());
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBeNull();
  });

  it('empties the browser of a paused job whose sign-ins were forgotten while it was being brought back', async () => {
    const sara = await paused('sara');
    onProfile = async (action) => {
      if (action !== 'restore') return;
      await forgetSignIns(sara.brickId, sara.id);
      // The restore holds the machine: the delete waits for it
      expect(signIns()).not.toContain('forget');
    };
    expect((await resumeJob(sara.brickId, sara.id, sara.jobId)).ok).toBe(true);
    // The delete looks for the machine for a few seconds before it gives up
    await until(async () => profile.includes('clear') && (await jobsOf(sara.brickId)).at(-1)?.prepState === null, 1_000);
    expect(profile).toEqual(['restore', 'clear']);
    await sweepComputers(new Date());
    expect(signIns()).toContain('forget');
    expect((await computerOf(sara.brickId)).signInsDeleteDue).toBeNull();
  }, 30_000);
});
