/**
 * A chat file on a Brick's computer for ONE job (file reading, step 5), against a real database and the pretend computer: which files may go (only the person's own, in their direct chat with this
 * Brick, still there, not too big), that the job is made WITH its file, that the copy is checked again at the moment of copying, that a copy that fails names the file and stops, that the link only ever
 * rides in the one command that fetches it, and that the copy is removed when the job ends. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-job-files-db.test.ts --runInBand
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { finishJob, giveComputer, runnableJobs, startJob } from '@/lib/computer';
import { bringJobFiles } from '@/lib/computer-broker';
import { HANDOFF_MAX_BYTES, copyCommand, copiedPath, inputNameOf, linkOk, numberOfRef, removeCommand } from '@/lib/computer-job-files';
import { POST } from '@/app/api/bots/[id]/computer-jobs/route';
import { POST as BRING } from '@/app/api/computer/jobs/[jobId]/bring/route';

/** A throwaway home and a short PATH for a real shell run. */
const envOf = (home: string, path = '/usr/bin:/bin'): NodeJS.ProcessEnv => ({ ...process.env, PATH: path, HOME: home });

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
let made = 0;
const env = process.env.COMPUTER_PROVIDER;
let fake: FakeComputerProvider;

async function owner(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  await giveComputer(brick.id, user.id);
  return { id: user.id, uuid: unique, brickId: brick.id };
}
type Owner = Awaited<ReturnType<typeof owner>>;

const CHAT = `!chat-${tag}:example.test`;
let numbers = 0;
/** A file the person sent their Brick, as Orbit keeps it. */
async function fileOf(sara: Owner, extra: Record<string, unknown> = {}) {
  const number = ++numbers;
  return prisma.botFile.create({
    data: {
      botId: sara.brickId,
      number,
      ownerId: sara.id,
      source: 'person',
      kind: 'document',
      name: 'review-pack.zip',
      mimeType: 'application/zip',
      sizeBytes: 2_400_000,
      bucket: 'chat-files',
      fileId: `${randomUUID()}.zip`,
      chatKind: 'dm',
      chatRef: CHAT,
      ...extra,
    },
  });
}

const setUp = () => saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
const wipe = async () => {
  await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
  await prisma.computerStartAttempt.deleteMany({ where: { personId: { in: people } } });
  await prisma.botFile.deleteMany({ where: { botId: { in: await prisma.bot.findMany({ where: { ownerId: { in: people } }, select: { id: true } }).then((rows) => rows.map((row) => row.id)) } } });
  await prisma.meterEvent.deleteMany({});
  await prisma.meterReservation.deleteMany({});
  await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits'] } } });
};
const key = () => `t${Date.now().toString(36)}-${randomUUID().replace(/-/g, '')}`;

