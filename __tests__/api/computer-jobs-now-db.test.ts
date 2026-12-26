/**
 * What a Brick is told about its own computer jobs with every message (the Brick chat audit, 26 Nov, findings 3 and 4), against a real database: GET /api/bots/:id/computer-jobs?jobs=1.
 * A job that finished is still there for the Brick to see (it said "there was no job" about one), the live ones come in the order the bar shows them, and only the owner's own
 * jobs, never another person's. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-jobs-now-db.test.ts --runInBand
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

jest.mock('@/lib/computer-jobs-now', () => {
  const actual = jest.requireActual('@/lib/computer-jobs-now');
  return { ...actual, jobsNow: jest.fn(actual.jobsNow) };
});
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
// The real lookup of who a look is for, behind a jest.fn: one test makes it fail
jest.mock('@/lib/usage-person', () => {
  const actual = jest.requireActual('@/lib/usage-person');
  return { ...actual, resolveUsagePerson: jest.fn((...args: unknown[]) => actual.resolveUsagePerson(...args)) };
});
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn(), addBreadcrumb: jest.fn(), withScope: jest.fn(), getClient: jest.fn(() => undefined), flush: jest.fn(async () => true) }));

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { computerView, giveComputer } from '@/lib/computer';
import { JOBS_NOW_ENDED_MAX, jobsNow } from '@/lib/computer-jobs-now';
import { GET } from '@/app/api/bots/[id]/computer-jobs/route';
import { reportsToTell } from '@/lib/computer-report';
import { UNREACHABLE_WORDS } from '@/lib/task-receipt-words';
import { resolveUsagePerson } from '@/lib/usage-person';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date();
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const people: string[] = [];
let made = 0;
const env = process.env.COMPUTER_PROVIDER;

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  await giveComputer(brick.id, user.id);
  return { id: user.id, uuid: unique, brickId: brick.id };
}

type Who = { id: string; brickId: string };
const job = (who: Who, title: string, data: Record<string, unknown>) => prisma.computerJob.create({ data: { botId: who.brickId, personId: who.id, title, ...data } });

const look = async (who: { uuid: string; brickId: string }, query = '&jobs=1') =>
  (await GET(new NextRequest(`http://orbit.test/api/bots/${who.brickId}/computer-jobs?userId=${encodeURIComponent(who.uuid)}${query}`), { params: Promise.resolve({ id: who.brickId }) })).json();

run('a Brick sees its own computer jobs, live and lately ended, in a real database', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    setComputerProviderForTests(new FakeComputerProvider());
  });
  afterAll(async () => {
    await prisma.computerGiveBackDecision.deleteMany({ where: { personId: { in: people } } });
    await prisma.computerRefundObligation.deleteMany({ where: { personId: { in: people } } });
    await prisma.computerJobFile.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('a job that ran and finished is told as done, with nothing running (the Airbnb search the Brick said never existed)', async () => {
    const khalid = await person('k-done');
    await job(khalid, 'Airbnb Bangkok search', { status: 'done', startedAt: minutes(-20), endedAt: minutes(-9), endNote: 'should not be said for a finished job' });
    const answer = await look(khalid);
    expect(answer.on).toBe(true);
    expect(answer.jobs.live).toEqual([]);
    expect(answer.jobs.ended).toHaveLength(1);
    expect(answer.jobs.ended[0]).toMatchObject({ title: 'Airbnb Bangkok search', status: 'done', endedBy: null, why: null, files: [] });
    expect(new Date(answer.jobs.ended[0].endedAt).getTime()).toBe(minutes(-9).getTime());
  });

  it('the live jobs come with their state and step, the one holding the computer first, then the line in order', async () => {
    const khalid = await person('k-live');
    await job(khalid, 'Taxi booking', { status: 'queued', queuedFor: 'turn', createdAt: minutes(-3) });
    await job(khalid, 'Visa form', { status: 'running', startedAt: minutes(-2), createdAt: minutes(-2), stepDone: 2, stepTotal: 6, stepLabel: 'Opening the form' });
    await job(khalid, 'Shop website', { status: 'queued', queuedFor: 'paused', createdAt: minutes(-1), pauses: 1 });
    const { jobs } = await look(khalid);
    expect(jobs.live.map((one: { title: string }) => one.title)).toEqual(['Visa form', 'Taxi booking', 'Shop website']);
    expect(jobs.live[0]).toMatchObject({ status: 'running', stepDone: 2, stepTotal: 6, stepLabel: 'Opening the form', control: 'brick', queuedFor: null, waitingFor: null });
    expect(jobs.live[1]).toMatchObject({ status: 'queued', queuedFor: 'turn' });
    expect(jobs.live[2]).toMatchObject({ status: 'queued', queuedFor: 'paused' });
  });

  it('a job whose computer is still waking is told as starting, and no longer once its time has begun', async () => {
    const khalid = await person('k-waking');
    const row = await job(khalid, 'Rave page', { status: 'running', startedAt: minutes(-1) });
    // Nothing from the chat was sent with it, and it says so
    expect((await look(khalid)).jobs.live[0]).toMatchObject({ status: 'running', starting: true, brought: [] });
    await prisma.computerJob.update({ where: { id: row.id }, data: { stretchStarted: minutes(0) } });
    expect((await look(khalid)).jobs.live[0]).not.toHaveProperty('starting');
    // A job that had run before and is between two stretches is not one that never ran
    await prisma.computerJob.update({ where: { id: row.id }, data: { stretchStarted: null, secondsRun: 30 } });
    expect((await look(khalid)).jobs.live[0]).not.toHaveProperty('starting');
    // A pause or a resume sets the seconds back: what was billed, or a turn seen, still says it ran
    await prisma.computerJob.update({ where: { id: row.id }, data: { secondsRun: 0, secondsBilled: 30 } });
    expect((await look(khalid)).jobs.live[0]).not.toHaveProperty('starting');
    await prisma.computerJob.update({ where: { id: row.id }, data: { secondsBilled: 0, turnSeenAt: minutes(-1) } });
    expect((await look(khalid)).jobs.live[0]).not.toHaveProperty('starting');
  });

  it('a job waiting for the person says what for, and who has the screen', async () => {
    const khalid = await person('k-wait');
    await job(khalid, 'Visa form', { status: 'waiting', waitingFor: 'signin', control: 'person', startedAt: minutes(-4) });
    const { jobs, busy } = await look(khalid);
    expect(busy).toBe(true);
    expect(jobs.live[0]).toMatchObject({ status: 'waiting', waitingFor: 'signin', control: 'person' });
  });

  it('chat and the notice share the confirmed reason for the same attempt, including after a retry', async () => {
    const owner = await person('one-reason');
    const failed = await job(owner, 'Preview', { status: 'failed', endedBy: 'error', startedAt: minutes(-4), endedAt: minutes(-3), endClosedAt: minutes(-2), endNote: 'No reply' });
    await prisma.computerGiveBackDecision.create({ data: { jobId: failed.id, personId: owner.id, state: 'given', basis: 'universe_fault', reason: 'relay_unreachable', judgedTurns: [] } });
    const notice = async () => (await reportsToTell()).find((one) => one.jobId === failed.id);
    const confirmed = await notice();
    expect(confirmed).toMatchObject({ kind: 'failed', why: UNREACHABLE_WORDS });
    expect((await look(owner)).jobs.ended[0].why).toBe(confirmed?.why);

    const retry = await job(owner, 'Preview', { status: 'running', startedAt: minutes(-1), continuesJobId: failed.id });
    expect((await computerView(owner.brickId, owner.id))?.job).toMatchObject({ id: retry.id, continuesJobId: failed.id });
    const state = await look(owner, '&jobs=1&retry=1');
    expect(state.retry).toBeNull();
    expect(state.jobs.ended).toMatchObject([{ id: failed.id, continuesJobId: null, why: confirmed?.why }]);
    expect(state.jobs.live).toMatchObject([{ id: retry.id, continuesJobId: failed.id, status: 'running' }]);

    // An outstanding obligation precludes the receipt sentence, even with a confirmed outage.
    await prisma.computerRefundObligation.create({ data: { personId: owner.id, jobId: failed.id, holdKey: randomUUID(), refundKey: randomUUID(), amountMicros: 1 } });
    expect(await notice()).toMatchObject({ why: 'No reply' });
    expect((await look(owner)).jobs.ended[0].why).toBe('No reply');
  });

  it('the busy bit and the live jobs agree even if a retry starts between reads', async () => {
    const owner = await person('race');
    const failed = await job(owner, 'Preview', { status: 'failed', endedBy: 'error', startedAt: minutes(-4), endedAt: minutes(-2), agentSessionId: 'previous' });
    const actual = jest.requireActual<typeof import('@/lib/computer-jobs-now')>('@/lib/computer-jobs-now');
    jest.mocked(jobsNow).mockImplementationOnce(async (...args) => {
      await job(owner, 'Preview', { status: 'running', startedAt: NOW, continuesJobId: failed.id });
      return actual.jobsNow(...args);
    });
    const state = await look(owner, '&jobs=1&retry=1');
    expect(state.jobs.live).toMatchObject([{ status: 'running', continuesJobId: failed.id }]);
    expect(state.busy).toBe(true);
    expect(state.retry).toBeNull();
  });

  it('queued work counts as busy without hiding an unrelated retry candidate of the same title', async () => {
    const owner = await person('queued');
    const failed = await job(owner, 'Preview', { status: 'failed', endedBy: 'error', startedAt: minutes(-4), endedAt: minutes(-2), agentSessionId: 'previous' });
    const queued = await job(owner, 'Preview', { status: 'queued', queuedFor: 'turn' });
    const state = await look(owner, '&jobs=1&retry=1');
    expect(state.jobs.live).toMatchObject([{ id: queued.id, status: 'queued', continuesJobId: null }]);
    expect(state.busy).toBe(true);
    expect(state.retry).toMatchObject({ id: failed.id });
  });

  it('both reads distinguish giving up Brick control from the person having the screen', async () => {
    const owner = await person('viewer');
    const held = await job(owner, 'Preview', { status: 'waiting', waitingFor: 'signin', control: 'person', startedAt: minutes(-4) });
    for (const [controlState, takeOverCheck, screenHeldByPerson] of [
      ['fencing', 'blocked', false],
      ['returning', 'restarting', false],
      ['human_ready', null, true],
      ['returning', null, false],
    ] as const) {
      await prisma.brickComputer.update({ where: { botId: owner.brickId }, data: { controlState, takeOverCheck } });
      const expected = { control: 'person', screenHeldByPerson };
      expect((await look(owner)).jobs.live[0]).toMatchObject(expected);
      expect((await computerView(owner.brickId, owner.id))?.job).toMatchObject({ ...expected, id: held.id });
    }
  });

  it('keeps a transition distinct from job ownership even after the returning job is running again', async () => {
    const owner = await person('handoff');
    const active = await job(owner, 'Preview', { status: 'running', control: 'brick', startedAt: minutes(-4) });
    for (const controlState of ['agent', 'fencing', 'returning', 'agent']) {
      await prisma.brickComputer.update({ where: { botId: owner.brickId }, data: { controlState } });
      const view = await computerView(owner.brickId, owner.id);
      expect(view?.job).toMatchObject({ id: active.id, screenHeldByPerson: false });
      expect(view?.screenChangingHands === true).toBe(controlState !== 'agent');
    }
  });

  it('keeps the prior attempt private when its owner or Brick differs, even for identical titles', async () => {
    const owner = await person('own');
    const other = await person('other');
    const anotherBrick = await createBrick({ ownerId: owner.id, name: 'Another Brick' });
    const old = await job(other, 'Preview', { status: 'failed', endedAt: minutes(-2) });
    const elsewhere = await job({ id: owner.id, brickId: anotherBrick.id }, 'Preview', { status: 'failed', endedAt: minutes(-2) });
    // Deliberately inconsistent links. A read must not trust the foreign key alone.
    await job(owner, 'Preview', { status: 'running', continuesJobId: old.id });
    await job(owner, 'Preview', { status: 'queued', continuesJobId: elsewhere.id });
    expect((await look(owner)).jobs.live).toMatchObject([{ continuesJobId: null }, { continuesJobId: null }]);
    expect(await computerView(owner.brickId, owner.id)).toMatchObject({ job: { continuesJobId: null }, queued: [{ continuesJobId: null }] });
  });

  it('neither read exposes a machine command or path from a stored failure', async () => {
    const owner = await person('plain');
    const failed = await job(owner, 'Preview', { status: 'failed', endedBy: 'error', startedAt: minutes(-4), endedAt: minutes(-3), endClosedAt: minutes(-2), endNote: 'Unable to open /home/runner/output/preview.jpg' });
    expect((await look(owner)).jobs.ended[0].why).toBeNull();
    expect((await reportsToTell()).find((one) => one.jobId === failed.id)).toMatchObject({ why: null });
  });

  it('an ended job says which of their files reached its computer and which never did', async () => {
    const khalid = await person('k-inputs');
    const failed = await job(khalid, 'Rave page', { status: 'failed', endedBy: 'error', startedAt: minutes(-30), endedAt: minutes(-20) });
    await prisma.computerJobInput.create({ data: { jobId: failed.id, botFileId: 'f-a', name: 'song.mp3', bytes: 1, state: 'removed' } });
    await prisma.computerJobInput.create({ data: { jobId: failed.id, botFileId: 'f-b', name: 'notes.txt', bytes: 1, state: 'removed', copiedAt: minutes(-25) } });
    const { jobs } = await look(khalid);
    expect(jobs.ended[0]).toMatchObject({ brought: ['notes.txt'], missed: ['song.mp3'] });
  });

  it('a live job says where each of their files is: there, still being copied, or never got there', async () => {
    const khalid = await person('k-live-inputs');
    const running = await job(khalid, 'Rave page', { status: 'running', startedAt: minutes(-3) });
    const input = (botFileId: string, name: string, state: string) => prisma.computerJobInput.create({ data: { jobId: running.id, botFileId, name, bytes: 1, state } });
    await input('f-a', 'song.mp3', 'copied');
    await input('f-b', 'art.png', 'pending');
    await input('f-c', 'clip.mp4', 'copying');
    await input('f-d', 'big.zip', 'failed');
    // taken off with the job's folder: the computer does not have it, and it is still named
    await input('f-e', 'old.txt', 'removed');
    const { jobs } = await look(khalid);
    expect(jobs.live[0].brought).toHaveLength(5);
    expect(jobs.live[0].brought).toEqual(expect.arrayContaining([
      { name: 'song.mp3', state: 'there' },
      { name: 'art.png', state: 'copying' },
      { name: 'clip.mp4', state: 'copying' },
      { name: 'big.zip', state: 'failed' },
      { name: 'old.txt', state: 'failed' },
    ]));
  });

  it('an ended job says how it ended, the cleaned reason of one that could not go on, and the files it handed over', async () => {
    const khalid = await person('k-ended');
    const failed = await job(khalid, 'Shop website', { status: 'failed', endedBy: 'error', startedAt: minutes(-30), endedAt: minutes(-20), endNote: 'The site [would not](https://evil.example) load' });
    const stopped = await job(khalid, 'Visa form', { status: 'stopped', endedBy: 'person', startedAt: minutes(-15), endedAt: minutes(-10), endNote: 'person stopped' });
    const done = await job(khalid, 'Price list', { status: 'done', startedAt: minutes(-8), endedAt: minutes(-5) });
    await prisma.computerJobFile.create({ data: { jobId: done.id, botId: khalid.brickId, makerName: 'Brick', ownerId: khalid.id, jobTitle: 'Price list', name: 'prices.csv', path: 'Documents/prices.csv', modifiedAt: minutes(-5), bytes: 10, mimeType: 'text/csv' } });
    const { jobs } = await look(khalid);
    expect(jobs.ended.map((one: { title: string }) => one.title)).toEqual(['Price list', 'Visa form', 'Shop website']);
    expect(jobs.ended[0]).toMatchObject({ status: 'done', files: ['prices.csv'], why: null });
    expect(jobs.ended[1]).toMatchObject({ status: 'stopped', endedBy: 'person', why: null });
    expect(jobs.ended[2]).toMatchObject({ status: 'failed', endedBy: 'error', why: 'The site would not load' });
    expect(failed.id).not.toBe(stopped.id);
  });

  // 5 Dec (Khalid): the Brick answers "did you send or pay anything?" from the record, and brings it up only where it was part of the job
  it('an ended job says what it sent or paid (where only), and whether sending or paying was part of it at all', async () => {
    const khalid = await person('k-sent');
    const render = await job(khalid, 'Blender live view', { status: 'done', startedAt: minutes(-30), endedAt: minutes(-12) });
    const visa = await job(khalid, 'Visa form', { status: 'done', startedAt: minutes(-10), endedAt: minutes(-6), outwardStep: true });
    await prisma.computerEffect.createMany({
      data: [
        { jobId: visa.id, effectKey: 'd', kind: 'details', state: 'done', evidence: 'Your name and passport number\u001fevisa.example', createdAt: minutes(-9) },
        { jobId: visa.id, effectKey: 's', kind: 'submit', state: 'planned', evidence: 'evisa.example', createdAt: minutes(-8) },
        { jobId: visa.id, effectKey: 'p', kind: 'pay', state: 'approved', createdAt: minutes(-7) },
      ],
    });
    const form = await job(khalid, 'Shop sign-up', { status: 'failed', endedBy: 'error', startedAt: minutes(-5), endedAt: minutes(-2), outwardStep: true });
    const { jobs } = await look(khalid);
    expect(jobs.ended.map((one: { title: string }) => one.title)).toEqual(['Shop sign-up', 'Visa form', 'Blender live view']);
    // What the person typed never comes with it: only where it went
    expect(jobs.ended[1]).toMatchObject({
      outward: true,
      wentOut: [
        { kind: 'details', state: 'done', where: 'evisa.example' },
        { kind: 'submit', state: 'unknown', where: 'evisa.example' },
      ],
    });
    expect(JSON.stringify(jobs.ended[1])).not.toContain('passport');
    expect(jobs.ended[0]).toMatchObject({ outward: true, wentOut: [] });
    expect(jobs.ended[2]).toMatchObject({ outward: false, wentOut: [] });
    expect([render.id, form.id]).toHaveLength(2);
  });

  it('the backfill marks a job that was already waiting at a step where something goes out or is paid, and nothing else', async () => {
    const khalid = await person('k-backfill');
    const sara = await person('s-backfill');
    // A live job per computer (one at a time); the others have ended
    const pay = await job(khalid, 'Waiting to pay', { status: 'waiting', waitingFor: 'pay', outwardStep: false });
    const signin = await job(sara, 'Waiting to sign in', { status: 'waiting', waitingFor: 'signin', outwardStep: false });
    const ended = await job(khalid, 'Ended at submit', { status: 'failed', endedBy: 'unanswered', endedAt: minutes(-3), endWaitingFor: 'submit', outwardStep: false });
    const plain = await job(khalid, 'No wait', { status: 'done', endedAt: minutes(-5), outwardStep: false });
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261207060000_computer_job_outward_step_backfill/migration.sql'), 'utf8');
    await prisma.$executeRawUnsafe(sql);
    const flags = async (...ids: string[]) => (await prisma.computerJob.findMany({ where: { id: { in: ids } }, select: { id: true, outwardStep: true } })).map((row) => [row.id, row.outwardStep]).sort();
    expect(await flags(pay.id, ended.id, signin.id, plain.id)).toEqual([[pay.id, true], [ended.id, true], [signin.id, false], [plain.id, false]].sort());
    // Running it again changes nothing, and a flag is never cleared
    await prisma.$executeRawUnsafe(sql);
    expect(await flags(pay.id, ended.id, signin.id, plain.id)).toEqual([[pay.id, true], [ended.id, true], [signin.id, false], [plain.id, false]].sort());
  });

  it(`only the latest ${JOBS_NOW_ENDED_MAX} ended jobs, and none older than a week`, async () => {
    const khalid = await person('k-many');
    await job(khalid, 'Old one', { status: 'done', endedAt: new Date(NOW.getTime() - 8 * 24 * 60 * 60_000) });
    for (let n = 1; n <= JOBS_NOW_ENDED_MAX + 1; n++) await job(khalid, `Job ${n}`, { status: 'done', endedAt: minutes(-60 + n) });
    const now = await jobsNow(khalid.brickId, khalid.id, NOW);
    expect(now.ended.map((one) => one.title)).toEqual(['Job 4', 'Job 3', 'Job 2']);
  });

  it('an ended job older than a week is not told, even when there is room for it', async () => {
    const khalid = await person('k-old');
    await job(khalid, 'Old one', { status: 'done', endedAt: new Date(NOW.getTime() - 8 * 24 * 60 * 60_000) });
    await job(khalid, 'New one', { status: 'done', endedAt: minutes(-5) });
    const { jobs } = await look(khalid);
    expect(jobs.ended.map((one: { title: string }) => one.title)).toEqual(['New one']);
  });

  it('a look whose person could not be looked up is a retryable 503, never "no jobs"', async () => {
    const khalid = await person('k-lookup');
    await job(khalid, 'Visa form', { status: 'running', startedAt: minutes(-1) });
    (resolveUsagePerson as jest.Mock).mockResolvedValueOnce({ personId: null, lookupFailed: true });
    const response = await GET(new NextRequest(`http://orbit.test/api/bots/${khalid.brickId}/computer-jobs?userId=${encodeURIComponent(khalid.uuid)}&jobs=1`), { params: Promise.resolve({ id: khalid.brickId }) });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ retry: true });
  });

  it("another person's look at this Brick sees none of its owner's jobs", async () => {
    const khalid = await person('k-own');
    const stranger = await person('k-stranger');
    await job(khalid, 'Visa form', { status: 'running', startedAt: minutes(-1) });
    await job(khalid, 'Price list', { status: 'done', endedAt: minutes(-1) });
    const theirs = await look({ uuid: stranger.uuid, brickId: khalid.brickId });
    expect(theirs.jobs).toEqual({ live: [], ended: [] });
  });

  it('a look without jobs=1 answers as before, with no jobs', async () => {
    const khalid = await person('k-plain');
    await job(khalid, 'Visa form', { status: 'running', startedAt: minutes(-1) });
    const answer = await look(khalid, '');
    expect(answer).toEqual({ available: true, on: true, busy: true });
  });
});