/** A start as the game makes it, through the real route. */
const post = async (sara: Owner, body: Record<string, unknown>, startKey: string = key()) =>
  (await POST(
    new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs`, {
      method: 'POST',
      body: JSON.stringify({ userId: sara.uuid, title: 'Open Budget 2019.doc', origin: { kind: 'dm', ref: CHAT }, ...body }),
      headers: { 'content-type': 'application/json', 'x-computer-start-attempt': startKey, 'x-computer-start-acks': '1' },
    }),
    { params: Promise.resolve({ id: sara.brickId }) },
  )).json();

const LINK = 'https://files.example.test/chat-files/abc?X-Amz-Signature=deadbeef&X-Amz-Expires=300';

run('a chat file on the computer for one job, in a real database', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
  });
  beforeEach(async () => {
    await wipe();
    await prisma.brickComputer.deleteMany({ where: { bot: { ownerId: { in: people } } } });
    fake = new FakeComputerProvider();
    setComputerProviderForTests(fake);
    await setUp();
  });
  afterAll(async () => {
    await wipe();
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  describe('which file may go (the start)', () => {
    it('the person’s own file in their direct chat: the job is made WITH its file, named in the job and in the list the runner reads', async () => {
      const sara = await owner('own');
      const file = await fileOf(sara);
      const started = await post(sara, { files: [{ ref: `f${file.number}` }] });
      expect(started).toMatchObject({ ok: true, job: { status: 'running', files: ['review-pack.zip'] } });
      const rows = await prisma.computerJobInput.findMany({ where: { jobId: started.job.id } });
      expect(rows).toEqual([expect.objectContaining({ botFileId: file.id, name: 'review-pack.zip', bytes: 2_400_000, state: 'pending' })]);
      expect((await runnableJobs()).find((job) => job.jobId === started.job.id)?.files).toEqual(['review-pack.zip']);
    });

    it('the same start sent again with its key is the same job and one file row, never two', async () => {
      const sara = await owner('replay');
      const file = await fileOf(sara);
      const startKey = key();
      const first = await post(sara, { files: [{ ref: file.number }] }, startKey);
      const again = await post(sara, { files: [{ ref: file.number }] }, startKey);
      expect(again.job.id).toBe(first.job.id);
      expect(await prisma.computerJobInput.count({ where: { jobId: first.job.id } })).toBe(1);
    });

    it('a job that names no file has none (every other start is as before)', async () => {
      const sara = await owner('plain');
      const started = await post(sara, {});
      expect(started).toMatchObject({ ok: true, job: { files: [] } });
      expect(await prisma.computerJobInput.count({ where: { jobId: started.job.id } })).toBe(0);
    });

    const refused = async (name: string, make: (sara: Owner, other: Owner) => Promise<{ ref: string | number }>, reason: string) => {
      const sara = await owner(name);
      const other = await owner(`${name}-other`);
      const { ref } = await make(sara, other);
      const answer = await post(sara, { files: [{ ref }] });
      expect(answer).toEqual({ ok: false, reason });
      // nothing was made or spent
      expect(await prisma.computerJob.count({ where: { personId: sara.id } })).toBe(0);
      expect(await prisma.meterReservation.count({ where: { personId: sara.id } })).toBe(0);
    };

    it('a file that was never there, or one the person removed, is gone', () => refused('gone', async () => ({ ref: 'f9999' }), 'file_gone'));
    it('a file that has expired is gone', () => refused('expired', async (sara) => ({ ref: (await fileOf(sara, { expiresAt: new Date(Date.now() - 1000) })).number }), 'file_gone'));
    it('another person’s file in a chat with this Brick is not theirs to send', () => refused('notyours', async (sara, other) => ({ ref: (await fileOf(sara, { ownerId: other.id })).number }), 'file_not_yours'));
    it('a guest’s file (no owner) is not theirs either', () => refused('guest', async (sara) => ({ ref: (await fileOf(sara, { ownerId: null })).number }), 'file_not_yours'));
    it('a file the Brick sent is not the person’s to hand over', () => refused('bot', async (sara) => ({ ref: (await fileOf(sara, { source: 'bot' })).number }), 'file_not_yours'));
    it('a file from a bubble or a group is never copied: only the direct chat', () => refused('bubble', async (sara) => ({ ref: (await fileOf(sara, { chatKind: 'nearby' })).number }), 'file_not_dm'));
    it('over the biggest size, or one whose size is not known, is not offered', async () => {
      await refused('big', async (sara) => ({ ref: (await fileOf(sara, { sizeBytes: HANDOFF_MAX_BYTES + 1 })).number }), 'file_too_big');
      await refused('unsized', async (sara) => ({ ref: (await fileOf(sara, { sizeBytes: null })).number }), 'file_too_big');
    });
    it('exactly the biggest size goes', async () => {
      const sara = await owner('edge');
      const file = await fileOf(sara, { sizeBytes: HANDOFF_MAX_BYTES });
      expect(await post(sara, { files: [{ ref: file.number }] })).toMatchObject({ ok: true });
    });
    it('another Brick’s file is gone from this one', async () => {
      const sara = await owner('brick-a');
      const tom = await owner('brick-b');
      const file = await fileOf(tom);
      expect(await post(sara, { files: [{ ref: file.number }] })).toEqual({ ok: false, reason: 'file_gone' });
    });
    it('a file named by a start with no direct chat behind it is refused: only a direct chat starts such a job', async () => {
      const sara = await owner('nochat');
      const file = await fileOf(sara);
      const answer = (await POST(
        new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs`, {
          method: 'POST',
          body: JSON.stringify({ userId: sara.uuid, title: 'Open it', files: [{ ref: file.number }] }),
          headers: { 'content-type': 'application/json', 'x-computer-start-attempt': key(), 'x-computer-start-acks': '1' },
        }),
        { params: Promise.resolve({ id: sara.brickId }) },
      )).json();
      expect(await answer).toEqual({ ok: false, reason: 'file_not_dm' });
    });
    it('two files, or a file with extra fields, is a bad request (this version copies one file)', async () => {
      const sara = await owner('two');
      const a = await fileOf(sara);
      const b = await fileOf(sara);
      const res = await POST(
        new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs`, {
          method: 'POST',
          body: JSON.stringify({ userId: sara.uuid, title: 'Open them', origin: { kind: 'dm', ref: CHAT }, files: [{ ref: a.number }, { ref: b.number }] }),
          headers: { 'content-type': 'application/json' },
        }),
        { params: Promise.resolve({ id: sara.brickId }) },
      );
      expect(res.status).toBe(400);
    });
  });

  describe('bringing the file onto the computer', () => {
    async function startedWith(name = 'bring', extra: Record<string, unknown> = {}) {
      const sara = await owner(name);
      const file = await fileOf(sara, extra);
      const started = await post(sara, { files: [{ ref: file.number }] });
      if (!started.ok) throw new Error(`the job did not start: ${JSON.stringify(started)}`);
      return { sara, file, jobId: started.job.id as string };
    }

    it('without links it only says which files are still to copy, and where each is kept (so the bot server can make a fresh link); nothing is run on the machine', async () => {
      const { file, jobId } = await startedWith();
      fake.commands.length = 0;
      const asked = await bringJobFiles(jobId, {});
      expect(asked).toMatchObject({ ok: true, ready: [], pending: [{ name: 'review-pack.zip', bytes: 2_400_000, store: { bucket: 'chat-files', fileId: file.fileId } }] });
      expect(fake.commands.filter((entry) => entry.command.includes('Inputs/'))).toEqual([]);
    });

    it('with a link, the computer downloads it into the job’s own folder: the command holds the link once, and the row says copied', async () => {
      const { jobId } = await startedWith();
      const row = (await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } }));
      fake.commands.length = 0;
      const done = await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect(done).toEqual({ ok: true, ready: [{ name: 'review-pack.zip', path: `Inputs/${jobId}/review-pack.zip` }], pending: [], copying: [] });
      const copies = fake.commands.filter((entry) => entry.command.includes(`Inputs/${jobId}`));
      expect(copies).toHaveLength(1);
      expect(copies[0].command.split(LINK)).toHaveLength(2);
      expect(copies[0].command).toContain('--max-filesize');
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } }))).toMatchObject({ state: 'copied', failWhy: null });
      // asked again after it is there: it is not copied a second time
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'review-pack.zip' }], pending: [] });
      expect(fake.commands.filter((entry) => entry.command.includes(`Inputs/${jobId}`))).toEqual([]);
    });

    it('a file the person removed after saying yes is gone at the moment of copying: nothing is run, the row says so and the file is named', async () => {
      const { file, jobId } = await startedWith();
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      await prisma.botFile.delete({ where: { id: file.id } });
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why: 'gone' });
      expect(fake.commands.filter((entry) => entry.command.includes('Inputs/'))).toEqual([]);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('failed');
    });

    it('a file that is no longer the person’s is not copied', async () => {
      const { file, sara, jobId } = await startedWith();
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      const other = await owner('thief');
      await prisma.botFile.update({ where: { id: file.id }, data: { ownerId: other.id } });
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed', why: 'not_yours' });
      expect(sara.id).not.toBe(other.id);
    });

    it('a link that is not https, or has anything a command could read as more than an address, is refused before any command', async () => {
      const { jobId } = await startedWith();
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      fake.commands.length = 0;
      for (const link of ['http://files.example.test/a', "https://files.example.test/a'; rm -rf ~ #", 'https://user:pw@files.example.test/a', 'https://files.example.test/a b', 'file:///etc/passwd']) {
        await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'pending', failWhy: null } });
        expect(await bringJobFiles(jobId, { links: { [row.id]: link } })).toMatchObject({ ok: false, reason: 'file_failed', why: 'link' });
      }
      expect(fake.commands.filter((entry) => entry.command.includes('Inputs/'))).toEqual([]);
    });

    it('a download that fails (exit 4), a size that is not the recorded one (5) or a machine that does not answer stops with the file named, and says which kind of trouble', async () => {
      for (const [code, why] of [[4, 'download'], [5, 'size'], [3, 'folder'], [6, 'download']] as const) {
        const { jobId } = await startedWith(`fail${code}`);
        const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
        fake.execAnswer = (command) => (command.includes('Inputs/') ? { exitCode: code } : {});
        expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why });
        expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } }))).toMatchObject({ state: 'failed', failWhy: why });
      }
      const { jobId } = await startedWith('nomachine');
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      fake.execAnswer = (command) => {
        if (command.includes('Inputs/')) throw new Error('the machine did not answer');
        return {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed', why: 'machine' });
    });

    it('the route: the service asks, then brings; the answer never holds the link; a job that is not Brick’s to act on is refused', async () => {
      const { jobId } = await startedWith('route');
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      const call = async (body: unknown) => BRING(new NextRequest(`http://orbit.test/api/computer/jobs/${jobId}/bring`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ jobId }) });
      expect((await call({ epoch: 'x' })).status).toBe(400);
      expect((await call({ links: { a: 'https://x.test', b: 'https://x.test', c: 'https://x.test', d: 'https://x.test', e: 'https://x.test' } })).status).toBe(400);
      const asked = await call({});
      expect(asked.status).toBe(200);
      const brought = await call({ links: { [row.id]: LINK } });
      expect(brought.status).toBe(200);
      const text = JSON.stringify(await brought.json());
      expect(text).not.toContain('X-Amz');
      await finishJob(jobId, 'done');
      expect((await call({})).status).toBe(409);
    });
  });

  describe('review fixes (CodeRabbit on #1094)', () => {
    it('a start sent again with its key after the file was removed is answered by the job it made, never refused for its file', async () => {
      const sara = await owner('replaygone');
      const file = await fileOf(sara);
      const startKey = key();
      const first = await post(sara, { files: [{ ref: file.number }] }, startKey);
      expect(first.ok).toBe(true);
      await prisma.botFile.delete({ where: { id: file.id } });
      const again = await post(sara, { files: [{ ref: file.number }] }, startKey);
      expect(again).toMatchObject({ ok: true, job: { id: first.job.id } });
      // a NEW start (another person, nothing earlier waiting) with a missing file is still refused
      const tom = await owner('replaygone2');
      expect(await post(tom, { files: [{ ref: 'f9999' }] })).toMatchObject({ ok: false, reason: 'file_gone' });
    });

    it('a copy that failed is answered the same when the runner asks again (its answer was lost): the file is never said to be ready', async () => {
      const sara = await owner('failedretry');
      const file = await fileOf(sara);
      const started = await post(sara, { files: [{ ref: file.number }] });
      const jobId = started.job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      fake.execAnswer = () => ({ exitCode: 4 });
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed', why: 'download' });
      fake.execAnswer = () => ({});
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why: 'download' });
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed' });
    });

    it('a job that ends while its file is being copied is never told the file is ready, and the copy that landed is taken off again', async () => {
      const sara = await owner('endsduring');
      const file = await fileOf(sara);
      const started = await post(sara, { files: [{ ref: file.number }] });
      const jobId = started.job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      fake.execAnswer = async (command) => {
        // the person stops the job while the download runs: the job's end removes its copies and marks the rows
        if (command.includes('--max-filesize')) await finishJob(jobId, 'failed');
        return {};
      };
      fake.commands.length = 0;
      const answer = await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect(answer).toMatchObject({ ok: false, reason: 'not_running' });
      // removed once at the job's end, and once more because the copy landed after it
      expect(fake.commands.filter((entry) => entry.command === removeCommand(jobId)).length).toBeGreaterThanOrEqual(2);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('more than one page of leftover copies is drained in one request, and a folder that cannot be removed keeps its rows and says the cleanup is incomplete', async () => {
      const sara = await owner('backlog');
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) {
        const made = await startJob({ botId: sara.brickId, personId: sara.id, title: `Old job ${i}` });
        if (!made.ok) throw new Error('did not start');
        await prisma.computerJobInput.create({ data: { jobId: made.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
        fake.failExec = true;
        await finishJob(made.job.id, 'done');
        fake.failExec = false;
        ids.push(made.job.id);
      }
      const next = await startJob({ botId: sara.brickId, personId: sara.id, title: 'The next job' });
      if (!next.ok) throw new Error('the next job did not start');
      const bad = ids[3];
      fake.execAnswer = (command) => (command === removeCommand(bad) ? { exitCode: 1 } : {});
      const answer = await bringJobFiles(next.job.id, {});
      expect(answer).toMatchObject({ ok: true, cleanup: 'incomplete' });
      const states = await prisma.computerJobInput.findMany({ where: { jobId: { in: ids } }, select: { jobId: true, state: true } });
      expect(states.filter((row) => row.state === 'removed')).toHaveLength(11);
      expect(states.find((row) => row.jobId === bad)?.state).toBe('copied');
      // a clean machine takes the last one at the next start, and says nothing about it
      fake.execAnswer = () => ({});
      expect(await bringJobFiles(next.job.id, {})).toEqual({ ok: true, ready: [], pending: [], copying: [] });
    });
  });

  describe('the copy goes with the job', () => {
    it('when the job ends the job’s folder is removed from the computer, and the rows say removed', async () => {
      const sara = await owner('ends');
      const file = await fileOf(sara);
      const started = await post(sara, { files: [{ ref: file.number }] });
      const jobId = started.job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      fake.commands.length = 0;
      await finishJob(jobId, 'done');
      expect(fake.commands.map((entry) => entry.command)).toContain(removeCommand(jobId));
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('a copy that could not be removed (the machine did not answer) is removed at the next start on the same computer, and only for jobs that are over', async () => {
      const sara = await owner('leftover');
      const file = await fileOf(sara);
      const first = await post(sara, { files: [{ ref: file.number }] });
      const firstId = first.job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId: firstId } });
      await bringJobFiles(firstId, { links: { [row.id]: LINK } });
      fake.failExec = true;
      await finishJob(firstId, 'done');
      fake.failExec = false;
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).not.toBe('removed');
      const second = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Another job' });
      if (!second.ok) throw new Error('the next job did not start');
      fake.commands.length = 0;
      await bringJobFiles(second.job.id, {});
      expect(fake.commands.map((entry) => entry.command)).toContain(removeCommand(firstId));
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('the files rows go with the job when it is removed', async () => {
      const sara = await owner('cascade');
      const file = await fileOf(sara);
      const started = await post(sara, { files: [{ ref: file.number }] });
      await prisma.computerJob.deleteMany({ where: { id: started.job.id } });
      expect(await prisma.computerJobInput.count({ where: { jobId: started.job.id } })).toBe(0);
    });

  describe('review fixes (Opus read of #1094)', () => {
    async function brought(name: string) {
      const sara = await owner(name);
      const file = await fileOf(sara);
      const started = await post(sara, { files: [{ ref: file.number }] });
      if (!started.ok) throw new Error('the job did not start');
      const jobId = started.job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      return { sara, file, jobId, row };
    }

    it('one copy of a file at a time: a second ask that arrives while it runs is told it is being copied, and starts no second copy', async () => {
      const { jobId, row } = await brought('once');
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) await gate;
        return {};
      };
      fake.commands.length = 0;
      const first = bringJobFiles(jobId, { links: { [row.id]: LINK } });
      // the first has claimed the file (its row says copying) before the second asks
      for (let i = 0; i < 50 && (await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state !== 'copying'; i++) await new Promise((r) => setTimeout(r, 10));
      const second = await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect(second).toMatchObject({ ok: true, ready: [], pending: [], copying: ['review-pack.zip'] });
      // asking without links says the same, and offers no new link to make
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [], pending: [], copying: ['review-pack.zip'] });
      release();
      expect(await first).toMatchObject({ ok: true, ready: [{ name: 'review-pack.zip' }], copying: [] });
      expect(fake.commands.filter((entry) => entry.command.includes('--max-filesize'))).toHaveLength(1);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
    });

    it('a copy that was claimed long ago and never finished is asked for again', async () => {
      const { jobId, row } = await brought('stale');
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copying', copyingAt: new Date(Date.now() - 10 * 60_000) } });
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, copying: [], pending: [{ name: 'review-pack.zip' }] });
    });

    it('a copy that is already on the computer is looked at again: a file the person removed since is taken off and the job cannot go on with it', async () => {
      const { file, jobId, row } = await brought('recheck');
      await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      // still theirs: the answer is as before
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'review-pack.zip' }] });
      await prisma.botFile.delete({ where: { id: file.id } });
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why: 'gone' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'failed', failWhy: 'gone' });
    });

    it('a job that changes hands while its copy runs keeps its file and its copied row (the person took the computer): the next worker is told where the file is, and it is not removed', async () => {
      const { jobId, row } = await brought('hands');
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) await gate;
        return {};
      };
      fake.commands.length = 0;
      const copy = bringJobFiles(jobId, { links: { [row.id]: LINK } });
      for (let i = 0; i < 50 && (await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state !== 'copying'; i++) await new Promise((r) => setTimeout(r, 10));
      // the person takes the computer while it downloads
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', control: 'person' } });
      release();
      expect(await copy).toEqual({ ok: false, reason: 'person_has_it' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(false);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      // the job goes on in Brick's hands: it is told the file is there
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'running', control: 'brick' } });
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'review-pack.zip' }], pending: [] });
    });

    it('a job that ENDS while its copy runs has the copy taken off again, and the row says removed', async () => {
      const { jobId, row } = await brought('ended');
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) await gate;
        return {};
      };
      fake.commands.length = 0;
      const copy = bringJobFiles(jobId, { links: { [row.id]: LINK } });
      for (let i = 0; i < 50 && (await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state !== 'copying'; i++) await new Promise((r) => setTimeout(r, 10));
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done' } });
      release();
      expect(await copy).toEqual({ ok: false, reason: 'not_running' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('a copy whose answer is lost while the job ends is taken off the machine all the same', async () => {
      const { jobId, row } = await brought('lost');
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          // the job ends, its own removal has already run, then the answer is lost
          await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done' } });
          throw new Error('connection lost');
        }
        return {};
      };
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed', why: 'machine' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
    });

    it('a copy left on a machine that could not be reached is taken off at the end of the next job of this Brick, even one that carries no file', async () => {
      const sara = await owner('sweep');
      const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Old job' });
      if (!first.ok) throw new Error('did not start');
      await prisma.computerJobInput.create({ data: { jobId: first.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
      fake.failExec = true;
      await finishJob(first.job.id, 'done');
      fake.failExec = false;
      expect((await prisma.computerJobInput.findFirstOrThrow({ where: { jobId: first.job.id } })).state).toBe('copied');
      const second = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Another job' });
      if (!second.ok) throw new Error('did not start');
      fake.commands.length = 0;
      await finishJob(second.job.id, 'done');
      expect(fake.commands.some((entry) => entry.command === removeCommand(first.job.id))).toBe(true);
      expect((await prisma.computerJobInput.findFirstOrThrow({ where: { jobId: first.job.id } })).state).toBe('removed');
    });
  });
  });
});

describe('the command that copies a file (a real shell, a pretend curl)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'copy-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the command in a throwaway home with a `curl` that writes `bytes` bytes (or fails), so the real script's checks are what is tested. */
  function runIt(command: string, curl: { bytes?: number; exit?: number }) {
    const home = mkdtempSync(join(dir, 'home-'));
    const bin = mkdtempSync(join(dir, 'bin-'));
    const stub = join(bin, 'curl');
    writeFileSync(stub, `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\n${curl.exit ? `exit ${curl.exit}` : `head -c ${curl.bytes ?? 0} /dev/zero > "$out"`}\n`);
    chmodSync(stub, 0o755);
    const result = spawnSync('sh', ['-c', command], { env: envOf(home, `${bin}:/usr/bin:/bin`), encoding: 'utf8' });
    return { home, result };
  }

  it('is valid shell for a nasty name and a plain link', () => {
    const command = copyCommand('job-1', `x'; rm -rf ~; echo '.zip`, LINK, 10);
    expect(spawnSync('sh', ['-n', '-c', command]).status).toBe(0);
  });

  it('a download of exactly the recorded size is kept under its plain name, mode 600, in the job’s own folder, with no part file left', () => {
    const { home, result } = runIt(copyCommand('job-2', 'Budget 2019.doc', LINK, 1234), { bytes: 1234 });
    expect(result.status).toBe(0);
    const path = join(home, 'Inputs', 'job-2', 'Budget 2019.doc');
    expect(statSync(path).size).toBe(1234);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(join(home, 'Inputs', 'job-2', '.part'))).toBe(false);
  });

  it('a size that is not the recorded one is not kept (exit 5), a failed download is not kept (exit 4), and no part file is left', () => {
    const wrong = runIt(copyCommand('job-3', 'a.zip', LINK, 1234), { bytes: 1000 });
    expect(wrong.result.status).toBe(5);
    expect(existsSync(join(wrong.home, 'Inputs', 'job-3', 'a.zip'))).toBe(false);
    expect(existsSync(join(wrong.home, 'Inputs', 'job-3', '.part'))).toBe(false);
    const failed = runIt(copyCommand('job-4', 'a.zip', LINK, 1234), { exit: 22 });
    expect(failed.result.status).toBe(4);
    expect(existsSync(join(failed.home, 'Inputs', 'job-4', '.part'))).toBe(false);
  });

  it('a nasty name never leaves the job’s folder and makes no other file', () => {
    const { home, result } = runIt(copyCommand('job-5', `../../evil'; touch pwned; '.sh`, LINK, 5), { bytes: 5 });
    expect(result.status).toBe(0);
    expect(existsSync(join(home, 'pwned'))).toBe(false);
    expect(existsSync(join(home, 'evil'))).toBe(false);
  });

  it('removing takes the job’s folder and nothing else', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home, 'Inputs', 'job-6'), { recursive: true });
    mkdirSync(join(home, 'Inputs', 'job-7'), { recursive: true });
    writeFileSync(join(home, 'Inputs', 'job-6', 'a.zip'), 'x');
    writeFileSync(join(home, 'Inputs', 'job-7', 'b.zip'), 'x');
    const result = spawnSync('sh', ['-c', removeCommand('job-6')], { env: envOf(home), encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(existsSync(join(home, 'Inputs', 'job-6'))).toBe(false);
    expect(readFileSync(join(home, 'Inputs', 'job-7', 'b.zip'), 'utf8')).toBe('x');
    // a folder that is a link is never followed
    const outside = mkdtempSync(join(dir, 'outside-'));
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    spawnSync('ln', ['-s', outside, join(home, 'Inputs', 'job-8')]);
    spawnSync('sh', ['-c', removeCommand('job-8')], { env: envOf(home) });
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });
});

describe('a link where the copy goes (CodeRabbit on #1094)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const withCurl = (home: string) => {
    const bin = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\nhead -c 5 /dev/zero > "$out"\n');
    chmodSync(join(bin, 'curl'), 0o755);
    return envOf(home, `${bin}:/usr/bin:/bin`);
  };

  it('an `Inputs` folder that is a link to Outputs is refused: nothing is copied where results are handed over', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home, 'Outputs'), { recursive: true });
    spawnSync('ln', ['-s', join(home, 'Outputs'), join(home, 'Inputs')]);
    const result = spawnSync('sh', ['-c', copyCommand('job-9', 'a.zip', LINK, 5)], { env: withCurl(home), encoding: 'utf8' });
    expect(result.status).toBe(3);
    expect(existsSync(join(home, 'Outputs', 'job-9'))).toBe(false);
  });

  it('a link in the job’s own folder place, or removing through a linked `Inputs`, touches nothing outside', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const outside = mkdtempSync(join(dir, 'outside-'));
    mkdirSync(join(outside, 'job-10'));
    writeFileSync(join(outside, 'job-10', 'keep.txt'), 'keep');
    spawnSync('ln', ['-s', outside, join(home, 'Inputs')]);
    expect(spawnSync('sh', ['-c', copyCommand('job-10', 'a.zip', LINK, 5)], { env: withCurl(home) }).status).toBe(3);
    spawnSync('sh', ['-c', removeCommand('job-10')], { env: envOf(home) });
    expect(readFileSync(join(outside, 'job-10', 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('a normal real `Inputs` folder still works', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home, 'Inputs'));
    const result = spawnSync('sh', ['-c', copyCommand('job-11', 'a.zip', LINK, 5)], { env: withCurl(home), encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(statSync(join(home, 'Inputs', 'job-11', 'a.zip')).size).toBe(5);
  });
});

describe('small rules', () => {
  it('names on disk are plain: no folder, no hidden file, no control character, no direction trick, never empty, the ending kept; letters of any language stay', () => {
    expect(inputNameOf('../../etc/passwd')).toBe('passwd');
    expect(inputNameOf('.bashrc')).toBe('bashrc');
    expect(inputNameOf('Budget 2019.doc')).toBe('Budget 2019.doc');
    expect(inputNameOf('a\u0000b\nc.zip')).toBe('a b c.zip');
    expect(inputNameOf('ميزانية.docx')).toBe('ميزانية.docx');
    expect(inputNameOf('report\u202Efdp.exe')).toBe('report fdp.exe');
    expect(inputNameOf('')).toBe('file');
    const long = `${'x'.repeat(300)}.xlsx`;
    expect(Buffer.byteLength(inputNameOf(long), 'utf8')).toBeLessThanOrEqual(200);
    expect(inputNameOf(long).endsWith('.xlsx')).toBe(true);
    expect(copiedPath('job-1', 'a/b.zip')).toBe('Inputs/job-1/b.zip');
  });

  it('a name is limited in bytes, not characters: 86 Chinese letters (258 bytes) would not fit a disk name (CodeRabbit on #1094)', () => {
    const wide = `${'中'.repeat(120)}.docx`;
    const name = inputNameOf(wide);
    expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(200);
    expect(name.endsWith('.docx')).toBe(true);
    // never a half character
    expect(name).not.toContain('\uFFFD');
    expect(name.startsWith('中')).toBe(true);
    // four-byte letters too, and a long ending with no dot at all
    expect(Buffer.byteLength(inputNameOf('𠀀'.repeat(100)), 'utf8')).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(inputNameOf('é'.repeat(300)), 'utf8')).toBeLessThanOrEqual(200);
  });

  it('a file’s short id reads as a number only when it is one', () => {
    expect(numberOfRef('f12')).toBe(12);
    expect(numberOfRef('F7')).toBe(7);
    expect(numberOfRef(5)).toBe(5);
    for (const bad of ['f0', 'f', '12a', 'f-1', 0, 1.5, null, undefined, 'f1234567890']) expect(numberOfRef(bad)).toBeNull();
  });

  it('a link is https, with no login, and only plain characters', () => {
    expect(linkOk(LINK)).toBe(true);
    for (const bad of ['http://a.test/x', 'https://a.test/x y', 'https://u:p@a.test/x', 'https://a.test/x`id`', 'https://a.test/$HOME', '', `https://a.test/${'x'.repeat(2100)}`, 5]) expect(linkOk(bad)).toBe(false);
  });
});

describe('the copy command (Opus read of #1094)', () => {
  it('writes a part file of its own and clears it however it ends, so two copies never share one', () => {
    const command = copyCommand('job-12', 'a.zip', LINK, 5);
    expect(command).toContain('p="$d/.part.$$"');
    expect(command).toContain("trap 'rm -f -- \"$p\"' EXIT HUP INT TERM");
    expect(command).not.toMatch(/\.part"/);
  });

  it('the python way refuses a redirect to anything but https', () => {
    const command = copyCommand('job-13', 'a.zip', LINK, 5);
    expect(command).toContain('class Https(urllib.request.HTTPRedirectHandler)');
    expect(command).toContain('if not newurl.startswith("https://"): sys.exit(1)');
    expect(command).toContain('build_opener(Https)');
    expect(spawnSync('sh', ['-n', '-c', command]).status).toBe(0);
  });

  it('the python way stops a slow download at its own deadline, however steadily it trickles', () => {
    const command = copyCommand('job-14', 'a.zip', LINK, 5);
    expect(command).toContain('time.monotonic()');
    const script = command.slice(command.indexOf("<<'PY'\n") + "<<'PY'\n".length, command.lastIndexOf('\nPY'));
    // a download that gives a few bytes every 50 ms and never ends
    const patch = [
      'import time, urllib.request',
      'class R:',
      '    def read(self, n):',
      '        time.sleep(0.05)',
      '        return b"x"',
      '    def __enter__(self): return self',
      '    def __exit__(self, *a): return False',
      'class O:',
      '    def open(self, url, timeout=None): return R()',
      'urllib.request.build_opener = lambda *a: O()',
    ].join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'slow-'));
    const started = Date.now();
    const done = spawnSync('python3', ['-I', '-c', `${patch}\n${script}`], { env: { P_URL: 'https://files.example.test/x', P_OUT: join(dir, 'out'), P_MAX: '1000000', P_DEADLINE: '0.4' }, timeout: 20_000 });
    expect(done.status).toBe(1);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('two copies of one file at the same moment each use their own part file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'two-'));
    const home = join(dir, 'home');
    mkdirSync(home);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // a curl that is slow and writes to the part file it is given
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\nsleep 0.3\nhead -c 5 /dev/zero > "$out"\n');
    chmodSync(join(bin, 'curl'), 0o755);
    const env = envOf(home, `${bin}:/usr/bin:/bin`);
    const results = ['a', 'b'].map(() => spawnSync('sh', ['-c', `(${copyCommand('job-14', 'a.zip', LINK, 5)}) & (${copyCommand('job-14', 'a.zip', LINK, 5)}) & wait`], { env, encoding: 'utf8' }));
    expect(results.every((r) => r.status === 0)).toBe(true);
    expect(readFileSync(join(home, 'Inputs', 'job-14', 'a.zip')).length).toBe(5);
    expect(existsSync(join(home, 'Inputs', 'job-14', '.part'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('a copy that fails leaves no part file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fail-'));
    const home = join(dir, 'home');
    mkdirSync(home);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\nhead -c 3 /dev/zero > "$out"\nexit 22\n');
    chmodSync(join(bin, 'curl'), 0o755);
    const result = spawnSync('sh', ['-c', copyCommand('job-15', 'a.zip', LINK, 5)], { env: envOf(home, `${bin}:/usr/bin:/bin`) });
    expect(result.status).toBe(4);
    expect(spawnSync('ls', ['-A', join(home, 'Inputs', 'job-15')], { encoding: 'utf8' }).stdout.trim()).toBe('');
    rmSync(dir, { recursive: true, force: true });
  });
});
