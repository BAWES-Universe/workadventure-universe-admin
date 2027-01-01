/**
 * A chat file on a Brick's computer for ONE job (file reading, step 5), against a real database and the pretend computer: which files may go (only the person's own, in their direct chat with this
 * Brick, still there, not too big), that the job is made WITH its file, that the copy is checked again at the moment of copying, that a copy that fails names the file and stops, that the link only ever
 * rides in the one command that fetches it, and that the copy is removed when the job ends. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-job-files-db.test.ts --runInBand
 */
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { controlInternals, finishJob, giveComputer, runnableJobs, startJob, startedJobFor } from '@/lib/computer';
import { bringJobFiles } from '@/lib/computer-broker';
import { jobsNow } from '@/lib/computer-jobs-now';
import { sweepLeftoverInputs, sweepStrayInputs } from '@/lib/computer-inputs';
import { FILES_LIST_COMMAND, parseFilesList } from '@/lib/computer-files';
import { HANDOFF_MAX_BYTES, checkFileById, checkFileByNumber, copyCommand, copiedPath, inputNameOf, linkOk, numberOfRef, removeCommand, arrivedCommand, removeOneCommand, strayListCommand, strayRemoveCommand, JOB_FOLDER_MARK, shownName } from '@/lib/computer-job-files';
import { POST } from '@/app/api/bots/[id]/computer-jobs/route';
import { POST as BRING } from '@/app/api/computer/jobs/[jobId]/bring/route';
import { POST as CONTROL } from '@/app/api/bots/[id]/computer-jobs/control/route';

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

/** Waits until the pretend computer has the copy command, or until the copy itself settles first (a read that failed before the command was sent): then that outcome is what the test sees, never a wait that does not end. */
async function untilReceived(copy: Promise<unknown>, copyReceived: Promise<void>): Promise<void> {
  const settledFirst = copy.then(() => {
    throw new Error('the copy finished before the computer was given its command');
  });
  // A copy that goes on after the command arrived settles later, and that is no failure of the wait
  settledFirst.catch(() => undefined);
  await Promise.race([copyReceived, settledFirst]);
}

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

    it('the limits that decide whether the file is still findable are read on the start transaction\'s own connection, never through the pool (CodeRabbit round 10)', async () => {
      const sara = await owner('limitsontx');
      const file = await fileOf(sara);
      // While a transaction's work runs, a read of the saved limits through the pool (another connection) is the mistake: it can wait for a connection the held ones never give back
      let inside = 0;
      const poolReadsInside: string[] = [];
      const original = prisma.$transaction.bind(prisma);
      const transaction = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options: unknown) => {
        if (typeof fn !== 'function') return original(fn as never, options as never);
        return original((async (tx: unknown) => {
          inside++;
          try {
            return await (fn as (tx: unknown) => Promise<unknown>)(tx);
          } finally {
            inside--;
          }
        }) as never, options as never);
      }) as never);
      const setting = prisma.appSetting.findUnique.bind(prisma.appSetting);
      const reads = jest.spyOn(prisma.appSetting, 'findUnique').mockImplementation(((args: never) => {
        if (inside > 0) poolReadsInside.push(JSON.stringify(args));
        return setting(args);
      }) as never);
      try {
        expect(await post(sara, { files: [{ ref: `f${file.number}` }] })).toMatchObject({ ok: true });
      } finally {
        reads.mockRestore();
        transaction.mockRestore();
      }
      expect(poolReadsInside).toEqual([]);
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

    it('a "try again" already carried on, asked with a new file, is answered by that job and says it does not have the file', async () => {
      const sara = await owner('nottaken');
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-nottaken' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      const tryAgain = async (files: Array<{ ref: number }>, attempt: string = key()) =>
        (await POST(
          new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs`, {
            method: 'POST',
            body: JSON.stringify({ userId: sara.uuid, title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, files }),
            headers: { 'content-type': 'application/json', 'x-computer-start-attempt': attempt, 'x-computer-continues': ended.job.id },
          }),
          { params: Promise.resolve({ id: sara.brickId }) },
        )).json();
      const taken = await fileOf(sara);
      const made = await tryAgain([{ ref: taken.number }]);
      expect(made).toMatchObject({ ok: true });
      expect(made).not.toHaveProperty('fileNotTaken');
      const later = await fileOf(sara);
      expect(await tryAgain([{ ref: later.number }])).toMatchObject({ ok: true, job: { id: made.job.id }, fileNotTaken: true });
      expect(await tryAgain([{ ref: taken.number }])).not.toHaveProperty('fileNotTaken');
      // the same request asked again under its own key (its answer was lost) still says so
      const own = key();
      expect(await tryAgain([{ ref: later.number }], own)).toMatchObject({ ok: true, job: { id: made.job.id }, fileNotTaken: true });
      expect(await tryAgain([{ ref: later.number }], own)).toMatchObject({ ok: true, job: { id: made.job.id }, fileNotTaken: true });
      expect(await prisma.computerJobInput.count({ where: { jobId: made.job.id, botFileId: later.id } })).toBe(0);
      // a file removed from the chat since: the job that holds it is not told as lacking it, and one it never had still is
      await prisma.botFile.delete({ where: { id: later.id } });
      expect(await tryAgain([{ ref: later.number }])).toMatchObject({ fileNotTaken: true });
      await prisma.botFile.delete({ where: { id: taken.id } });
      expect(await tryAgain([{ ref: taken.number }], own)).not.toHaveProperty('fileNotTaken');
      // both removed: the job's own is known by its short id, so the other is never mistaken for it (CodeRabbit on #1220)
      expect(await tryAgain([{ ref: later.number }])).toMatchObject({ fileNotTaken: true });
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

  describe('a file given to a job that is already going (with what they told it)', () => {
    const tell = async (sara: Owner, jobId: string, files: Array<{ ref: string | number }>) =>
      (await CONTROL(
        new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs/control`, {
          method: 'POST',
          body: JSON.stringify({ action: 'note', personId: sara.uuid, jobId, text: 'Use this song instead.', files }),
          headers: { 'content-type': 'application/json', 'x-computer-command': randomUUID() },
        }),
        { params: Promise.resolve({ id: sara.brickId }) },
      )).json();

    async function going(name: string) {
      const sara = await owner(name);
      const started = await post(sara, {});
      if (!started.ok) throw new Error(`the job did not start: ${JSON.stringify(started)}`);
      return { sara, jobId: started.job.id as string };
    }

    it('goes on the job’s own list with the words, and is copied like any other', async () => {
      const { sara, jobId } = await going('added');
      const file = await fileOf(sara, { name: 'song.mp3' });
      expect(await tell(sara, jobId, [{ ref: `f${file.number}` }])).toMatchObject({ ok: true });
      const asked = await bringJobFiles(jobId, {});
      expect(asked).toMatchObject({ ok: true, pending: [{ name: 'song.mp3', added: true }] });
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true, ready: [{ name: 'song.mp3', path: `Inputs/${jobId}/song.mp3` }] });
      expect(await prisma.computerJobNote.count({ where: { jobId } })).toBe(1);
    });

    it('that is not theirs to send keeps neither the file nor the words', async () => {
      const { sara, jobId } = await going('refused');
      const other = await owner('other');
      const theirs = await fileOf(other);
      const inGroup = await fileOf(sara, { chatKind: 'bubble' });
      expect(await tell(sara, jobId, [{ ref: 999_000_000 }])).toEqual({ ok: false, reason: 'file_gone' });
      expect(await tell(sara, jobId, [{ ref: inGroup.number }])).toEqual({ ok: false, reason: 'file_not_dm' });
      expect(theirs.botId).not.toBe(sara.brickId);
      expect(await prisma.computerJobInput.count({ where: { jobId } })).toBe(0);
      expect(await prisma.computerJobNote.count({ where: { jobId } })).toBe(0);
    });

    it('whose copy fails is told as added, and the job goes on: every later ask still names it as skipped, never as a failure of the job', async () => {
      const { sara, jobId } = await going('failed-added');
      const file = await fileOf(sara, { name: 'song.mp3' });
      await tell(sara, jobId, [{ ref: file.number }]);
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      expect(await bringJobFiles(jobId, { links: { [row.id]: 'http://not-https.example.test/x' } })).toEqual({ ok: false, reason: 'file_failed', file: 'song.mp3', why: 'link', added: true });
      // The answer above may have been lost: nothing is forgotten
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: true, ready: [], pending: [], copying: [], skipped: ['song.mp3'] });
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: true, ready: [], pending: [], copying: [], skipped: ['song.mp3'] });
      // Given again, it is tried again
      expect(await tell(sara, jobId, [{ ref: file.number }])).toMatchObject({ ok: true });
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, pending: [{ name: 'song.mp3' }] });
    });

    it('that is taken back after its copy stops the job on every ask, a lost answer included: its folder is gone', async () => {
      const { sara, jobId } = await going('taken-back');
      const first = await fileOf(sara, { name: 'notes.txt' });
      const second = await fileOf(sara, { name: 'song.mp3' });
      await tell(sara, jobId, [{ ref: first.number }]);
      await tell(sara, jobId, [{ ref: second.number }]);
      const rows = await prisma.computerJobInput.findMany({ where: { jobId } });
      expect(await bringJobFiles(jobId, { links: Object.fromEntries(rows.map((row) => [row.id, LINK])) })).toMatchObject({ ok: true, ready: [{}, {}] });
      await prisma.botFile.delete({ where: { id: second.id } });
      const gone = { ok: false, reason: 'file_failed', file: 'song.mp3', why: 'gone' };
      expect(await bringJobFiles(jobId, {})).toEqual(gone);
      // Asked again (the answer was lost): never `notes.txt` as ready, its folder went with the other
      expect(await bringJobFiles(jobId, {})).toEqual(gone);
      // the other one went with the folder, and says so; telling the job about the revoked file again does not put it back to be copied
      expect((await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, botFileId: first.id } })).state).toBe('removed');
      await prisma.computerJobInput.updateMany({ where: { jobId, state: 'failed' }, data: { copiedAt: new Date() } });
      const back = await fileOf(sara, { name: 'other.mp3' });
      await tell(sara, jobId, [{ ref: back.number }]);
      expect(await bringJobFiles(jobId, {})).toEqual(gone);
    });

    it('whose copy’s answer is lost is never written off while it may be on the computer: there, it is a copy; not yet, it stays claimed and is asked about later', async () => {
      const { sara, jobId } = await going('added-lost');
      await tell(sara, jobId, [{ ref: (await fileOf(sara, { name: 'song.mp3' })).number }]);
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      let there = 1;
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) throw new Error('connection lost');
        return command.includes('wc -c') ? { exitCode: there } : {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true, ready: [], copying: ['song.mp3'], copyingAdded: ['song.mp3'] });
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copying');
      there = 0;
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { copyingAt: new Date(Date.now() - 10 * 60_000) } });
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'song.mp3', added: true }] });
    });

    it('whose refusal is kept under its command: the same command without the file is another command, not a new note', async () => {
      const { sara, jobId } = await going('refused-kept');
      const command = randomUUID();
      const send = async (extra: Record<string, unknown>) =>
        (await CONTROL(
          new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs/control`, {
            method: 'POST',
            body: JSON.stringify({ action: 'note', personId: sara.uuid, jobId, text: 'Use this song instead.', ...extra }),
            headers: { 'content-type': 'application/json', 'x-computer-command': command },
          }),
          { params: Promise.resolve({ id: sara.brickId }) },
        )).json();
      for (const ref of ['f999999', 'song']) {
        expect(await send({ files: [{ ref }] })).toMatchObject({ ok: false });
      }
      expect(await send({ files: [{ ref: 'f999999' }] })).toEqual({ ok: false, reason: 'file_gone' });
      expect(await send({})).toEqual({ ok: false, reason: 'command_reused' });
      expect(await prisma.computerJobNote.count({ where: { jobId } })).toBe(0);
    });

    it('with the same name as one already there gets a name of its own, and keeps it', async () => {
      const { sara, jobId } = await going('same-name');
      const first = await fileOf(sara, { name: 'song.mp3' });
      const second = await fileOf(sara, { name: 'song.mp3' });
      await tell(sara, jobId, [{ ref: first.number }]);
      await tell(sara, jobId, [{ ref: second.number }]);
      const rows = await prisma.computerJobInput.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } });
      fake.commands.length = 0;
      // the second one's name on the job is its name on the computer, so a path is rebuilt from the name alone (an older server does the same)
      expect(rows.map((row) => row.name)).toEqual(['song.mp3', '(2) song.mp3']);
      const paths = [{ name: 'song.mp3', path: `Inputs/${jobId}/song.mp3` }, { name: '(2) song.mp3', path: `Inputs/${jobId}/(2) song.mp3` }];
      expect(await bringJobFiles(jobId, { links: Object.fromEntries(rows.map((row) => [row.id, LINK])) })).toMatchObject({ ok: true, ready: paths });
      expect(fake.commands.filter((entry) => entry.command.includes('--max-filesize')).map((entry) => /\nn='([^']*)'/.exec(entry.command)?.[1])).toEqual(['song.mp3', '(2) song.mp3']);
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: paths });
    });

    it('a few links at a time: a file with no link in this ask waits for the next one, and is not failed', async () => {
      const { sara, jobId } = await going('batches');
      for (const name of ['a.txt', 'b.txt']) await tell(sara, jobId, [{ ref: (await fileOf(sara, { name })).number }]);
      const [a, b] = await prisma.computerJobInput.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } });
      expect(await bringJobFiles(jobId, { links: { [a.id]: LINK } })).toMatchObject({ ok: true, ready: [{ name: 'a.txt' }], pending: [{ id: b.id, added: true }] });
      expect(await bringJobFiles(jobId, { links: { [b.id]: LINK } })).toMatchObject({ ok: true, ready: [{ name: 'a.txt' }, { name: 'b.txt' }], pending: [] });
    });

    it('being copied by another ask is named as added, so the runner does not end the job waiting for it', async () => {
      const { sara, jobId } = await going('under-way');
      await tell(sara, jobId, [{ ref: (await fileOf(sara, { name: 'song.mp3' })).number }]);
      await prisma.computerJobInput.updateMany({ where: { jobId }, data: { state: 'copying', copyingAt: new Date() } });
      // the file is not on the computer yet
      fake.execAnswer = async (command) => (command.includes('wc -c') && !command.includes('--max-filesize') ? { exitCode: 1 } : {});
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: true, ready: [], pending: [], copying: ['song.mp3'], copyingAdded: ['song.mp3'] });
    });

    it('a note sent again after its file was removed is still answered as kept', async () => {
      const { sara, jobId } = await going('note-again');
      const file = await fileOf(sara, { name: 'song.mp3' });
      const command = randomUUID();
      const send = async () =>
        (await CONTROL(
          new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs/control`, {
            method: 'POST',
            body: JSON.stringify({ action: 'note', personId: sara.uuid, jobId, text: 'Use this song instead.', files: [{ ref: file.number }] }),
            headers: { 'content-type': 'application/json', 'x-computer-command': command },
          }),
          { params: Promise.resolve({ id: sara.brickId }) },
        )).json();
      expect(await send()).toMatchObject({ ok: true, note: { seq: 1 } });
      await prisma.botFile.delete({ where: { id: file.id } });
      expect(await send()).toMatchObject({ ok: true, note: { seq: 1 } });
      expect(await prisma.computerJobNote.count({ where: { jobId } })).toBe(1);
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
    it('a start whose server limits cannot be read makes no job (the days a file stays findable are not guessed), and one that can be read goes on (Opus I2 on #1094)', async () => {
      const sara = await owner('limitsdown');
      const file = await fileOf(sara);
      const real = prisma.$transaction.bind(prisma) as (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => Promise<unknown>;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) =>
        typeof fn === 'function'
          ? real(
              (tx) =>
                (fn as (tx: unknown) => Promise<unknown>)(
                  new Proxy(tx as object, {
                    get: (target, prop) => {
                      if (prop === 'appSetting') return { findUnique: async () => { throw new Error('the settings did not answer'); } };
                      const value = (target as Record<string | symbol, unknown>)[prop];
                      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
                    },
                  })
                ),
              options
            )
          : real(fn as never, options)) as never);
      let outcome: unknown;
      try {
        outcome = await post(sara, { files: [{ ref: file.number }] }).catch((error: unknown) => ({ thrown: String(error) }));
      } finally {
        spy.mockRestore();
      }
      expect(outcome).not.toMatchObject({ ok: true });
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
      // the settings answer again: the same start goes on
      expect(await post(sara, { files: [{ ref: file.number }] })).toMatchObject({ ok: true });
    });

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
      // Twelve jobs end here, and each machine rest now holds for a moment so that no look can be running on another server
    }, 30_000);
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
        // while the copy runs, the file is not yet under its own name
        else if (command.includes('wc -c')) return { exitCode: 1 };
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
      // the computer says it is not there
      fake.execAnswer = async (command) => (command.includes('wc -c') && !command.includes('--max-filesize') ? { exitCode: 1 } : {});
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, copying: [], pending: [{ name: 'review-pack.zip' }] });
    });

    it('a copy whose answer was lost and that landed since is given at the next look, without waiting for its claim to grow old', async () => {
      const { jobId, row } = await brought('landed-soon');
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copying', copyingAt: new Date(), claimId: 'lost' } });
      let there = 1;
      fake.execAnswer = async (command) => (command.includes('wc -c') && !command.includes('--max-filesize') ? { exitCode: there } : {});
      // not there yet, and claimed a moment ago: it is left to its own request
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [], copying: ['review-pack.zip'] });
      there = 0;
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'review-pack.zip' }] });
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'copied', claimId: null });
    });

    it('a copy claimed long ago whose file did land is kept as copied, so it is checked and taken off like any other; with no answer it is asked about again', async () => {
      const { jobId, row } = await brought('landed');
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copying', copyingAt: new Date(Date.now() - 6 * 60_000) } });
      let said = 2;
      fake.execAnswer = async (command) => (command.includes('wc -c') && !command.includes('--max-filesize') ? { exitCode: said } : {});
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [], pending: [], copying: ['review-pack.zip'] });
      said = 0;
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'review-pack.zip' }], copying: [] });
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'copied', copiedAt: expect.any(Date) });
    });

    it('a claim the computer never gives an answer about is let go at twice the age of a lost one, and the file is asked for again', async () => {
      const { jobId, row } = await brought('noanswer');
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copying', copyingAt: new Date(Date.now() - 11 * 60_000), claimId: 'lost' } });
      fake.execAnswer = async (command) => (command.includes('wc -c') && !command.includes('--max-filesize') ? { exitCode: 2 } : {});
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, copying: [], pending: [{ name: 'review-pack.zip' }] });
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'pending', claimId: null });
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

    it('a copy found gone is marked failed BEFORE its folder is taken off, so a request about to give its path never sees it as good while it is removed (CodeRabbit round 10)', async () => {
      const { file, jobId, row } = await brought('failedfirst');
      await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      await prisma.botFile.delete({ where: { id: file.id } });
      let seen: string | null = null;
      fake.execAnswer = async (command) => {
        if (command === removeCommand(jobId)) seen = (await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state;
        return {};
      };
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why: 'gone' });
      expect(seen).toBe('failed');
    });

    it('the same for a file that is removed while its copy runs (found gone right after the copy) (CodeRabbit round 10)', async () => {
      const { file, jobId, row } = await brought('failedfirstcopy');
      let seen: string | null = null;
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) await prisma.botFile.delete({ where: { id: file.id } });
        if (command === removeCommand(jobId)) seen = (await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state;
        return {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why: 'gone' });
      expect(seen).toBe('failed');
    });

    it('a job that changes hands while its copy runs keeps its file and its copied row (the person took the computer): the next worker is told where the file is, and it is not removed', async () => {
      const { jobId, row } = await brought('hands');
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let received: () => void = () => undefined;
      const copyReceived = new Promise<void>((resolve) => (received = resolve));
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          received();
          await gate;
        }
        return {};
      };
      fake.commands.length = 0;
      const copy = bringJobFiles(jobId, { links: { [row.id]: LINK } });
      // the state changes only once the computer really has the copy command (never on a poll that may be too early)
      try {
        await untilReceived(copy, copyReceived);
        // the person takes the computer while it downloads
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', control: 'person' } });
      } finally {
        release();
      }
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
      let received: () => void = () => undefined;
      const copyReceived = new Promise<void>((resolve) => (received = resolve));
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          received();
          await gate;
        }
        return {};
      };
      fake.commands.length = 0;
      const copy = bringJobFiles(jobId, { links: { [row.id]: LINK } });
      // the state changes only once the computer really has the copy command (never on a poll that may be too early)
      try {
        await untilReceived(copy, copyReceived);
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'done' } });
      } finally {
        release();
      }
      expect(await copy).toEqual({ ok: false, reason: 'not_running' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('a copy whose answer is lost while the job ends is taken off the machine all the same, and stays on the sweep list (the command may still run after the removal)', async () => {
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
      // the job is over: the answer is that it is not running (never a copy that "failed" for a job nobody carries on), and the row is never `removed` here: the copy command may still run after the removal (nothing cancels it)
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'not_running' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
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

  describe('review fixes (CodeRabbit round 2 on #1094)', () => {
    async function brought(name: string) {
      const sara = await owner(name);
      const file = await fileOf(sara);
      const started = await post(sara, { files: [{ ref: file.number }] });
      if (!started.ok) throw new Error('the job did not start');
      const jobId = started.job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      return { sara, file, jobId, row };
    }

    it('a start that is answered by the job its key made never meets a file that was removed since', async () => {
      const sara = await owner('keyreplay');
      const file = await fileOf(sara);
      const startKey = key();
      const first = await post(sara, { files: [{ ref: file.number }] }, startKey);
      await prisma.botFile.delete({ where: { id: file.id } });
      const again = await post(sara, { files: [{ ref: file.number }] }, startKey);
      expect(again).toMatchObject({ ok: true, job: { id: first.job.id } });
    });

    it('a start that finds another start of the same key made its job while the file was looked at is answered by that job, not by a refusal', async () => {
      const sara = await owner('overlap');
      const startKey = key();
      let first: Awaited<ReturnType<typeof startJob>> | null = null;
      // the delivery that checks the file meets "gone" only after the other delivery made the job
      const answer = await startJob({
        botId: sara.brickId,
        personId: sara.id,
        title: 'Open it',
        origin: { kind: 'dm', ref: CHAT },
        startKey,
        fileCheck: async () => {
          first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT }, startKey });
          return { ok: false, reason: 'file_gone' };
        },
      });
      expect(first).toMatchObject({ ok: true });
      expect(answer).toMatchObject({ ok: true, job: { id: (first as unknown as { job: { id: string } }).job.id } });
    });

    it('a start that carries on an ended job is answered by the continuation another ask made while its file was looked at, not by the refusal (CodeRabbit round 3)', async () => {
      const sara = await owner('carryoverlap');
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-carry' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      let other: Awaited<ReturnType<typeof startJob>> | null = null;
      const answer = await startJob({
        botId: sara.brickId,
        personId: sara.id,
        title: 'Open it again',
        origin: { kind: 'dm', ref: CHAT },
        continuesJobId: ended.job.id,
        // the second ask of the same continuation made its job, and the file was removed before this look
        fileCheck: async () => {
          other = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id });
          return { ok: false, reason: 'file_gone' };
        },
      });
      expect(other).toMatchObject({ ok: true });
      expect(answer).toMatchObject({ ok: true, job: { id: (other as unknown as { job: { id: string } }).job.id } });
      expect(await prisma.computerJob.count({ where: { continuesJobId: ended.job.id } })).toBe(1);
    });

    it('a "try again" with no key of its own whose file was removed while the job was made is answered by the successor another ask made meanwhile, not by file_gone (CodeRabbit round 7)', async () => {
      const sara = await owner('carrygone');
      const file = await fileOf(sara);
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-gone' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      let other: Awaited<ReturnType<typeof startJob>> | null = null;
      const original = prisma.$transaction.bind(prisma);
      let fired = false;
      // right before this ask's job is made (the transaction that holds the file rows), the first ask of the same "try again" made the successor, and the person removed the file
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options: unknown) => {
        if (!fired && typeof fn === 'function' && String(fn).includes('filesStillThere')) {
          fired = true;
          return (async () => {
            other = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id });
            await prisma.botFile.delete({ where: { id: file.id } });
            return original(fn as never, options as never);
          })();
        }
        return original(fn as never, options as never);
      }) as never);
      let answer;
      try {
        answer = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id, files: [{ id: file.id, name: file.name, bytes: Number(file.sizeBytes) }] });
      } finally {
        spy.mockRestore();
      }
      expect(other).toMatchObject({ ok: true });
      expect(answer).toMatchObject({ ok: true, job: { id: (other as unknown as { job: { id: string } }).job.id } });
      expect(await prisma.computerJob.count({ where: { continuesJobId: ended.job.id } })).toBe(1);
    });

    it('a successor that is the answer is kept on the start key too, so a lost reply finds it by the key (CodeRabbit round 10)', async () => {
      const sara = await owner('carrykey');
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-key' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id });
      if (!first.ok) throw new Error('the carry-on did not start');
      const startKey = key();
      // another ask of the same carry-on, under its own key: answered by the successor that exists
      const second = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id, startKey });
      expect(second).toMatchObject({ ok: true, job: { id: first.job.id } });
      // the reply was lost: the key's own look finds the job it was answered with
      expect(await startedJobFor(sara.brickId, sara.id, startKey)).toMatchObject({ id: first.job.id });
      expect(await prisma.computerJob.count({ where: { continuesJobId: ended.job.id } })).toBe(1);
    });

    it('a file that is gone still refuses a start that would make a job', async () => {
      const sara = await owner('stillrefuses');
      expect(await post(sara, { files: [{ ref: 'f99999' }] })).toEqual({ ok: false, reason: 'file_gone' });
      expect(await prisma.computerJob.count({ where: { personId: sara.id } })).toBe(0);
    });

    /** Between this ask's read of the row and its next step (it looks at the chat file), the file is put back under another name. */
    async function renamedMidAsk<T>(rowId: string, data: { name: string; state: string }, ask: () => Promise<T>): Promise<T> {
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest.spyOn(prisma.botFile, 'findUnique').mockImplementationOnce(((args: never) =>
        prisma.computerJobInput.update({ where: { id: rowId }, data }).then(() => original(args))) as never);
      try {
        return await ask();
      } finally {
        spy.mockRestore();
      }
    }

    it('an ask that read a file before it was put back under a new name copies nothing to the old path; the next ask copies the new one', async () => {
      const { jobId, row } = await brought('renamedcopy');
      fake.commands.length = 0;
      const answer = await renamedMidAsk(row.id, { name: '(2) review-pack.zip', state: 'pending' }, () => bringJobFiles(jobId, { links: { [row.id]: LINK } }));
      expect(answer).toMatchObject({ ok: true, ready: [], copying: ['review-pack.zip'] });
      expect(fake.commands.some((entry) => entry.command.includes('--max-filesize'))).toBe(false);
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true, ready: [{ name: '(2) review-pack.zip' }] });
    });

    it('...and one that read it as copied gives no path for the old name', async () => {
      const { jobId, row } = await brought('renamedready');
      await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      const answer = await renamedMidAsk(row.id, { name: '(2) review-pack.zip', state: 'copied' }, () => bringJobFiles(jobId, {}));
      expect(answer).toEqual({ ok: false, reason: 'not_running' });
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: '(2) review-pack.zip' }] });
    });

    it('a bad link never fails a copy another request has begun: the row stays copying, and the ask is told so', async () => {
      const { jobId, row } = await brought('badlink');
      // both requests read the row as pending; the other one claims it while this one looks at the chat file
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest.spyOn(prisma.botFile, 'findUnique').mockImplementationOnce(((args: never) =>
        prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copying', copyingAt: new Date(), claimId: 'other-claim' } }).then(() => original(args))) as never);
      try {
        expect(await bringJobFiles(jobId, { links: { [row.id]: 'http://bad.example.test/x' } })).toMatchObject({ ok: true, ready: [], copying: ['review-pack.zip'] });
      } finally {
        spy.mockRestore();
      }
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'copying', claimId: 'other-claim' });
      // a row that is still pending IS failed by a bad link, as before
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'pending', copyingAt: null, claimId: null } });
      expect(await bringJobFiles(jobId, { links: { [row.id]: 'http://bad.example.test/x' } })).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why: 'link' });
    });

    it('a request that lost its claim (it was slow to come back) records nothing and removes nothing while the job is live', async () => {
      const { jobId, row } = await brought('lostclaim');
      fake.execAnswer = async (command) => {
        // while this request's download ran its claim went stale and another request took the file
        if (command.includes('--max-filesize')) await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copying', copyingAt: new Date(), claimId: 'second-request' } });
        return {};
      };
      fake.commands.length = 0;
      const answer = await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect(answer).toMatchObject({ ok: true, ready: [], copying: ['review-pack.zip'] });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(false);
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'copying', claimId: 'second-request' });
    });

    it('a copy whose reply was lost after the job ended, and whose removal fails, stays on the list for the next sweep (never `removed`)', async () => {
      const { jobId, row } = await brought('lostreply');
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          // the job's end marked the row removed, then the reply of the copy was lost
          await finishJob(jobId, 'failed');
          await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'removed' } });
          throw new Error('the connection dropped');
        }
        // the machine cannot take the folder off
        return command === removeCommand(jobId) ? { exitCode: 3 } : {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'not_running' });
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'copied', claimId: null });
      // and when the removal works, the row still stays on the list: the lost copy may land after it (a later sweep takes it, and says removed)
      const second = await brought('lostreply2');
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          await finishJob(second.jobId, 'failed');
          throw new Error('the connection dropped');
        }
        return {};
      };
      expect(await bringJobFiles(second.jobId, { links: { [second.row.id]: LINK } })).toMatchObject({ ok: false, reason: 'not_running' });
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: second.row.id } })).state).toBe('copied');
      // the sweep of a later job's end takes it, and says removed
      const bot = await prisma.computerJob.findUniqueOrThrow({ where: { id: second.jobId }, select: { botId: true } });
      expect(await sweepLeftoverInputs(bot.botId, { exec: async () => ({ exitCode: 0 }) }, 'ref', 'other-job')).toBe(false);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: second.row.id } })).state).toBe('removed');
    });

    it('the list a runner reads names every file the job was started with that is not taken off: a copy under way and a failed one too', async () => {
      const { jobId, row } = await brought('runnerlist');
      const names = async () => (await runnableJobs(200)).find((job) => job.jobId === jobId)?.files;
      expect(await names()).toEqual(['review-pack.zip']);
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copying', copyingAt: new Date(), claimId: 'x' } });
      expect(await names()).toEqual(['review-pack.zip']);
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'failed', failWhy: 'machine', claimId: null, copyingAt: null } });
      expect(await names()).toEqual(['review-pack.zip']);
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'removed' } });
      expect(await names()).toEqual([]);
    });

    it('a file past the days the chat keeps files findable is gone for the handoff too, even before the pruning removed its row', async () => {
      const sara = await owner('retention');
      const file = await fileOf(sara);
      await prisma.botFile.update({ where: { id: file.id }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });
      const limits = { text: 2_000_000, findable: 30, guestDays: 1, zipTotalMb: 50, zipFileMb: 5, drive: 0 };
      expect(await checkFileByNumber(sara.brickId, sara.id, file.number, new Date(), limits)).toEqual({ ok: false, reason: 'file_gone' });
      expect(await checkFileById(sara.brickId, sara.id, file.id, new Date(), limits)).toEqual({ ok: false, reason: 'file_gone' });
      // a fresh file passes the same checks, and so does an old one when the days are not limited
      expect(await checkFileByNumber(sara.brickId, sara.id, file.number, new Date(), { ...limits, findable: 0 })).toMatchObject({ ok: true });
      await prisma.botFile.update({ where: { id: file.id }, data: { createdAt: new Date() } });
      expect(await checkFileById(sara.brickId, sara.id, file.id, new Date(), limits)).toMatchObject({ ok: true });
      // the days the super admin saved are the ones read when none are passed
      await prisma.appSetting.upsert({ where: { key: 'bot-limits' }, create: { key: 'bot-limits', value: { files: { findable: 30 } } }, update: { value: { files: { findable: 30 } } } });
      try {
        await prisma.botFile.update({ where: { id: file.id }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });
        expect(await checkFileByNumber(sara.brickId, sara.id, file.number)).toEqual({ ok: false, reason: 'file_gone' });
      } finally {
        await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
      }
    });

    it('a refusal that lost its race to the job this key made is answered by that job, and with nothing to read, by a retryable answer (never the local refusal)', async () => {
      const sara = await owner('refusalrace');
      const startKey = key();
      let made: Awaited<ReturnType<typeof startJob>> | null = null;
      const original = prisma.computerStartAttempt.updateMany.bind(prisma.computerStartAttempt);
      const spy = jest.spyOn(prisma.computerStartAttempt, 'updateMany').mockImplementation(((args: { data?: { state?: string } }) => {
        if (args?.data?.state !== 'refused' || made) return original(args as never);
        // another delivery of the key made its job, and the key's attempt row is not there to read any more
        return startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT }, startKey })
          .then(async (job) => {
            made = job;
            await prisma.computerStartAttempt.deleteMany({ where: { botId: sara.brickId, personId: sara.id, startKey } });
            return original(args as never);
          });
      }) as never);
      let answer;
      try {
        answer = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT }, startKey, acks: true, fileCheck: async () => ({ ok: false, reason: 'file_gone' }) });
      } finally {
        spy.mockRestore();
      }
      expect(made).toMatchObject({ ok: true });
      expect(answer).toMatchObject({ ok: true, job: { id: (made as unknown as { job: { id: string } }).job.id } });
    });

    it('a late copy whose removal fails stays on the list for the next sweep, and is still answered not_running', async () => {
      const { jobId, row } = await brought('lateremove');
      let landed = false;
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          await finishJob(jobId, 'failed');
          landed = true;
          return {};
        }
        // the machine cannot take the folder off after the copy landed
        return command === removeCommand(jobId) && landed ? { exitCode: 3 } : {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'not_running' });
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      // the next job's end takes it, and says removed
      landed = false;
      const next = await startJob({ botId: row.jobId ? (await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).botId : '', personId: (await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } })).personId, title: 'Next' });
      if (!next.ok) throw new Error('the next job did not start');
      await finishJob(next.job.id, 'done');
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('a copy that answered ready is looked at again after the files are checked: a job that ended meanwhile gets no path that is gone', async () => {
      const { jobId, row } = await brought('replayend');
      await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      // the job ends while the chat file is being looked at (its end removes the folder and marks the row)
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest.spyOn(prisma.botFile, 'findUnique').mockImplementationOnce(((args: never) => finishJob(jobId, 'done').then(() => original(args))) as never);
      try {
        expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: false, reason: expect.stringMatching(/not_running|not_live|ended|not_found/) });
      } finally {
        spy.mockRestore();
      }
    });

    it('a take-over and a hand back while the files of an already copied job are looked at is no path for this ask, and the copy stays (CodeRabbit round 12)', async () => {
      const { jobId, row } = await brought('replayhands');
      await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest
        .spyOn(prisma.botFile, 'findUnique')
        .mockImplementationOnce(((args: never) => prisma.computerJob.update({ where: { id: jobId }, data: { controlGeneration: { increment: 1 } } }).then(() => original(args))) as never);
      try {
        expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'not_running' });
      } finally {
        spy.mockRestore();
      }
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
    });

    it('a copy another request made is no path for an ask that began before a take-over and a hand back, even when its own link is bad (CodeRabbit round 12)', async () => {
      const { jobId, row } = await brought('standinghands');
      // while this ask looks at the file, another request copies it, and the person takes the computer and gives it back
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest.spyOn(prisma.botFile, 'findUnique').mockImplementationOnce(((args: never) =>
        prisma.computerJobInput
          .update({ where: { id: row.id }, data: { state: 'copied', copiedAt: new Date() } })
          .then(() => prisma.computerJob.update({ where: { id: jobId }, data: { controlGeneration: { increment: 1 } } }))
          .then(() => original(args))) as never);
      try {
        expect(await bringJobFiles(jobId, { links: { [row.id]: 'not a link' } })).toEqual({ ok: false, reason: 'not_running' });
      } finally {
        spy.mockRestore();
      }
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      // a fresh ask is given the path
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: row.name }] });
    });

    it('a finish the runner commits to after the job was looked at gives no path, and a take-over that began after it gives none either (CodeRabbit round 13)', async () => {
      for (const [name, change, answer] of [
        ['finishing', (jobId: string) => prisma.computerFinishIntent.create({ data: { jobId, outcome: 'done' } }), 'finish_pending'],
        ['fencing', (jobId: string, botId: string) => prisma.brickComputer.update({ where: { botId }, data: { controlState: 'fencing' } }), 'person_has_it'],
      ] as const) {
        const { sara, jobId, row } = await brought(`last${name}`);
        await bringJobFiles(jobId, { links: { [row.id]: LINK } });
        expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
        // while the chat file is looked at, nothing has changed; the change comes right after the job's own look, in the statement's turn
        const original = prisma.$queryRaw.bind(prisma);
        let armed = false;
        const originalFile = prisma.botFile.findUnique.bind(prisma.botFile);
        const file = jest.spyOn(prisma.botFile, 'findUnique').mockImplementationOnce(((args: never) => {
          armed = true;
          return originalFile(args);
        }) as never);
        const raw = jest.spyOn(prisma, '$queryRaw').mockImplementation(((...args: unknown[]) => {
          if (!armed) return (original as (...a: unknown[]) => unknown)(...args);
          armed = false;
          return change(jobId, sara.brickId).then(() => (original as (...a: unknown[]) => unknown)(...args));
        }) as never);
        try {
          expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: answer });
        } finally {
          raw.mockRestore();
          file.mockRestore();
        }
        expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      }
    });

    it('a copy another request made is checked against the chat file again before it is given: a file removed since is not handed out (CodeRabbit round 13)', async () => {
      const { jobId, row, file } = await brought('standinggone');
      // the first look at the file passes; another request copies it meanwhile (and the person's own link here is bad); the file is removed before this ask looks again
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest.spyOn(prisma.botFile, 'findUnique');
      spy.mockImplementationOnce(((args: never) =>
        original(args).then(async (found) => {
          await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'copied', copiedAt: new Date() } });
          return found;
        })) as never);
      spy.mockImplementationOnce(((args: never) => prisma.botFile.delete({ where: { id: file.id } }).then(() => original(args))) as never);
      try {
        expect(await bringJobFiles(jobId, { links: { [row.id]: 'not a link' } })).toMatchObject({ ok: false, reason: 'file_failed', file: row.name, why: 'gone' });
      } finally {
        spy.mockRestore();
      }
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('failed');
    });

    it('an end that reads a job before it pauses ends it from the pause count it really has: its copy is taken off (CodeRabbit round 13)', async () => {
      const sara = await owner('stalepauses');
      const made = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Paused job' });
      if (!made.ok) throw new Error('did not start');
      const row = await prisma.computerJobInput.create({ data: { jobId: made.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
      await prisma.computerJob.update({ where: { id: made.job.id }, data: { status: 'queued', pauses: 1 } });
      // the end read the job as it was before the pause (none yet), the job paused and came back to the values that read had: the write must not land on that old count
      const original = prisma.computerJob.findUnique.bind(prisma.computerJob);
      let stale = true;
      const spy = jest.spyOn(prisma.computerJob, 'findUnique').mockImplementation(((args: { where?: { id?: string }; select?: unknown }) =>
        original(args as never).then((found) => {
          if (stale && found && args.where?.id === made.job.id && !args.select) {
            stale = false;
            return { ...found, pauses: 0 };
          }
          return found;
        })) as never);
      fake.commands.length = 0;
      try {
        await controlInternals.endByPerson(made.job.id, new Date(), { advance: false, only: 'queued' });
      } finally {
        spy.mockRestore();
      }
      expect(fake.commands.some((entry) => entry.command === removeCommand(made.job.id))).toBe(true);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('a failed cleanup of the job that ends never keeps the older leftovers from being taken', async () => {
      const sara = await owner('throws');
      const old = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Old job' });
      if (!old.ok) throw new Error('did not start');
      const oldRow = await prisma.computerJobInput.create({ data: { jobId: old.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
      fake.failExec = true;
      await finishJob(old.job.id, 'done');
      fake.failExec = false;
      const current = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Current job' });
      if (!current.ok) throw new Error('did not start');
      const currentRow = await prisma.computerJobInput.create({ data: { jobId: current.job.id, botFileId: randomUUID(), name: 'b.zip', bytes: 5, state: 'copied' } });
      // the machine rejects the removal of the job that ends, and answers the older one
      fake.execAnswer = (command) => {
        if (command === removeCommand(current.job.id)) throw new Error('the machine did not answer');
        return {};
      };
      await finishJob(current.job.id, 'done');
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: oldRow.id } })).state).toBe('removed');
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: currentRow.id } })).state).toBe('copied');
    });

    it('the sweep stops when its time is up and keeps what is not tried (the end of a job never waits for a backlog)', async () => {
      const sara = await owner('budget');
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const made = await startJob({ botId: sara.brickId, personId: sara.id, title: `Old job ${i}` });
        if (!made.ok) throw new Error('did not start');
        await prisma.computerJobInput.create({ data: { jobId: made.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
        fake.failExec = true;
        await finishJob(made.job.id, 'done');
        fake.failExec = false;
        ids.push(made.job.id);
      }
      let now = 0;
      const asked: Array<number | undefined> = [];
      const provider = {
        exec: async (_ref: string, _command: string, options?: { timeoutMs?: number }) => {
          asked.push(options?.timeoutMs);
          now += 8_000;
          return { exitCode: 0 };
        },
      };
      const incomplete = await sweepLeftoverInputs(sara.brickId, provider, 'ref', 'none', 10_000, () => now);
      expect(incomplete).toBe(true);
      // two removals fit in ten seconds (the second with only the time that was left), the third was never asked
      expect(asked).toEqual([10_000, 2_000]);
      const states = await prisma.computerJobInput.findMany({ where: { jobId: { in: ids } }, select: { state: true } });
      // the second removal answered after the time was up: its row is not written (the next run finds the folder gone and says so)
      expect(states.filter((entry) => entry.state === 'removed')).toHaveLength(1);
      expect(states.filter((entry) => entry.state === 'copied')).toHaveLength(2);
    });

    it('a database that does not answer holds the sweep only as long as its budget: a page read that stalls, a state write that stalls (CodeRabbit round 12)', async () => {
      const sara = await owner('stalleddb');
      const made = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Old job' });
      if (!made.ok) throw new Error('did not start');
      const row = await prisma.computerJobInput.create({ data: { jobId: made.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
      fake.failExec = true;
      await finishJob(made.job.id, 'done');
      fake.failExec = false;
      const exec = jest.fn(async () => ({ exitCode: 0 }));
      // the page read never answers: the sweep gives up with the time, removes nothing, and says it is not clean
      const read = jest.spyOn(prisma.computerJobInput, 'findMany').mockImplementationOnce((() => new Promise(() => undefined)) as never);
      const started = Date.now();
      expect(await sweepLeftoverInputs(sara.brickId, { exec }, 'ref', 'none', 300)).toBe(true);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(exec).not.toHaveBeenCalled();
      read.mockRestore();
      // the folder is removed but the write of "removed" never answers: not clean, the row stays to be tried again, and nobody waits for it
      const write = jest.spyOn(prisma.computerJobInput, 'updateMany').mockImplementationOnce((() => new Promise(() => undefined)) as never);
      const again = Date.now();
      expect(await sweepLeftoverInputs(sara.brickId, { exec }, 'ref', 'none', 300)).toBe(true);
      expect(Date.now() - again).toBeLessThan(1_500);
      expect(exec).toHaveBeenCalledTimes(1);
      write.mockRestore();
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
      // the next run finds nothing to remove and says so
      expect(await sweepLeftoverInputs(sara.brickId, { exec }, 'ref', 'none', 5_000)).toBe(false);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
    });

    it('an empty page that came back after the time was up is no clean answer (CodeRabbit round 12)', async () => {
      const sara = await owner('latepage');
      let now = 0;
      const original = prisma.computerJobInput.findMany.bind(prisma.computerJobInput);
      const read = jest.spyOn(prisma.computerJobInput, 'findMany').mockImplementationOnce(((args: never) => original(args).then((rows) => { now += 20_000; return rows; })) as never);
      try {
        expect(await sweepLeftoverInputs(sara.brickId, { exec: async () => ({ exitCode: 0 }) }, 'ref', 'none', 10_000, () => now)).toBe(true);
      } finally {
        read.mockRestore();
      }
      // in time, nothing left is clean
      expect(await sweepLeftoverInputs(sara.brickId, { exec: async () => ({ exitCode: 0 }) }, 'ref', 'none', 10_000)).toBe(false);
    });

    it('a job that was paused and is still in line has its copy taken off when the person stops it (CodeRabbit round 12)', async () => {
      const sara = await owner('pausedstop');
      const made = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Paused job' });
      if (!made.ok) throw new Error('did not start');
      const row = await prisma.computerJobInput.create({ data: { jobId: made.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
      // paused: it left the machine's turn and is in line again, its copy still on the computer
      await prisma.computerJob.update({ where: { id: made.job.id }, data: { status: 'queued', pauses: 1 } });
      fake.commands.length = 0;
      await controlInternals.endByPerson(made.job.id, new Date(), { advance: false, only: 'queued' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(made.job.id))).toBe(true);
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('removed');
      // a job in line that was never paused had no copy and asks for no removal
      const never = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Never paused' });
      if (!never.ok) throw new Error('did not start');
      await prisma.computerJob.update({ where: { id: never.job.id }, data: { status: 'queued' } });
      fake.commands.length = 0;
      await controlInternals.endByPerson(never.job.id, new Date(), { advance: false, only: 'queued' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(never.job.id))).toBe(false);
    });

    it('a removal is given no more than the time that is left of the sweep, and no database step begins once none is left (CodeRabbit round 13)', async () => {
      const sara = await owner('lefttime');
      for (let i = 0; i < 2; i++) {
        const made = await startJob({ botId: sara.brickId, personId: sara.id, title: `Old job ${i}` });
        if (!made.ok) throw new Error('did not start');
        await prisma.computerJobInput.create({ data: { jobId: made.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
        fake.failExec = true;
        await finishJob(made.job.id, 'done');
        fake.failExec = false;
      }
      let now = 0;
      const asked: Array<number | undefined> = [];
      const provider = {
        exec: async (_ref: string, _command: string, options?: { timeoutMs?: number }) => {
          asked.push(options?.timeoutMs);
          now += asked.length === 1 ? 9_900 : 100;
          return { exitCode: 0 };
        },
      };
      expect(await sweepLeftoverInputs(sara.brickId, provider, 'ref', 'none', 10_000, () => now)).toBe(true);
      // the second removal had a tenth of a second left, and was given that (never a second)
      expect(asked).toEqual([10_000, 100]);
      // the last removal used all the time: no page is read and no last look is begun after it
      now = 0;
      const pages = jest.spyOn(prisma.computerJobInput, 'findMany');
      const last = jest.spyOn(prisma.computerJobInput, 'findFirst');
      try {
        const spent = { exec: async () => ((now += 10_000), { exitCode: 0 }) };
        expect(await sweepLeftoverInputs(sara.brickId, spent, 'ref', 'none', 10_000, () => now)).toBe(true);
        expect(pages).toHaveBeenCalledTimes(1);
        expect(last).not.toHaveBeenCalled();
      } finally {
        pages.mockRestore();
        last.mockRestore();
      }
    });

    it('a backlog that is exactly the pages taken is clean: only a job still waiting makes it incomplete', async () => {
      const sara = await owner('lastpage');
      const ids: string[] = [];
      for (let i = 0; i < 51; i++) {
        const made = await startJob({ botId: sara.brickId, personId: sara.id, title: `Old job ${i}` });
        if (!made.ok) throw new Error('did not start');
        await prisma.computerJobInput.create({ data: { jobId: made.job.id, botFileId: randomUUID(), name: 'a.zip', bytes: 5, state: 'copied' } });
        fake.failExec = true;
        await finishJob(made.job.id, 'done');
        fake.failExec = false;
        ids.push(made.job.id);
      }
      const provider = { exec: async () => ({ exitCode: 0 }) };
      // 51 waiting, 50 taken: one is still left
      expect(await sweepLeftoverInputs(sara.brickId, provider, 'ref', 'none', 600_000)).toBe(true);
      expect(await prisma.computerJobInput.count({ where: { jobId: { in: ids }, state: 'copied' } })).toBe(1);
      // the last one is taken: nothing waits, nothing is said
      expect(await sweepLeftoverInputs(sara.brickId, provider, 'ref', 'none', 600_000)).toBe(false);
      // exactly the 50 pages' worth: all taken, so clean (the page limit itself is not a failure)
      await prisma.computerJobInput.updateMany({ where: { jobId: { in: ids.slice(0, 50) } }, data: { state: 'copied' } });
      expect(await sweepLeftoverInputs(sara.brickId, provider, 'ref', 'none', 600_000)).toBe(false);
      expect(await prisma.computerJobInput.count({ where: { jobId: { in: ids }, state: 'copied' } })).toBe(0);
    }, 120_000);
  });

  describe('review fixes (CodeRabbit on #1095)', () => {
    async function brought(name: string, extra: Record<string, unknown> = {}) {
      const sara = await owner(name);
      const file = await fileOf(sara, extra);
      const started = await post(sara, { files: [{ ref: file.number }] });
      if (!started.ok) throw new Error('the job did not start');
      const jobId = started.job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      return { sara, file, jobId, row };
    }
    const refused = async (name: string, make: (sara: Owner) => Promise<{ ref: string | number }>, reason: string) => {
      const sara = await owner(name);
      const { ref } = await make(sara);
      expect(await post(sara, { files: [{ ref }] })).toEqual({ ok: false, reason });
      expect(await prisma.computerJob.count({ where: { personId: sara.id } })).toBe(0);
    };
    const stateOf = async (id: string) => (await prisma.computerJobInput.findUniqueOrThrow({ where: { id } })).state;

    it('limits that cannot be read decide nothing about a chat file: no path is given, nothing is removed, the copy stays and a later ask works (Opus delta on round 14)', async () => {
      for (const [name, standing] of [
        ['limitsstanding', true],
        ['limitsfresh', false],
      ] as const) {
        const { jobId, row } = await brought(name);
        if (standing) {
          await bringJobFiles(jobId, { links: { [row.id]: LINK } });
          expect(await stateOf(row.id)).toBe('copied');
        }
        fake.commands.length = 0;
        const reads = jest.spyOn(prisma.appSetting, 'findUnique').mockRejectedValue(new Error('the settings did not answer'));
        try {
          await expect(bringJobFiles(jobId, standing ? {} : { links: { [row.id]: LINK } })).rejects.toThrow('the settings did not answer');
        } finally {
          reads.mockRestore();
        }
        // nothing ran on the computer (no copy, no removal), and the row is not marked failed
        expect(fake.commands).toEqual([]);
        expect(await stateOf(row.id)).not.toBe('failed');
        expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true, ready: [{ name: row.name }] });
      }
    });

    it('the last looks that gate a path read the chat file too: a file removed after the file\'s own look is not handed out, for a copy that was there and for one just made (CodeRabbit round 14)', async () => {
      for (const [name, standing] of [
        ['snapstanding', true],
        ['snapfresh', false],
      ] as const) {
        const { jobId, row, file } = await brought(name);
        if (standing) {
          await bringJobFiles(jobId, { links: { [row.id]: LINK } });
          expect(await stateOf(row.id)).toBe('copied');
        }
        // the file is removed right before the statement that reads the copy next to its file
        const original = prisma.$queryRaw.bind(prisma);
        let removed = false;
        const raw = jest.spyOn(prisma, '$queryRaw').mockImplementation(((...args: unknown[]) => {
          const text = String((args[0] as { sql?: string })?.sql ?? (args[0] as { join?: (s: string) => string })?.join?.('') ?? '');
          if (!removed && text.includes('"bot_files" bf')) {
            removed = true;
            return prisma.botFile.delete({ where: { id: file.id } }).then(() => (original as (...a: unknown[]) => unknown)(...args));
          }
          return (original as (...a: unknown[]) => unknown)(...args);
        }) as never);
        try {
          expect(await bringJobFiles(jobId, standing ? {} : { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed', file: row.name, why: 'gone' });
        } finally {
          raw.mockRestore();
        }
        expect(removed).toBe(true);
        expect(await stateOf(row.id)).toBe('failed');
      }
    });

    it('a copy the take-over fence ended is no failure of the file: the row goes back to pending, and the same job copies it when Brick holds the keyboard again', async () => {
      const { jobId, row } = await brought('fenced');
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let received: () => void = () => undefined;
      const copyReceived = new Promise<void>((resolve) => (received = resolve));
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          received();
          await gate;
          // the fence ended the shell of the copy (a signal): a non-zero exit
          return { exitCode: 143 };
        }
        return {};
      };
      const copy = bringJobFiles(jobId, { links: { [row.id]: LINK } });
      try {
        // the takeover happens only once the computer really has the copy command
        await untilReceived(copy, copyReceived);
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', control: 'person' } });
      } finally {
        release();
      }
      expect(await copy).toEqual({ ok: false, reason: 'person_has_it' });
      expect(await stateOf(row.id)).toBe('pending');
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ failWhy: null, claimId: null, copyingAt: null });
      // Brick has the keyboard again: the same file is copied, and no failure was ever said
      await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'running', control: 'brick' } });
      fake.execAnswer = () => ({});
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true, ready: [{ name: 'review-pack.zip' }] });
      expect(await stateOf(row.id)).toBe('copied');
    });

    it('the same when the answer of the copy is lost (the fence took the connection): pending again, never failed', async () => {
      const { jobId, row } = await brought('fencedlost');
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let received: () => void = () => undefined;
      const copyReceived = new Promise<void>((resolve) => (received = resolve));
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          received();
          await gate;
          throw new Error('the connection was cut');
        }
        return {};
      };
      const copy = bringJobFiles(jobId, { links: { [row.id]: LINK } });
      try {
        await untilReceived(copy, copyReceived);
        await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', control: 'person' } });
      } finally {
        release();
      }
      expect(await copy).toEqual({ ok: false, reason: 'person_has_it' });
      expect(await stateOf(row.id)).toBe('pending');
    });

    it('a copy that fails while Brick still holds the keyboard is still a failure of the file (nothing changed hands)', async () => {
      const { jobId, row } = await brought('plainfail');
      fake.execAnswer = (command) => (command.includes('--max-filesize') ? { exitCode: 4 } : {});
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed', why: 'download' });
      expect(await stateOf(row.id)).toBe('failed');
    });

    it('the person takes the computer after the file was claimed and before its command is sent: nothing is sent, and the row is pending again', async () => {
      const { jobId, row } = await brought('latedispatch');
      const original = prisma.computerJobInput.updateMany.bind(prisma.computerJobInput);
      let flipped = false;
      const spy = jest.spyOn(prisma.computerJobInput, 'updateMany').mockImplementation(((args: { data?: { state?: string } }) => {
        const run = original(args as never);
        if (!flipped && args?.data?.state === 'copying') {
          flipped = true;
          return run.then(async (answer) => {
            await prisma.computerJob.update({ where: { id: jobId }, data: { status: 'waiting', control: 'person' } });
            return answer;
          });
        }
        return run;
      }) as never);
      fake.commands.length = 0;
      try {
        expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'person_has_it' });
      } finally {
        spy.mockRestore();
      }
      expect(fake.commands.filter((entry) => entry.command.includes('--max-filesize'))).toEqual([]);
      expect(await stateOf(row.id)).toBe('pending');
    });

    it('a file the person removed while it was copied is never handed to the runner: the job cannot go on with it, and its folder is taken off', async () => {
      const { file, jobId, row } = await brought('removedduring');
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) await prisma.botFile.delete({ where: { id: file.id } });
        return {};
      };
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'file_failed', file: 'review-pack.zip', why: 'gone' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect(await stateOf(row.id)).toBe('failed');
    });

    it('a file of no bytes can be sent: only an unknown or a negative size is refused', async () => {
      const sara = await owner('zero');
      const empty = await fileOf(sara, { sizeBytes: 0 });
      expect(await post(sara, { files: [{ ref: empty.number }] })).toMatchObject({ ok: true });
      await refused('negative', async (other) => ({ ref: (await fileOf(other, { sizeBytes: -1 })).number }), 'file_too_big');
    });

    it('a file whose only address is an http link is refused at the start, not after the job began (the copy takes https only)', async () => {
      await refused('httponly', async (sara) => ({ ref: (await fileOf(sara, { bucket: null, fileId: null, url: 'http://files.example.test/a.pdf' })).number }), 'file_gone');
      const sara = await owner('httpsonly');
      const https = await fileOf(sara, { bucket: null, fileId: null, url: 'https://files.example.test/a.pdf' });
      expect(await post(sara, { files: [{ ref: https.number }] })).toMatchObject({ ok: true });
    });

    it('a chat file removed in the moment between its look and the job being made makes no job, with or without an acknowledged start', async () => {
      for (const acks of [true, false]) {
        const sara = await owner(acks ? 'raceack' : 'racenoack');
        const file = await fileOf(sara);
        const original = prisma.botFile.findUnique.bind(prisma.botFile);
        // the look at the file is made, then the file is removed before the job's own transaction
        const spy = jest.spyOn(prisma.botFile, 'findUnique').mockImplementationOnce(((args: never) => original(args).then(async (row) => { await prisma.botFile.delete({ where: { id: file.id } }); return row; })) as never);
        let answer: { ok: boolean; reason?: string };
        try {
          answer = await (
            await POST(
              new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs`, {
                method: 'POST',
                body: JSON.stringify({ userId: sara.uuid, title: 'Open it', origin: { kind: 'dm', ref: CHAT }, files: [{ ref: file.number }] }),
                headers: { 'content-type': 'application/json', 'x-computer-start-attempt': key(), ...(acks ? { 'x-computer-start-acks': '1' } : {}) },
              }),
              { params: Promise.resolve({ id: sara.brickId }) },
            )
          ).json();
        } finally {
          spy.mockRestore();
        }
        expect(answer).toEqual({ ok: false, reason: 'file_gone' });
        expect(await prisma.computerJob.count({ where: { personId: sara.id } })).toBe(0);
        expect(await prisma.computerJobInput.count({ where: { botFileId: file.id } })).toBe(0);
      }
    });

    it('a refusal another delivery of the key stored while the successor fallback ran is the key\'s answer, never `earlier`', async () => {
      const sara = await owner('carryrace');
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-race' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      const other = await startJob({ botId: sara.brickId, personId: sara.id, acks: true, startKey: key(), title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id });
      expect(other).toMatchObject({ ok: true });
      const own = key();
      const kept = { ok: false, reason: 'file_gone' };
      const answer = await startJob({
        botId: sara.brickId,
        personId: sara.id,
        acks: true,
        startKey: own,
        title: 'Open it again',
        origin: { kind: 'dm', ref: CHAT },
        continuesJobId: ended.job.id,
        fileCheck: async () => {
          // another delivery of this key decides its refusal while this one is still looking
          await prisma.computerStartAttempt.updateMany({ where: { botId: sara.brickId, personId: sara.id, startKey: own }, data: { state: 'refused', outcome: kept } });
          return { ok: false, reason: 'file_gone' };
        },
      });
      expect(answer).toEqual({ ok: false, reason: 'kept', body: kept });
    });

    it('a start that carries on an ended job whose successor the game has not confirmed yet is answered `earlier`, never by its file refusal kept on its key', async () => {
      const sara = await owner('carryunconfirmed');
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-unconfirmed' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      // the second ask of the same continuation made its job (the game has not confirmed it yet)
      const other = await startJob({ botId: sara.brickId, personId: sara.id, acks: true, startKey: key(), title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id });
      expect(other).toMatchObject({ ok: true });
      const own = key();
      const answer = await startJob({
        botId: sara.brickId,
        personId: sara.id,
        acks: true,
        startKey: own,
        title: 'Open it again',
        origin: { kind: 'dm', ref: CHAT },
        continuesJobId: ended.job.id,
        fileCheck: async () => ({ ok: false, reason: 'file_gone' }),
      });
      expect(answer).toMatchObject({ ok: false, reason: 'earlier', job: { id: (other as unknown as { job: { id: string } }).job.id } });
      // and nothing is kept on this start's key as a refusal
      expect(await prisma.computerStartAttempt.count({ where: { startKey: own, state: 'refused' } })).toBe(0);
      expect(await prisma.computerJob.count({ where: { continuesJobId: ended.job.id } })).toBe(1);
      // ...it is kept on this start's key as answered by that successor, so a lost reply is answered the same by the key's own look
      expect(await prisma.computerStartAttempt.findUnique({ where: { botId_personId_startKey: { botId: sara.brickId, personId: sara.id, startKey: own } } })).toMatchObject({ state: 'answered', jobId: (other as unknown as { job: { id: string } }).job.id });
    });

    it('a successor the game has not confirmed that is taken away before its row is held is no answer to write: the ask is `not_kept` (the person may ask again), never a server error (CodeRabbit round 14)', async () => {
      const sara = await owner('carrygone');
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-gone' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      const other = await startJob({ botId: sara.brickId, personId: sara.id, acks: true, startKey: key(), title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id });
      expect(other).toMatchObject({ ok: true });
      const own = key();
      const real = prisma.$transaction.bind(prisma) as (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => Promise<unknown>;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) =>
        typeof fn === 'function'
          ? real(
              (tx) =>
                (fn as (tx: unknown) => Promise<unknown>)(
                  new Proxy(tx as object, {
                    get: (target, prop) => {
                      const value = (target as Record<string | symbol, unknown>)[prop];
                      if (prop === '$queryRaw') {
                        // the lock on the successor's row finds no row (it was taken away meanwhile)
                        return (strings: unknown, ...rest: unknown[]) =>
                          String((strings as { join?: (s: string) => string })?.join?.('') ?? '').includes('FOR SHARE') ? Promise.resolve([]) : (value as (...a: unknown[]) => unknown).call(target, strings, ...rest);
                      }
                      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
                    },
                  })
                ),
              options
            )
          : real(fn as never, options)) as never);
      let answer: Awaited<ReturnType<typeof startJob>>;
      try {
        answer = await startJob({
          botId: sara.brickId,
          personId: sara.id,
          acks: true,
          startKey: own,
          title: 'Open it again',
          origin: { kind: 'dm', ref: CHAT },
          continuesJobId: ended.job.id,
          fileCheck: async () => ({ ok: false, reason: 'file_gone' }),
        });
      } finally {
        spy.mockRestore();
      }
      expect(answer).toMatchObject({ ok: false, reason: 'not_kept' });
      // nothing is kept on the key: not an answer naming the missing job, not the file refusal
      expect(await prisma.computerStartAttempt.count({ where: { startKey: own, jobId: { not: null } } })).toBe(0);
    });

    // --- CodeRabbit round 6 on #1094 (4e0e0a2f) ---

    it('a look at the job that cannot be made sends nothing to the computer: the ask fails (the runner asks again) and the row is pending again', async () => {
      const { jobId, row } = await brought('lookfails');
      const original = prisma.computerJobInput.updateMany.bind(prisma.computerJobInput);
      let broken: jest.SpyInstance | null = null;
      const spy = jest.spyOn(prisma.computerJobInput, 'updateMany').mockImplementation(((args: { data?: { state?: string } }) => {
        const run = original(args as never);
        if (!broken && args?.data?.state === 'copying') {
          return run.then((answer) => {
            // the claim is made; the very next look at the job (the hands) fails
            broken = jest.spyOn(prisma.computerJob, 'findUnique').mockRejectedValueOnce(new Error('the database did not answer'));
            return answer;
          });
        }
        return run;
      }) as never);
      fake.commands.length = 0;
      try {
        await expect(bringJobFiles(jobId, { links: { [row.id]: LINK } })).rejects.toThrow('the database did not answer');
      } finally {
        spy.mockRestore();
        (broken as jest.SpyInstance | null)?.mockRestore();
      }
      expect(fake.commands.filter((entry) => entry.command.includes('--max-filesize'))).toEqual([]);
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'pending', claimId: null, copyingAt: null });
    });

    it('a chat file removed while the job is made answers the job the same run made meanwhile, never file_gone (with or without an acknowledged start)', async () => {
      for (const acks of [false, true]) {
        const sara = await owner(acks ? 'meanwhileack' : 'meanwhileplain');
        const file = await fileOf(sara);
        const item = await prisma.brickItem.create({ data: { ownerId: sara.id, botId: sara.brickId, kind: 'goal', words: 'Open it', cadence: {}, timeZone: 'UTC' } });
        const runId = (await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: new Date(), revision: 1, leaseUntil: new Date(Date.now() + 30 * 60_000) } })).id;
        const base = { botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm' as const, ref: CHAT }, runId };
        let second: Awaited<ReturnType<typeof startJob>> | null = null;
        const answer = await startJob({
          ...base,
          ...(acks ? { acks: true, startKey: key() } : {}),
          fileCheck: async () => {
            // another delivery of the same run makes the job (with the file) while this one is still looking, and then the person removes the file
            second = await startJob({ ...base, files: [{ id: file.id, name: file.name, bytes: file.sizeBytes ?? 0 }] });
            await prisma.botFile.delete({ where: { id: file.id } });
            return { ok: true, files: [{ id: file.id, name: file.name, bytes: file.sizeBytes ?? 0 }] };
          },
        });
        if (!second) throw new Error(JSON.stringify({ acks, answer }));
        expect(answer).toMatchObject({ ok: true, job: { id: (second as unknown as { job: { id: string } }).job.id } });
        expect(await prisma.computerJob.count({ where: { personId: sara.id } })).toBe(1);
        await prisma.computerJob.deleteMany({ where: { personId: sara.id } });
        await prisma.brickItem.delete({ where: { id: item.id } });
      }
    });

    // --- CodeRabbit round 8 on #1095 ---

    it('a file that passed its time to be found while the start was under way is gone, even when its row was not pruned yet: no job is made', async () => {
      const sara = await owner('expiredmeanwhile');
      const file = await fileOf(sara);
      const named = { id: file.id, name: file.name, bytes: file.sizeBytes ?? 0 };
      const answer = await startJob({
        botId: sara.brickId,
        personId: sara.id,
        title: 'Open it',
        origin: { kind: 'dm', ref: CHAT },
        fileCheck: async () => {
          // it was fine when looked at; its own end time passes before the job is saved (the row is still there)
          await prisma.botFile.update({ where: { id: file.id }, data: { expiresAt: new Date(Date.now() - 1_000) } });
          return { ok: true, files: [named] };
        },
      });
      expect(answer).toEqual({ ok: false, reason: 'file_gone' });
      expect(await prisma.computerJob.count({ where: { personId: sara.id } })).toBe(0);
    });

    it('a successor the game confirmed after the start read it, before its answer was kept, is the answer, never `earlier`', async () => {
      const sara = await owner('carryconfirmedmeanwhile');
      const ended = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
      if (!ended.ok) throw new Error('the job did not start');
      await prisma.computerJob.update({ where: { id: ended.job.id }, data: { agentSessionId: 'sess-confirmed' } });
      await finishJob(ended.job.id, 'failed', new Date(), null, 'ours');
      const other = await startJob({ botId: sara.brickId, personId: sara.id, acks: true, startKey: key(), title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: ended.job.id });
      if (!other.ok) throw new Error('the successor did not start');
      const own = key();
      // the game confirms the successor right AFTER the start has read it (still unconfirmed) and before its answer is kept
      const original = prisma.computerJob.findUnique.bind(prisma.computerJob);
      let acked = false;
      const spy = jest.spyOn(prisma.computerJob, 'findUnique').mockImplementation(((args: { where?: { id?: string }; select?: { startKey?: boolean; status?: boolean } }) => {
        const run = original(args as never);
        if (!acked && args?.where?.id === other.job.id && args?.select?.startKey && args?.select?.status) {
          acked = true;
          return run.then(async (row) => {
            await prisma.computerJob.update({ where: { id: other.job.id }, data: { startAckedAt: new Date() } });
            return row;
          });
        }
        return run;
      }) as never);
      let answer: Awaited<ReturnType<typeof startJob>>;
      try {
        answer = await startJob({
          botId: sara.brickId,
          personId: sara.id,
          acks: true,
          startKey: own,
          title: 'Open it again',
          origin: { kind: 'dm', ref: CHAT },
          continuesJobId: ended.job.id,
          fileCheck: async () => ({ ok: false, reason: 'file_gone' }),
        });
      } finally {
        spy.mockRestore();
      }
      expect(acked).toBe(true);
      expect(answer).toMatchObject({ ok: true, job: { id: other.job.id } });
      expect(answer).not.toMatchObject({ reason: 'earlier' });
      expect(await prisma.computerJob.count({ where: { continuesJobId: ended.job.id } })).toBe(1);
      // the confirmed successor is kept on THIS start's key too: if the reply is lost, a look by that key finds the same job (CodeRabbit round 12)
      expect(await startedJobFor(sara.brickId, sara.id, own)).toMatchObject({ id: other.job.id });
    });

    it('a copy that exits non-zero because the job ended while it ran is answered not_running, never "being copied"', async () => {
      const { jobId, row } = await brought('endedexit');
      let ended = false;
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          if (!ended) {
            ended = true;
            await finishJob(jobId, 'failed', new Date(), null, 'ours');
          }
          // the copy sees the job's own end (exit 7)
          return { exitCode: 7 };
        }
        return {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'not_running' });
    });

    it('the job ended during the last look at the chat file: not_running and no path is given', async () => {
      const { jobId, row } = await brought('endedlook');
      let copied = false;
      let ended = false;
      fake.execAnswer = (command) => {
        if (command.includes('--max-filesize')) copied = true;
        return {};
      };
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest.spyOn(prisma.botFile, 'findUnique').mockImplementation(((args: never) => {
        const run = original(args);
        if (copied && !ended) {
          ended = true;
          // this is the look made after the copy: the job ends while it is being made
          return run.then(async (found) => {
            await finishJob(jobId, 'failed', new Date(), null, 'ours');
            return found;
          });
        }
        return run;
      }) as never);
      try {
        expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'not_running' });
      } finally {
        spy.mockRestore();
      }
    });

    /** Runs `change` right before the one read that decides whether a copy's path is given (the row with its job's state). */
    // The final look is one statement that joins the copy's row to its job: the change is made right before it
    const beforeFinalRead = (rowId: string, change: () => Promise<unknown>) => {
      const original = prisma.$queryRaw.bind(prisma);
      let done = false;
      return jest.spyOn(prisma, '$queryRaw').mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) => {
        if (!done && Array.isArray(strings) && strings.join('?').includes('JOIN "computer_jobs"') && values.includes(rowId)) {
          done = true;
          return change().then(() => (original as unknown as (...args: unknown[]) => unknown)(strings, ...values));
        }
        return (original as unknown as (...args: unknown[]) => unknown)(strings, ...values);
      }) as never);
    };

    it('a copy whose row stopped being `copied` in the last moment is no path for the runner', async () => {
      const { jobId, row } = await brought('rowgone');
      const spy = beforeFinalRead(row.id, () => prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'removed' } }));
      try {
        expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'not_running' });
      } finally {
        spy.mockRestore();
      }
    });

    it('a copy of a job that changed hands in the last moment is no path for this worker (another owner took it up, or the person took the keyboard)', async () => {
      const first = await brought('ownergone');
      const spyOwner = beforeFinalRead(first.row.id, () => prisma.computerJob.update({ where: { id: first.jobId }, data: { ownerEpoch: { increment: 1 } } }));
      try {
        expect(await bringJobFiles(first.jobId, { links: { [first.row.id]: LINK } })).toEqual({ ok: false, reason: 'superseded' });
      } finally {
        spyOwner.mockRestore();
      }
      const second = await brought('handsgone');
      const spyHands = beforeFinalRead(second.row.id, () => prisma.computerJob.update({ where: { id: second.jobId }, data: { controlGeneration: { increment: 1 } } }));
      try {
        expect(await bringJobFiles(second.jobId, { links: { [second.row.id]: LINK } })).toEqual({ ok: false, reason: 'not_running' });
      } finally {
        spyHands.mockRestore();
      }
    });

    // --- CodeRabbit round 8 on #1095 ---

    it('a copy that failed while the look at the job cannot be made is no failure of the file: the ask fails (the runner asks again) and the row is pending again', async () => {
      const { jobId, row } = await brought('failedlook');
      let broken = false;
      const original = prisma.computerJob.findUnique.bind(prisma.computerJob);
      // the "is it over" look (status only) is answered; every other look at the job fails once the copy has answered
      const spy = jest.spyOn(prisma.computerJob, 'findUnique').mockImplementation(((args: { select?: Record<string, unknown> }) => {
        const only = args?.select ? Object.keys(args.select) : [];
        if (broken && !(only.length === 1 && only[0] === 'status')) return Promise.reject(new Error('the database did not answer'));
        return original(args as never);
      }) as never);
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          broken = true;
          return { exitCode: 143 };
        }
        return {};
      };
      try {
        await expect(bringJobFiles(jobId, { links: { [row.id]: LINK } })).rejects.toThrow('the database did not answer');
      } finally {
        spy.mockRestore();
      }
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'pending', failWhy: null, claimId: null, copyingAt: null });
    });

    it('a take-over and a hand back while the copy ran is no path for this ask: the generation it began with is the one it is compared with, and the copied row stays', async () => {
      const { jobId, row } = await brought('handsback');
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) {
          // the person took the computer and gave it back while the file was copied: Brick holds it again, under another control number
          await prisma.computerJob.update({ where: { id: jobId }, data: { controlGeneration: { increment: 1 } } });
        }
        return {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toEqual({ ok: false, reason: 'not_running' });
      expect((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('copied');
    });
  });

  describe('review fixes (CodeRabbit on #1220)', () => {
    const tell = async (sara: Owner, jobId: string, files: Array<{ ref: string | number }>, command: string = randomUUID()) =>
      (await CONTROL(
        new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs/control`, {
          method: 'POST',
          body: JSON.stringify({ action: 'note', personId: sara.uuid, jobId, text: 'Use this one too.', files }),
          headers: { 'content-type': 'application/json', 'x-computer-command': command },
        }),
        { params: Promise.resolve({ id: sara.brickId }) },
      )).json();

    /** A job with a file that failed, and the "try again" that carries it on with that file and one the new job was given itself. */
    async function carriedOn(name: string) {
      const sara = await owner(name);
      const old = await fileOf(sara, { name: 'old.mp3' });
      const first = await post(sara, { files: [{ ref: old.number }] });
      if (!first.ok) throw new Error(`the job did not start: ${JSON.stringify(first)}`);
      await prisma.computerJob.update({ where: { id: first.job.id }, data: { agentSessionId: `sess-${name}` } });
      await finishJob(first.job.id, 'failed', new Date(), null, 'ours');
      const again = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it again', origin: { kind: 'dm', ref: CHAT }, continuesJobId: first.job.id });
      if (!again.ok) throw new Error('the job was not carried on');
      const jobId = again.job.id;
      const fresh = await fileOf(sara, { name: 'new.mp3' });
      expect(await tell(sara, jobId, [{ ref: fresh.number }])).toMatchObject({ ok: true });
      const rows = await prisma.computerJobInput.findMany({ where: { jobId } });
      expect(await bringJobFiles(jobId, { links: Object.fromEntries(rows.map((row) => [row.id, LINK])) })).toMatchObject({ ok: true, ready: [{}, {}] });
      return { jobId, old, sara };
    }

    it('a file carried over from the job before that is removed costs the new job that file only: it alone is taken off, the job goes on and is told', async () => {
      const { jobId, old } = await carriedOn('carried');
      await prisma.botFile.delete({ where: { id: old.id } });
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'not_running' });
      expect(fake.commands.some((entry) => entry.command === removeOneCommand(jobId, 'old.mp3'))).toBe(true);
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(false);
      expect(await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, name: 'old.mp3' } })).toMatchObject({ state: 'dropped', failWhy: 'gone', copiedAt: expect.any(Date) });
      // every later ask: the other file is ready, the removed one is named as not there
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'new.mp3' }], skipped: ['old.mp3'] });
      // ...and the finished job's record still says it arrived: it was on the computer
      const { botId, personId } = await prisma.computerJob.findUniqueOrThrow({ where: { id: jobId } });
      await finishJob(jobId, 'done');
      const ended = (await jobsNow(botId, personId)).ended.find((job) => job.id === jobId);
      expect(ended).toMatchObject({ brought: expect.arrayContaining(['old.mp3', 'new.mp3']), missed: [] });
    });

    it('a file given again after it had arrived is still reported as arrived when the job ends before the new copy', async () => {
      const sara = await owner('givenagain');
      const file = await fileOf(sara, { name: 'old.mp3' });
      const jobId = (await post(sara, { files: [{ ref: file.number }] })).job.id as string;
      await prisma.computerJobInput.updateMany({ where: { jobId }, data: { state: 'removed', copiedAt: new Date() } });
      expect(await tell(sara, jobId, [{ ref: file.number }])).toMatchObject({ ok: true });
      expect(await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } })).toMatchObject({ state: 'pending', copiedAt: null, arrivedBeforeAt: expect.any(Date) });
      await finishJob(jobId, 'done');
      expect((await jobsNow(sara.brickId, sara.id)).ended.find((job) => job.id === jobId)).toMatchObject({ brought: ['old.mp3'], missed: [] });
    });

    it('a file put back while its removal is still on its way comes back under a new name: that removal can neither delete it nor settle it', async () => {
      const { jobId, old, sara } = await carriedOn('putback');
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, name: 'old.mp3' } });
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'removing', failWhy: 'gone' } });
      let told = false;
      fake.execAnswer = async (command) => {
        if (!told && command === removeOneCommand(jobId, 'old.mp3')) {
          told = true;
          expect(await tell(sara, jobId, [{ ref: old.number }])).toMatchObject({ ok: true });
        }
        return {};
      };
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'not_running' });
      expect(told).toBe(true);
      const back = await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } });
      expect(back).toMatchObject({ state: 'pending', failWhy: null });
      expect(back.name).not.toBe('old.mp3');
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true, ready: expect.arrayContaining([expect.objectContaining({ name: 'old.mp3', path: copiedPath(jobId, back.name) })]) });
      expect(fake.commands.some((entry) => entry.command === removeOneCommand(jobId, back.name))).toBe(false);
    });

    it('a file another ask takes off while a later one is copied is not given as a path', async () => {
      const sara = await owner('takenwhilecopy');
      const first = await fileOf(sara, { name: 'old.mp3' });
      const jobId = (await post(sara, { files: [{ ref: first.number }] })).job.id as string;
      const a = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      await bringJobFiles(jobId, { links: { [a.id]: LINK } });
      const second = await fileOf(sara, { name: 'new.mp3' });
      expect(await tell(sara, jobId, [{ ref: second.number }])).toMatchObject({ ok: true });
      const b = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, name: 'new.mp3' } });
      fake.execAnswer = async (command) => {
        if (command.includes('--max-filesize')) await prisma.computerJobInput.update({ where: { id: a.id }, data: { state: 'dropped' } });
        return {};
      };
      expect(await bringJobFiles(jobId, { links: { [b.id]: LINK } })).toEqual({ ok: false, reason: 'not_running' });
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'new.mp3' }], skipped: ['old.mp3'] });
    });

    it('a name taken off is never given again on the job: not to the same file put back twice, nor to another file of that name', async () => {
      const sara = await owner('twiceback');
      const file = await fileOf(sara, { name: 'old.mp3' });
      const jobId = (await post(sara, { files: [{ ref: file.number }] })).job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      const names = [row.name];
      for (let round = 0; round < 2; round++) {
        await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'dropped' } });
        expect(await tell(sara, jobId, [{ ref: file.number }])).toMatchObject({ ok: true });
        names.push((await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).name);
      }
      const namesake = await fileOf(sara, { name: 'old.mp3' });
      expect(await tell(sara, jobId, [{ ref: namesake.number }])).toMatchObject({ ok: true });
      names.push((await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, id: { not: row.id } } })).name);
      // Four copies, four paths: a removal or copy still on its way for an earlier one can touch none of the later ones
      expect(new Set(names.map((name) => copiedPath(jobId, name))).size).toBe(4);
      // What a person reads is the file's own name, and two files of that name are still told apart
      expect(names.map(shownName)).toEqual(['old.mp3', 'old.mp3', 'old.mp3', '(2) old.mp3']);
    });

    it('a file given back again and again keeps its newest copy: a removal, a copy or a bad link that finishes late touches neither it nor its row', async () => {
      const { jobId, old, sara } = await carriedOn('again');
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, name: 'old.mp3' } });
      const other = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, name: 'new.mp3' } });
      const now = () => prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } });
      const takenOffAndGivenAgain = async () => {
        await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'dropped' } });
        expect(await tell(sara, jobId, [{ ref: old.number }])).toMatchObject({ ok: true });
        return (await now()).name;
      };
      const copying = (command: string) => command.includes('--max-filesize');

      // A removal that is slow to answer: meanwhile the file comes back, is copied, is taken off and comes back once more
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'removing', failWhy: 'gone' } });
      let held = false;
      let newest = '';
      fake.execAnswer = async (command) => {
        if (!held && command === removeOneCommand(jobId, 'old.mp3')) {
          held = true;
          expect(await tell(sara, jobId, [{ ref: old.number }])).toMatchObject({ ok: true });
          expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true });
          await takenOffAndGivenAgain();
          expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true });
          newest = (await now()).name;
        }
        return {};
      };
      fake.commands.length = 0;
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'not_running' });
      expect(await now()).toMatchObject({ name: newest, state: 'copied', copiedAt: expect.any(Date), failWhy: null });
      expect(fake.commands.some((entry) => entry.command === removeOneCommand(jobId, newest))).toBe(false);
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ name: 'new.mp3', state: 'copied' });
      // What the runner is told is what is kept
      const listed = await bringJobFiles(jobId, {});
      expect(listed).toMatchObject({ ok: true });
      expect((listed as { ready: Array<{ name: string; path: string }> }).ready).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'old.mp3', path: copiedPath(jobId, newest) }),
        expect.objectContaining({ name: 'new.mp3', path: copiedPath(jobId, 'new.mp3') }),
      ]));

      // A copy that is slow to answer, for a name the file no longer has: its receipt settles nothing
      const before = await takenOffAndGivenAgain();
      held = false;
      fake.execAnswer = async (command) => {
        if (!held && copying(command)) {
          held = true;
          newest = await takenOffAndGivenAgain();
        }
        return {};
      };
      await bringJobFiles(jobId, { links: { [row.id]: LINK } });
      expect(newest).not.toBe(before);
      expect(await now()).toMatchObject({ name: newest, state: 'pending', copiedAt: null, claimId: null });
      // Asked again without links (as after a restart) it is still to be copied; with one it arrives under its newest name
      fake.execAnswer = async () => ({});
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, pending: [expect.objectContaining({ id: row.id, name: 'old.mp3' })] });
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: true, ready: expect.arrayContaining([expect.objectContaining({ name: 'old.mp3', path: copiedPath(jobId, newest) })]) });

      // A bad link sent for an earlier name does not fail the one given since (the other file's copy is where it is given again)
      await takenOffAndGivenAgain();
      await prisma.computerJobInput.update({ where: { id: other.id }, data: { state: 'pending', copiedAt: null, createdAt: new Date(0) } });
      held = false;
      fake.execAnswer = async (command) => {
        if (!held && copying(command)) {
          held = true;
          newest = await takenOffAndGivenAgain();
        }
        return {};
      };
      await bringJobFiles(jobId, { links: { [other.id]: LINK, [row.id]: 'http://files.example.test/not-https' } });
      expect(await now()).toMatchObject({ name: newest, state: 'pending', failWhy: null });
    });

    it('a file the job was started with stays one it cannot do without when it is given again after a failed copy', async () => {
      const sara = await owner('stillneeded');
      const file = await fileOf(sara, { name: 'old.mp3' });
      const jobId = (await post(sara, { files: [{ ref: file.number }] })).job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      // The copy failed and the runner never heard it: the person gives the file again
      await prisma.computerJobInput.update({ where: { id: row.id }, data: { state: 'failed', failWhy: 'machine' } });
      expect(await tell(sara, jobId, [{ ref: file.number }])).toMatchObject({ ok: true });
      expect(await prisma.computerJobInput.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'pending', added: false });
      const answer = await bringJobFiles(jobId, { links: { [row.id]: 'http://files.example.test/not-https' } });
      expect(answer).toEqual({ ok: false, reason: 'file_failed', file: 'old.mp3', why: 'link' });
    });

    /** The server stopped after the file was marked as taken back and before the computer answered the removal. */
    async function stoppedMidRemoval(name: string) {
      const { jobId, old } = await carriedOn(name);
      await prisma.botFile.delete({ where: { id: old.id } });
      await prisma.computerJobInput.updateMany({ where: { jobId, name: 'old.mp3' }, data: { state: 'removing', failWhy: 'gone' } });
      fake.commands.length = 0;
      return jobId;
    }
    const stateOf = async (jobId: string) => (await prisma.computerJobInput.findFirstOrThrow({ where: { jobId, name: 'old.mp3' } })).state;

    it('a removal that was never confirmed is asked again by the next ask, before any path is given', async () => {
      const jobId = await stoppedMidRemoval('midremoval');
      expect(await bringJobFiles(jobId, {})).toMatchObject({ ok: true, ready: [{ name: 'new.mp3' }], skipped: ['old.mp3'] });
      expect(fake.commands.filter((entry) => entry.command === removeOneCommand(jobId, 'old.mp3'))).toHaveLength(1);
      expect(await stateOf(jobId)).toBe('dropped');
    });

    it('...and one that still cannot be made sure of takes the whole folder off, on this ask and every later one', async () => {
      const jobId = await stoppedMidRemoval('midremoval-unsure');
      fake.execAnswer = async (command) => (command === removeOneCommand(jobId, 'old.mp3') ? { exitCode: 3 } : {});
      const gone = { ok: false, reason: 'file_failed', file: 'old.mp3', why: 'gone' };
      expect(await bringJobFiles(jobId, {})).toEqual(gone);
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect(await stateOf(jobId)).toBe('failed');
      expect(await bringJobFiles(jobId, {})).toEqual(gone);
    });

    it('...and a job that ends first takes its folder off with that file in it', async () => {
      const jobId = await stoppedMidRemoval('midremoval-ended');
      await finishJob(jobId, 'failed', new Date(), null, 'ours');
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect(await stateOf(jobId)).toBe('removed');
    });

    it('a file found removed once the job is over sends no removal: the computer may be resting by then', async () => {
      const sara = await owner('overtaken');
      const file = await fileOf(sara, { name: 'old.mp3' });
      const jobId = (await post(sara, { files: [{ ref: file.number }] })).job.id as string;
      const row = await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } });
      fake.execAnswer = async (command) => {
        if (command === copyCommand(jobId, 'old.mp3', LINK, row.bytes)) {
          await prisma.botFile.delete({ where: { id: file.id } });
          await prisma.computerJob.updateMany({ where: { id: jobId }, data: { status: 'done', endedAt: new Date() } });
        }
        return {};
      };
      expect(await bringJobFiles(jobId, { links: { [row.id]: LINK } })).toMatchObject({ ok: false, reason: 'file_failed' });
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(false);
      // the row is left for the sweep
      expect((await prisma.computerJobInput.findFirstOrThrow({ where: { jobId } })).state).toBe('failed');
    });

    it('a job that ends while its files are asked about sends no more commands: its computer may be resting by then', async () => {
      const sara = await owner('endsmidway');
      const jobId = (await post(sara, {})).job.id as string;
      for (let at = 0; at < 10; at++) {
        const file = await fileOf(sara, { name: `n${at}.txt` });
        await prisma.computerJobInput.create({ data: { jobId, botFileId: file.id, name: `n${at}.txt`, bytes: 5, added: true, state: 'copying', claimId: `c${at}`, copyingAt: new Date(Date.now() - (60 - at) * 1000) } });
      }
      const asked: string[] = [];
      fake.execAnswer = async (command) => {
        if (!command.includes('wc -c')) return {};
        asked.push(/n\d+\.txt/.exec(command)![0]);
        await prisma.computerJob.updateMany({ where: { id: jobId }, data: { status: 'done', endedAt: new Date() } });
        return { exitCode: 1 };
      };
      expect(await bringJobFiles(jobId, {})).toEqual({ ok: false, reason: 'not_running' });
      // only the group that was already on its way
      expect([...asked].sort()).toEqual(['n0.txt', 'n1.txt', 'n2.txt', 'n3.txt']);
    });

    it('...and when that one file cannot be made sure of as gone, the whole folder is taken off and the job cannot go on', async () => {
      const { jobId, old } = await carriedOn('carried-unsure');
      await prisma.botFile.delete({ where: { id: old.id } });
      fake.execAnswer = async (command) => (command === removeOneCommand(jobId, 'old.mp3') ? { exitCode: 3 } : {});
      fake.commands.length = 0;
      const gone = { ok: false, reason: 'file_failed', file: 'old.mp3', why: 'gone' };
      expect(await bringJobFiles(jobId, {})).toEqual(gone);
      expect(fake.commands.some((entry) => entry.command === removeCommand(jobId))).toBe(true);
      expect(await bringJobFiles(jobId, {})).toEqual(gone);
    });

    it('copies with no answer yet are asked about a few at a time, the oldest first, within one budget: the rest wait for the next ask', async () => {
      const sara = await owner('manycopying');
      const started = await post(sara, {});
      const jobId = started.job.id as string;
      for (let at = 0; at < 10; at++) {
        const file = await fileOf(sara, { name: `n${at}.txt` });
        await prisma.computerJobInput.create({ data: { jobId, botFileId: file.id, name: `n${at}.txt`, bytes: 5, added: true, state: 'copying', claimId: `c${at}`, copyingAt: new Date(Date.now() - (60 - at) * 1000) } });
      }
      const real = Date.now.bind(Date);
      let passed = 0;
      let going = 0;
      let most = 0;
      const asked: string[] = [];
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() + passed);
      fake.execAnswer = async (command) => {
        if (!command.includes('wc -c')) return {};
        asked.push(/n\d+\.txt/.exec(command)![0]);
        most = Math.max(most, ++going);
        await new Promise((resolve) => setTimeout(resolve, 20));
        going--;
        // each answer takes long: after the first few there is no time left
        passed += 10_000;
        return { exitCode: 1 };
      };
      try {
        const answer = await bringJobFiles(jobId, {});
        expect(answer).toMatchObject({ ok: true });
      } finally {
        clock.mockRestore();
      }
      expect(most).toBe(4);
      expect([...asked].sort()).toEqual(['n0.txt', 'n1.txt', 'n2.txt', 'n3.txt']);
      expect(await prisma.computerJobInput.count({ where: { jobId, state: 'copying' } })).toBe(10);
    });

    it('a first group the computer never answers about does not keep a later file from being asked: each group gets its share of the time', async () => {
      const sara = await owner('hungfirst');
      const jobId = (await post(sara, {})).job.id as string;
      for (let at = 0; at < 5; at++) {
        const file = await fileOf(sara, { name: `n${at}.txt` });
        await prisma.computerJobInput.create({ data: { jobId, botFileId: file.id, name: `n${at}.txt`, bytes: 5, added: true, state: 'copying', claimId: `c${at}`, copyingAt: new Date(Date.now() - (60 - at) * 1000) } });
      }
      const real = Date.now.bind(Date);
      let passed = 0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() + passed);
      const exec = fake.exec.bind(fake);
      // A command that is not answered takes all the time it was given
      const spy = jest.spyOn(fake, 'exec').mockImplementation(async (ref: string, command: string, options?: { timeoutMs?: number }) => {
        const began = passed;
        const answer = await exec(ref, command);
        if (command.includes('wc -c') && answer.exitCode !== 0) passed = Math.max(passed, began + options!.timeoutMs!);
        return answer;
      });
      const asked: string[] = [];
      fake.execAnswer = async (command) => {
        if (!command.includes('wc -c')) return {};
        const name = /n\d+\.txt/.exec(command)![0];
        asked.push(name);
        return { exitCode: name === 'n4.txt' ? 0 : 124 };
      };
      const state = async () => (await prisma.computerJobInput.findMany({ where: { jobId }, orderBy: { name: 'asc' }, select: { state: true } })).map((one) => one.state);
      try {
        await bringJobFiles(jobId, {});
        expect([...asked].sort()).toEqual(['n0.txt', 'n1.txt', 'n2.txt', 'n3.txt', 'n4.txt']);
        expect(await state()).toEqual(['copying', 'copying', 'copying', 'copying', 'copied']);
        // and the next ask goes on with the ones still unanswered
        asked.length = 0;
        await bringJobFiles(jobId, {});
        expect([...asked].sort()).toEqual(['n0.txt', 'n1.txt', 'n2.txt', 'n3.txt']);
      } finally {
        spy.mockRestore();
        clock.mockRestore();
      }
    });

    it('what a job was given that cannot be read is asked about again (503), never answered as taken or not taken', async () => {
      const sara = await owner('unread');
      const file = await fileOf(sara);
      const startKey = key();
      expect(await post(sara, { files: [{ ref: file.number }] }, startKey)).toMatchObject({ ok: true });
      const ask = () => POST(
        new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/computer-jobs`, {
          method: 'POST',
          body: JSON.stringify({ userId: sara.uuid, title: 'Open Budget 2019.doc', origin: { kind: 'dm', ref: CHAT }, files: [{ ref: file.number }] }),
          headers: { 'content-type': 'application/json', 'x-computer-start-attempt': startKey, 'x-computer-start-acks': '1' },
        }),
        { params: Promise.resolve({ id: sara.brickId }) },
      );
      const spy = jest.spyOn(prisma.computerJobInput, 'count').mockRejectedValue(new Error('no database') as never);
      try {
        const unread = await ask();
        expect(unread.status).toBe(503);
        expect(await unread.json()).toEqual({ error: 'Could not read what the job was given, ask again', retry: true });
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
      const once = jest.spyOn(prisma.computerJobInput, 'count').mockRejectedValueOnce(new Error('a blink') as never);
      try {
        const read = await ask();
        expect(read.status).toBe(200);
        expect(await read.json()).not.toHaveProperty('fileNotTaken');
      } finally {
        once.mockRestore();
      }
    });

    it('a copy from before the short id was kept is still known as given after its chat file is removed, and the migration fills the id in for those still there', async () => {
      const sara = await owner('oldrows');
      const file = await fileOf(sara);
      const startKey = key();
      expect(await post(sara, { files: [{ ref: file.number }] }, startKey)).toMatchObject({ ok: true });
      const mine = { job: { personId: sara.id } };
      await prisma.computerJobInput.updateMany({ where: mine, data: { fileNumber: null } });
      // the migration's own statement
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261226030000_computer_job_input_number/migration.sql'), 'utf8');
      await prisma.$executeRawUnsafe(sql.split('\n').find((line) => line.startsWith('UPDATE'))!);
      expect(await prisma.computerJobInput.findFirstOrThrow({ where: mine })).toMatchObject({ fileNumber: file.number });
      // one it could not fill (the file went before it ran)
      await prisma.computerJobInput.updateMany({ where: mine, data: { fileNumber: null } });
      await prisma.botFile.delete({ where: { id: file.id } });
      expect(await post(sara, { files: [{ ref: file.number }] }, startKey)).not.toHaveProperty('fileNotTaken');
    });

    it('a file removed while the words waited for the job is not put on it: the words are refused with it, and the same again is answered the same', async () => {
      const sara = await owner('noterace');
      const started = await post(sara, {});
      const jobId = started.job.id as string;
      const file = await fileOf(sara, { name: 'song.mp3' });
      const command = randomUUID();
      const original = prisma.$transaction.bind(prisma);
      let fired = false;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options: unknown) => {
        if (!fired && typeof fn === 'function' && String(fn).includes('giveFileIn')) {
          fired = true;
          return (async () => {
            await prisma.botFile.delete({ where: { id: file.id } });
            return original(fn as never, options as never);
          })();
        }
        return original(fn as never, options as never);
      }) as never);
      try {
        expect(await tell(sara, jobId, [{ ref: file.number }], command)).toEqual({ ok: false, reason: 'file_gone' });
      } finally {
        spy.mockRestore();
      }
      expect(fired).toBe(true);
      expect(await tell(sara, jobId, [{ ref: file.number }], command)).toEqual({ ok: false, reason: 'file_gone' });
      expect(await prisma.computerJobInput.count({ where: { jobId } })).toBe(0);
      expect(await prisma.computerJobNote.count({ where: { jobId } })).toBe(0);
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

  it('a folder (or a link to one) that already has the file’s name is never reported as the copy (CodeRabbit on #1095): exit 3, nothing put inside it, no part file', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const bin = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\nhead -c 5 /dev/zero > "$out"\n');
    chmodSync(join(bin, 'curl'), 0o755);
    const env = envOf(home, `${bin}:/usr/bin:/bin`);
    mkdirSync(join(home, 'Inputs', 'job-dir', 'a.zip'), { recursive: true });
    expect(spawnSync('sh', ['-c', copyCommand('job-dir', 'a.zip', LINK, 5)], { env }).status).toBe(3);
    expect(readdirSync(join(home, 'Inputs', 'job-dir', 'a.zip'))).toEqual([]);
    // only Orbit's own mark sits beside it: no part file, nothing inside the folder
    expect(readdirSync(join(home, 'Inputs', 'job-dir')).sort()).toEqual(['.orbit-job', 'a.zip']);
    // a link to a folder is the same
    mkdirSync(join(home, 'elsewhere'));
    mkdirSync(join(home, 'Inputs', 'job-link'), { recursive: true });
    symlinkSync(join(home, 'elsewhere'), join(home, 'Inputs', 'job-link', 'a.zip'));
    expect(spawnSync('sh', ['-c', copyCommand('job-link', 'a.zip', LINK, 5)], { env }).status).toBe(3);
    expect(readdirSync(join(home, 'elsewhere'))).toEqual([]);
    // a plain file of that name is replaced, as before
    mkdirSync(join(home, 'Inputs', 'job-file'), { recursive: true });
    writeFileSync(join(home, 'Inputs', 'job-file', 'a.zip'), 'old');
    expect(spawnSync('sh', ['-c', copyCommand('job-file', 'a.zip', LINK, 5)], { env }).status).toBe(0);
    expect(statSync(join(home, 'Inputs', 'job-file', 'a.zip')).size).toBe(5);
  });

  it('a file of no bytes is a file: the copy of exactly 0 bytes is kept', () => {
    const { home, result } = runIt(copyCommand('job-zero', 'empty.txt', LINK, 0), { bytes: 0 });
    expect(result.status).toBe(0);
    expect(statSync(join(home, 'Inputs', 'job-zero', 'empty.txt')).size).toBe(0);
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

  it('a copy counts as arrived only in the job’s own real folder: through a linked folder nothing is said either way', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const look = (jobId: string) => spawnSync('sh', ['-c', arrivedCommand(jobId, 'a.zip', 5)], { env: envOf(home) }).status;
    expect(look('job-30')).toBe(1);
    mkdirSync(join(home, 'Inputs', 'job-30'), { recursive: true });
    expect(look('job-30')).toBe(1);
    writeFileSync(join(home, 'Inputs', 'job-30', 'a.zip'), '12345');
    expect(look('job-30')).toBe(0);
    // another folder holding a file of that name and size, reached through a link
    const outside = mkdtempSync(join(dir, 'outside-'));
    writeFileSync(join(outside, 'a.zip'), '12345');
    symlinkSync(outside, join(home, 'Inputs', 'job-31'));
    expect(look('job-31')).toBe(2);
    const other = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(outside, 'job-32'));
    writeFileSync(join(outside, 'job-32', 'a.zip'), '12345');
    symlinkSync(outside, join(other, 'Inputs'));
    expect(spawnSync('sh', ['-c', arrivedCommand('job-32', 'a.zip', 5)], { env: envOf(other) }).status).toBe(2);
  });

  it('removing one copy takes that file and nothing else, never through a link, and says when it could not make sure', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const run1 = (command: string) => spawnSync('sh', ['-c', command], { env: envOf(home) }).status;
    mkdirSync(join(home, 'Inputs', 'job-20'), { recursive: true });
    const nasty = `x'; rm -rf ~; echo '.zip`;
    writeFileSync(join(home, copiedPath('job-20', nasty)), 'x');
    writeFileSync(join(home, 'Inputs', 'job-20', 'keep.txt'), 'keep');
    expect(run1(removeOneCommand('job-20', nasty))).toBe(0);
    expect(existsSync(join(home, copiedPath('job-20', nasty)))).toBe(false);
    expect(readFileSync(join(home, 'Inputs', 'job-20', 'keep.txt'), 'utf8')).toBe('keep');
    // not there any more is gone too
    expect(run1(removeOneCommand('job-20', nasty))).toBe(0);
    // a folder in the file's place is not the copy, and nothing is made sure of
    mkdirSync(join(home, 'Inputs', 'job-20', 'dir.zip'));
    expect(run1(removeOneCommand('job-20', 'dir.zip'))).toBe(3);
    const outside = mkdtempSync(join(dir, 'outside-'));
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    spawnSync('ln', ['-s', outside, join(home, 'Inputs', 'job-21')]);
    expect(run1(removeOneCommand('job-21', 'keep.txt'))).toBe(3);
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

  // python3 is a prerequisite of this one test (the copy command's fallback runs it): a machine without it skips the test with its name, never fails it for a reason that is not the code's
  const hasPython = spawnSync('python3', ['-V']).status === 0;
  (hasPython ? it : it.skip)('the python way stops a slow download at its own deadline, even when one read blocks (a real server that sends a byte a second)', async () => {
    const command = copyCommand('job-14', 'a.zip', LINK, 5);
    expect(command).toContain('signal.alarm(');
    const script = command.slice(command.indexOf('import os, signal'), command.lastIndexOf('\nPY'));
    expect(script.startsWith('import os')).toBe(true);
    // the https rule is the script's own and is tested elsewhere: the test server speaks plain http on this machine
    const plain = script.replace('if not url.startswith("https://"): sys.exit(1)', 'pass');
    expect(plain).not.toBe(script);
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      // no length: the answer is sent in chunks, and a chunked read waits for the whole 64 KB asked for
      response.writeHead(200);
      const timer = setInterval(() => response.write('x'), 1000);
      response.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'slow-'));
    const started = Date.now();
    try {
      const status = await new Promise<{ code: number | null; signal: string | null; stderr: string }>((resolve, reject) => {
        const child = spawn('python3', ['-I', '-c', plain], { env: { ...process.env, P_URL: `http://127.0.0.1:${port}/x`, P_OUT: join(dir, 'out'), P_MAX: '1000000', P_DEADLINE: '2' } });
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr += String(chunk)));
        const guard = setTimeout(() => child.kill('SIGKILL'), 20_000);
        // python3 could not start: the test says so at once
        child.on('error', (error) => {
          clearTimeout(guard);
          reject(new Error(`python3 could not be started: ${error.message}`));
        });
        child.on('close', (code, signal) => {
          clearTimeout(guard);
          resolve({ code, signal, stderr });
        });
      });
      // the script reached the server (a Python error before the first read would end as fast, and pass for the wrong reason), and the alarm ended it: the signal it sets (a blocked read never reaches the check between reads)
      expect(requests).toBeGreaterThanOrEqual(1);
      expect(status.stderr).toBe('');
      expect(status.signal).toBe('SIGALRM');
      // a few seconds after its time: not after the 64 KB a blocked read waits for
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('two copies of one file at the same moment each use their own part file, and both must succeed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'two-'));
    const home = join(dir, 'home');
    mkdirSync(home);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'parts.log');
    // a curl that says which part file it was given, is slow, and writes to it
    writeFileSync(join(bin, 'curl'), `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\necho "$out" >> "$PARTS_LOG"\nsleep 0.4\nhead -c 5 /dev/zero > "$out"\n`);
    chmodSync(join(bin, 'curl'), 0o755);
    // the log's place goes in through the environment, quoted in the stub: a temp folder with a space in its name still gets the log
    const env = { ...envOf(home, `${bin}:/usr/bin:/bin`), PARTS_LOG: log };
    // two separate processes at the same moment (each its own process number), their exit codes read one by one
    const one = () =>
      new Promise<number | null>((resolve) => {
        const child = spawn('sh', ['-c', copyCommand('job-14', 'a.zip', LINK, 5)], { env });
        child.on('close', (code) => resolve(code));
      });
    const codes = await Promise.all([one(), one()]);
    expect(codes).toEqual([0, 0]);
    const parts = readFileSync(log, 'utf8').trim().split('\n');
    expect(parts).toHaveLength(2);
    expect(new Set(parts).size).toBe(2);
    expect(readFileSync(join(home, 'Inputs', 'job-14', 'a.zip')).length).toBe(5);
    // no part file of either copy is left
    expect(readdirSync(join(home, 'Inputs', 'job-14')).filter((name) => name.startsWith('.part'))).toEqual([]);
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
    // Orbit's mark may stay (removed with the folder at the job's end); never a part file
    expect(spawnSync('ls', ['-A', join(home, 'Inputs', 'job-15')], { encoding: 'utf8' }).stdout.trim()).toBe('.orbit-job');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('what the removal says (CodeRabbit round 2 on #1094)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rm-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const remove = (jobId: string, home: string) => spawnSync('sh', ['-c', removeCommand(jobId)], { env: envOf(home), encoding: 'utf8' }).status;

  it('says 0 only when the folder is gone: removed now, or confirmed not there', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    // no Inputs at all
    expect(remove('job-20', home)).toBe(0);
    // Inputs, but no folder of this job
    mkdirSync(join(home, 'Inputs', 'job-other'), { recursive: true });
    expect(remove('job-20', home)).toBe(0);
    // the job's folder with a file in it
    mkdirSync(join(home, 'Inputs', 'job-21'), { recursive: true });
    writeFileSync(join(home, 'Inputs', 'job-21', 'a.zip'), 'x');
    expect(remove('job-21', home)).toBe(0);
    expect(existsSync(join(home, 'Inputs', 'job-21'))).toBe(false);
    expect(existsSync(join(home, 'Inputs', 'job-other'))).toBe(true);
  });

  // as the machine's own user (not root, which can search any folder) the mode of `Inputs` matters
  (process.getuid?.() === 0 ? it.skip : it)('says 3 for an `Inputs` folder that cannot be searched, where a missing child proves nothing', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home, 'Inputs', 'job-24'), { recursive: true });
    writeFileSync(join(home, 'Inputs', 'job-24', 'a.zip'), 'x');
    chmodSync(join(home, 'Inputs'), 0o600);
    try {
      expect(remove('job-24', home)).toBe(3);
      expect(remove('job-other', home)).toBe(3);
    } finally {
      chmodSync(join(home, 'Inputs'), 0o755);
    }
    expect(existsSync(join(home, 'Inputs', 'job-24', 'a.zip'))).toBe(true);
    // searchable again: it goes, and says so
    expect(remove('job-24', home)).toBe(0);
  });

  it('the job is over: its removal leaves a mark first, a copy that starts later refuses (7) and makes no folder, and one that lands after the removal takes its file off again', async () => {
    const jobId = randomUUID();
    const home = mkdtempSync(join(dir, 'home-'));
    // no Inputs at all: the removal makes its mark (in Orbit's own folder, never in Inputs) and says gone
    expect(remove(jobId, home)).toBe(0);
    expect(existsSync(join(home, '.universe', 'ended', jobId))).toBe(true);
    expect(existsSync(join(home, 'Inputs'))).toBe(false);
    // a copy that only starts now refuses, and makes no folder
    const bin = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\nhead -c 5 /dev/zero > "$out"\n');
    chmodSync(join(bin, 'curl'), 0o755);
    const env = envOf(home, `${bin}:/usr/bin:/bin`);
    expect(spawnSync('sh', ['-c', copyCommand(jobId, 'a.zip', LINK, 5)], { env }).status).toBe(7);
    expect(existsSync(join(home, 'Inputs', jobId))).toBe(false);
    // another job is not blocked by it
    const other = randomUUID();
    expect(spawnSync('sh', ['-c', copyCommand(other, 'a.zip', LINK, 5)], { env }).status).toBe(0);
    expect(existsSync(join(home, 'Inputs', other, 'a.zip'))).toBe(true);
    // a copy already running when the removal comes: its removal takes the folder, and what lands after it is taken off by the copy itself
    const late = randomUUID();
    // The download says it has begun (the copy passed its first look at the mark) and waits until the test lets it land: the removal comes in between, whatever the machine's speed
    const began = join(bin, 'began');
    const go = join(bin, 'go');
    writeFileSync(join(bin, 'curl'), `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done\ntouch '${began}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\n# the download lands in a folder made again after the removal took it\nmkdir -p "$(dirname "$out")"\nhead -c 5 /dev/zero > "$out"\n`);
    let child: ReturnType<typeof spawn> | null = null;
    const running = new Promise<number | null>((resolve, reject) => {
      // its own process group, so the whole group (the shell and the stub with anything it started) can be ended
      child = spawn('sh', ['-c', copyCommand(late, 'a.zip', LINK, 5)], { env, detached: true });
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    // a spawn that fails rejects `running`: the rejection is read where it is awaited, never left unhandled before that
    running.catch(() => undefined);
    // a failing assertion below must never leave the shell child waiting for the gate: it is let go (and, failing that, killed) in every case
    const endGroup = () => {
      const pid = (child as ReturnType<typeof spawn> | null)?.pid;
      if (!pid) return;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // the group is already gone
      }
    };
    const killer = setTimeout(endGroup, 20000);
    let code: number | null = null;
    try {
      for (let i = 0; i < 500 && !existsSync(began); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(began)).toBe(true);
      expect(remove(late, home)).toBe(0);
    } finally {
      writeFileSync(go, '');
      try {
        code = await running;
      } finally {
        clearTimeout(killer);
        // nothing of the group is left behind, whatever the stub did (and whether the child ended or failed to start)
        endGroup();
      }
    }
    expect(code).toBe(7);
    expect(existsSync(join(home, 'Inputs', late))).toBe(false);
    expect(readdirSync(join(home, 'Inputs')).filter((name) => name === late)).toEqual([]);
  });

  it('marks of other jobs older than a day are taken off by the next removal, and never the fresh ones', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home, '.universe', 'ended'), { recursive: true });
    const old = randomUUID();
    const fresh = randomUUID();
    writeFileSync(join(home, '.universe', 'ended', old), '');
    writeFileSync(join(home, '.universe', 'ended', fresh), '');
    spawnSync('touch', ['-d', '3 days ago', join(home, '.universe', 'ended', old)]);
    expect(remove(randomUUID(), home)).toBe(0);
    expect(existsSync(join(home, '.universe', 'ended', old))).toBe(false);
    expect(existsSync(join(home, '.universe', 'ended', fresh))).toBe(true);
  });

  it('the clean-up of old marks never touches what is the person\'s own: nothing in Inputs is looked at, whatever its name (CodeRabbit on #1094)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home, 'Inputs', '.ended-folder'), { recursive: true });
    writeFileSync(join(home, 'Inputs', '.ended-notes.txt'), 'mine');
    // a personal file that is named exactly like an old mark, with their own words in it
    const asMark = `.ended-${randomUUID()}`;
    writeFileSync(join(home, 'Inputs', asMark), 'my private words');
    symlinkSync(join(home, 'Inputs', '.ended-notes.txt'), join(home, 'Inputs', '.ended-link'));
    const names = readdirSync(join(home, 'Inputs'));
    for (const name of names) spawnSync('touch', ['-h', '-d', '3 days ago', join(home, 'Inputs', name)]);
    expect(remove(randomUUID(), home)).toBe(0);
    for (const name of names) expect(existsSync(join(home, 'Inputs', name)) || spawnSync('test', ['-L', join(home, 'Inputs', name)]).status === 0).toBe(true);
    expect(readFileSync(join(home, 'Inputs', asMark), 'utf8')).toBe('my private words');
  });

  it('the mark is made without following a link: a link where the mark goes truncates nothing, and the removal says 3 (CodeRabbit on #1094)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const jobId = randomUUID();
    const target = join(home, 'precious.txt');
    writeFileSync(target, 'precious words');
    mkdirSync(join(home, '.universe', 'ended'), { recursive: true });
    symlinkSync(target, join(home, '.universe', 'ended', jobId));
    expect(remove(jobId, home)).toBe(3);
    expect(readFileSync(target, 'utf8')).toBe('precious words');
    // a link where Orbit's own folder goes is never written through either
    const home2 = mkdtempSync(join(dir, 'home-'));
    const outside = mkdtempSync(join(dir, 'outside-'));
    symlinkSync(outside, join(home2, '.universe'));
    expect(remove(jobId, home2)).toBe(3);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('says it could not tell (3) when the home folder cannot be entered, and removes nothing', () => {
    const file = join(dir, 'not-a-folder');
    writeFileSync(file, 'x');
    expect(remove('job-22', file)).toBe(3);
    expect(remove('job-22', join(dir, 'does-not-exist'))).toBe(3);
  });

  it('says 3 for a link where `Inputs` or the folder should be, and never follows it', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const outside = mkdtempSync(join(dir, 'outside-'));
    mkdirSync(join(outside, 'job-23'));
    writeFileSync(join(outside, 'job-23', 'keep.txt'), 'keep');
    spawnSync('ln', ['-s', outside, join(home, 'Inputs')]);
    expect(remove('job-23', home)).toBe(3);
    expect(readFileSync(join(outside, 'job-23', 'keep.txt'), 'utf8')).toBe('keep');
    const home2 = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home2, 'Inputs'));
    spawnSync('ln', ['-s', outside, join(home2, 'Inputs', 'job-24')]);
    expect(remove('job-24', home2)).toBe(3);
    expect(existsSync(join(outside, 'job-23', 'keep.txt'))).toBe(true);
  });

  it('says 3 when the folder is still there after the removal', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(home, 'Inputs', 'job-25'), { recursive: true });
    writeFileSync(join(home, 'Inputs', 'job-25', 'a.zip'), 'x');
    // a folder the machine will not let go: its parent cannot be written
    const bin = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(join(bin, 'rm'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'rm'), 0o755);
    expect(spawnSync('sh', ['-c', removeCommand('job-25')], { env: envOf(home, `${bin}:/usr/bin:/bin`) }).status).toBe(3);
    expect(existsSync(join(home, 'Inputs', 'job-25'))).toBe(true);
  });
});

describe('the list of files asked from a computer leaves the job copies out before it cuts at 201', () => {
  const dir = mkdtempSync(join(tmpdir(), 'list-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('a job copy never takes the place of one of the person’s files, and `more` stays true when one was cut', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const jobId = randomUUID();
    mkdirSync(join(home, 'Inputs', jobId), { recursive: true });
    writeFileSync(join(home, 'Inputs', jobId, 'copy.zip'), 'x');
    // the folder says it is Orbit's (the copy command makes this file)
    writeFileSync(join(home, 'Inputs', jobId, '.orbit-job'), '');
    // a folder of the person's that is only named like a uuid, with no mark of Orbit's in it, is theirs and stays in the list (CodeRabbit on #1094)
    const theirs = randomUUID();
    mkdirSync(join(home, 'Inputs', theirs), { recursive: true });
    writeFileSync(join(home, 'Inputs', theirs, 'notes.txt'), 'x');
    spawnSync('touch', ['-d', '2020-01-03', join(home, 'Inputs', theirs, 'notes.txt')]);
    // the person's own files under Inputs are theirs: they stay in the list
    mkdirSync(join(home, 'Inputs', 'mine'), { recursive: true });
    writeFileSync(join(home, 'Inputs', 'notes.txt'), 'x');
    writeFileSync(join(home, 'Inputs', 'mine', 'data.csv'), 'x');
    spawnSync('touch', ['-d', '2020-01-02', join(home, 'Inputs', 'notes.txt'), join(home, 'Inputs', 'mine', 'data.csv')]);
    // 201 of the person's own files, older than the copy (the copy is the newest file)
    for (let i = 0; i < 201; i++) {
      const path = join(home, `file-${String(i).padStart(3, '0')}.txt`);
      writeFileSync(path, 'x');
      spawnSync('touch', ['-d', '2020-01-01', path]);
    }
    const out = spawnSync('sh', ['-c', FILES_LIST_COMMAND], { env: envOf(home), encoding: 'utf8' }).stdout;
    expect(out.split('\n').filter(Boolean)).toHaveLength(201);
    expect(out).not.toContain(jobId);
    expect(out).not.toContain('copy.zip');
    expect(out).not.toContain('.orbit-job');
    // the person's own files under Inputs are in the list (newer than the 201 others), the job's copy is not
    expect(out).toContain('Inputs/notes.txt');
    expect(out).toContain(`Inputs/${theirs}/notes.txt`);
    expect(out).toContain('Inputs/mine/data.csv');
    const list = parseFilesList(out, new Date('2026-12-10T00:00:00Z'));
    expect(list.items).toHaveLength(200);
    expect(list.more).toBe(true);
    // and the list that was read keeps the person's uuid-named folder (nothing is dropped by the shape of a name)
    expect(list.items.map((entry) => entry.path)).toContain(`Inputs/${theirs}/notes.txt`);
  });

  it('a folder whose mark is a link is not Orbit\'s: its files stay in the list (the mark must be a real file of its own)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const id = randomUUID();
    mkdirSync(join(home, 'Inputs', id), { recursive: true });
    writeFileSync(join(home, 'Inputs', id, 'mine.txt'), 'x');
    writeFileSync(join(home, 'real-file'), 'x');
    symlinkSync(join(home, 'real-file'), join(home, 'Inputs', id, '.orbit-job'));
    const out = spawnSync('sh', ['-c', FILES_LIST_COMMAND], { env: envOf(home), encoding: 'utf8' }).stdout;
    expect(out).toContain(`Inputs/${id}/mine.txt`);
  });
});

describe('the copy folders no job owns any more (CodeRabbit round 6 on #1094: a restored snapshot can bring a removed copy back)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stray-'));
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const listed = (home: string) => {
    const done = spawnSync('sh', ['-c', strayListCommand()], { env: envOf(home), encoding: 'utf8' });
    return { status: done.status, names: done.stdout.split('\n').filter(Boolean) };
  };
  const take = (ids: string[], home: string) => spawnSync('sh', ['-c', strayRemoveCommand(ids)], { env: envOf(home), encoding: 'utf8' }).status;
  const folder = (home: string, id: string, marked = true) => {
    mkdirSync(join(home, 'Inputs', id), { recursive: true });
    writeFileSync(join(home, 'Inputs', id, 'a.zip'), 'x');
    if (marked) writeFileSync(join(home, 'Inputs', id, JOB_FOLDER_MARK), '');
  };
  afterAll(() => {
    spawnSync('chmod', ['-R', 'u+rwx', dir]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists only the marked folders named like an id, never a link, never what is not Orbit\'s (and removes nothing)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const marked = randomUUID();
    const personal = randomUUID();
    folder(home, marked);
    // the person's own folder that happens to be named like an id: it has no mark of Orbit's
    folder(home, personal, false);
    // a marked folder whose name is no id
    folder(home, 'my-pictures');
    // a link named like an id, to a folder with a mark: never followed
    const elsewhere = mkdtempSync(join(dir, 'elsewhere-'));
    writeFileSync(join(elsewhere, JOB_FOLDER_MARK), '');
    writeFileSync(join(elsewhere, 'keep.txt'), 'mine');
    symlinkSync(elsewhere, join(home, 'Inputs', randomUUID()));
    // a folder whose mark is a link
    const linkMark = randomUUID();
    mkdirSync(join(home, 'Inputs', linkMark));
    symlinkSync(join(elsewhere, 'keep.txt'), join(home, 'Inputs', linkMark, JOB_FOLDER_MARK));
    expect(listed(home)).toEqual({ status: 0, names: [marked] });
    expect(existsSync(join(home, 'Inputs', marked, 'a.zip'))).toBe(true);
    expect(readFileSync(join(elsewhere, 'keep.txt'), 'utf8')).toBe('mine');
  });

  it('a regular file the person named Inputs holds no job folder: nothing is listed or removed, and it does not stop the prepare (CodeRabbit round 10)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    writeFileSync(join(home, 'Inputs'), 'my notes');
    expect(listed(home)).toEqual({ status: 0, names: [] });
    expect(take([randomUUID()], home)).toBe(0);
    expect(readFileSync(join(home, 'Inputs'), 'utf8')).toBe('my notes');
    // the job's own removal says the same (its folder is not there), so the job does not stay on the cleanup list for ever (CodeRabbit round 12); the file is left as it is
    const job = randomUUID();
    expect(spawnSync('sh', ['-c', removeCommand(job)], { env: envOf(home), encoding: 'utf8' }).status).toBe(0);
    expect(readFileSync(join(home, 'Inputs'), 'utf8')).toBe('my notes');
    expect(existsSync(join(home, '.universe', 'ended', job))).toBe(true);
    // a link is still refused, and so is a folder that cannot be looked into
    const linked = mkdtempSync(join(dir, 'home-'));
    symlinkSync(home, join(linked, 'Inputs'));
    expect(spawnSync('sh', ['-c', removeCommand(randomUUID())], { env: envOf(linked), encoding: 'utf8' }).status).toBe(3);
    const link = mkdtempSync(join(dir, 'home-'));
    symlinkSync(home, join(link, 'Inputs'));
    expect(listed(link).status).toBe(3);
  });

  it('a listed folder that the job\'s own cleanup took meanwhile is gone, and nothing else is taken as gone (CodeRabbit round 10)', () => {
    // Looked at again for confirmed absence before it counts as left; a folder that is still there without the mark stays 3 (see above)
    expect(strayRemoveCommand([randomUUID()])).toContain('{ [ ! -e "$d" ] && [ ! -L "$d" ] || bad=1; continue; }');
  });

  it('removes exactly the folders it is given, and never a folder that appeared meanwhile or one that is no longer Orbit\'s', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const gone = randomUUID();
    const later = randomUUID();
    const unmarked = randomUUID();
    folder(home, gone);
    // a folder first there after the list was read: not in the names given, so never taken
    folder(home, later);
    // one that lost its mark since it was listed (not Orbit's to take any more): left alone, and not "gone"
    folder(home, unmarked, false);
    expect(take([gone], home)).toBe(0);
    expect(existsSync(join(home, 'Inputs', gone))).toBe(false);
    expect(existsSync(join(home, 'Inputs', later, 'a.zip'))).toBe(true);
    expect(take([unmarked], home)).toBe(3);
    expect(existsSync(join(home, 'Inputs', unmarked, 'a.zip'))).toBe(true);
    // a name that is no id is never put in the command
    expect(strayRemoveCommand(['x; rm -rf ~'])).toBe('exit 0');
    // a folder that is already gone is gone
    expect(take([gone], home)).toBe(0);
    // a link in the way is never followed
    const elsewhere = mkdtempSync(join(dir, 'elsewhere-'));
    writeFileSync(join(elsewhere, JOB_FOLDER_MARK), '');
    writeFileSync(join(elsewhere, 'keep.txt'), 'mine');
    const linked = randomUUID();
    symlinkSync(elsewhere, join(home, 'Inputs', linked));
    expect(take([linked], home)).toBe(3);
    expect(readFileSync(join(elsewhere, 'keep.txt'), 'utf8')).toBe('mine');
  });

  it('says 0 with nothing to do, and 3 when Inputs is a link', () => {
    const none = mkdtempSync(join(dir, 'home-'));
    expect(listed(none)).toEqual({ status: 0, names: [] });
    expect(take([randomUUID()], none)).toBe(0);
    const linked = mkdtempSync(join(dir, 'home-'));
    const outside = mkdtempSync(join(dir, 'outside-'));
    const id = randomUUID();
    mkdirSync(join(outside, id));
    writeFileSync(join(outside, id, JOB_FOLDER_MARK), '');
    symlinkSync(outside, join(linked, 'Inputs'));
    expect(listed(linked).status).toBe(3);
    expect(take([id], linked)).toBe(3);
    expect(existsSync(join(outside, id, JOB_FOLDER_MARK))).toBe(true);
  });

  (asRoot ? it.skip : it)('says 3 when Inputs cannot be read, or a folder named like an id cannot be looked into (a missing mark there proves nothing)', () => {
    const closed = mkdtempSync(join(dir, 'home-'));
    mkdirSync(join(closed, 'Inputs'));
    chmodSync(join(closed, 'Inputs'), 0o300);
    expect(listed(closed).status).toBe(3);
    chmodSync(join(closed, 'Inputs'), 0o700);
    const home = mkdtempSync(join(dir, 'home-'));
    const shut = randomUUID();
    folder(home, shut);
    chmodSync(join(home, 'Inputs', shut), 0o000);
    expect(listed(home).status).toBe(3);
    chmodSync(join(home, 'Inputs', shut), 0o700);
  });

  it('says in its own words that a folder is only taken out of an Inputs that can be written (the mark and the folder go together)', () => {
    expect(strayRemoveCommand([randomUUID()])).toContain('[ -w Inputs ] || { bad=1; continue; }');
    expect(removeCommand(randomUUID())).toContain('[ -w Inputs ]');
  });

  (asRoot ? it.skip : it)('an Inputs that cannot be written takes nothing out of a stray folder (it keeps its files and its mark), and the job\'s own removal keeps the mark', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const id = randomUUID();
    folder(home, id);
    chmodSync(join(home, 'Inputs'), 0o500);
    try {
      expect(take([id], home)).toBe(3);
      expect(existsSync(join(home, 'Inputs', id, 'a.zip'))).toBe(true);
      expect(existsSync(join(home, 'Inputs', id, JOB_FOLDER_MARK))).toBe(true);
      spawnSync('sh', ['-c', removeCommand(id)], { env: envOf(home), encoding: 'utf8' });
      // the folder cannot be taken out of Inputs, so its mark stays: the next sweep finds it again
      expect(existsSync(join(home, 'Inputs', id, JOB_FOLDER_MARK))).toBe(true);
    } finally {
      chmodSync(join(home, 'Inputs'), 0o700);
    }
  });

  (asRoot ? it.skip : it)('a listed folder that is already gone is gone (exit 0) even when Inputs cannot be written, while one that is there is not (exit 3)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const here = randomUUID();
    const gone = randomUUID();
    folder(home, here);
    chmodSync(join(home, 'Inputs'), 0o500);
    try {
      expect(take([gone], home)).toBe(0);
      expect(take([gone, here], home)).toBe(3);
      expect(existsSync(join(home, 'Inputs', here, JOB_FOLDER_MARK))).toBe(true);
    } finally {
      chmodSync(join(home, 'Inputs'), 0o700);
    }
  });

  (asRoot ? it.skip : it)('a folder it cannot empty stays marked and listed, so the next sweep finds it again (everything goes before the mark)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const stuck = randomUUID();
    folder(home, stuck);
    mkdirSync(join(home, 'Inputs', stuck, 'sub'));
    writeFileSync(join(home, 'Inputs', stuck, 'sub', 'b.txt'), 'x');
    chmodSync(join(home, 'Inputs', stuck, 'sub'), 0o555);
    expect(take([stuck], home)).toBe(3);
    expect(existsSync(join(home, 'Inputs', stuck, JOB_FOLDER_MARK))).toBe(true);
    expect(existsSync(join(home, 'Inputs', stuck, 'a.zip'))).toBe(false);
    expect(listed(home)).toEqual({ status: 0, names: [stuck] });
    // once it can be emptied the folder goes
    chmodSync(join(home, 'Inputs', stuck, 'sub'), 0o755);
    expect(take([stuck], home)).toBe(0);
    expect(existsSync(join(home, 'Inputs', stuck))).toBe(false);
  });

  (asRoot ? it.skip : it)('a folder that cannot be read keeps its mark (a failed look is not an empty folder), so the next sweep still finds it', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const hidden = randomUUID();
    folder(home, hidden);
    // writable and searchable, but not readable: nothing can be listed in it
    chmodSync(join(home, 'Inputs', hidden), 0o300);
    expect(take([hidden], home)).toBe(3);
    chmodSync(join(home, 'Inputs', hidden), 0o700);
    expect(existsSync(join(home, 'Inputs', hidden, JOB_FOLDER_MARK))).toBe(true);
    expect(listed(home)).toEqual({ status: 0, names: [hidden] });
  });

  it('a removal whose end mark cannot be renewed says 3 (the mark would age out and a later copy would not be fenced)', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const jobId = randomUUID();
    folder(home, jobId);
    const bin = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(join(bin, 'touch'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'touch'), 0o755);
    expect(spawnSync('sh', ['-c', removeCommand(jobId)], { env: envOf(home, `${bin}:/usr/bin:/bin`) }).status).toBe(3);
    // the same removal with a touch that works is 0
    expect(spawnSync('sh', ['-c', removeCommand(jobId)], { env: envOf(home) }).status).toBe(0);
  });

  it('the mark goes last in the job\'s own removal too, and a repeat of it keeps and renews its own end mark while it clears the old marks of others', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const jobId = randomUUID();
    folder(home, jobId);
    const own = join(home, '.universe', 'ended', jobId);
    const other = join(home, '.universe', 'ended', randomUUID());
    mkdirSync(join(home, '.universe', 'ended'), { recursive: true });
    writeFileSync(own, '');
    writeFileSync(other, '');
    // both look two days old
    spawnSync('touch', ['-d', '2 days ago', own, other]);
    expect(spawnSync('sh', ['-c', removeCommand(jobId)], { env: envOf(home) }).status).toBe(0);
    expect(existsSync(join(home, 'Inputs', jobId))).toBe(false);
    expect(existsSync(other)).toBe(false);
    expect(existsSync(own)).toBe(true);
    // renewed: no longer older than a day
    expect(spawnSync('find', [own, '-mmin', '-60'], { encoding: 'utf8' }).stdout.trim()).toBe(own);
  });
});

run('the sweep of stray copy folders asks the computer first, then the database, and takes only what no job still going owns', () => {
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
  });

  it('removes, by name, only the listed folders whose job is not going (a job that is over, or none of this Brick\'s), and says whether the machine answered 0', async () => {
    const sara = await owner('straysweep');
    const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Another', origin: { kind: 'dm', ref: CHAT } });
    if (!first.ok) throw new Error('the job did not start');
    await finishJob(first.job.id, 'failed', new Date(), null, 'ours');
    const going = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Open it', origin: { kind: 'dm', ref: CHAT } });
    if (!going.ok) throw new Error('the second job did not start');
    const overId = first.job.id;
    const unknown = randomUUID();
    fake.execAnswer = (command) => (command === strayListCommand() ? { stdout: `${overId}\n${going.job.id}\n${unknown}\nnot-an-id\n`, exitCode: 0 } : {});
    fake.commands.length = 0;
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1')).toBe(true);
    expect(fake.commands.map((entry) => entry.command)).toEqual([strayListCommand(), strayRemoveCommand([overId, unknown])]);
    expect(fake.commands[1].command).not.toContain(going.job.id);
    // nothing listed: nothing more is asked
    fake.execAnswer = () => ({ stdout: '', exitCode: 0 });
    fake.commands.length = 0;
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1')).toBe(true);
    expect(fake.commands).toHaveLength(1);
    // only jobs still going are listed: nothing is removed
    fake.execAnswer = () => ({ stdout: `${going.job.id}\n`, exitCode: 0 });
    fake.commands.length = 0;
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1')).toBe(true);
    expect(fake.commands).toHaveLength(1);
  });

  it('is no answer of 0 when the list, the removal, or the time fails', async () => {
    const sara = await owner('straysweep2');
    const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Another', origin: { kind: 'dm', ref: CHAT } });
    if (!first.ok) throw new Error('the job did not start');
    await finishJob(first.job.id, 'failed', new Date(), null, 'ours');
    const overId = first.job.id;
    fake.execAnswer = () => ({ exitCode: 3 });
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1')).toBe(false);
    fake.execAnswer = () => {
      throw new Error('no answer');
    };
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1')).toBe(false);
    // listed, but the removal says 3
    fake.execAnswer = (command) => (command === strayListCommand() ? { stdout: `${overId}\n`, exitCode: 0 } : { exitCode: 3 });
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1')).toBe(false);
    // a time that is up before the removal
    fake.execAnswer = (command) => (command === strayListCommand() ? { stdout: `${overId}\n`, exitCode: 0 } : {});
    const times = [0, 0, 10_000_000];
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1', 5_000, () => times.shift() ?? 10_000_000)).toBe(false);
  });

  // --- CodeRabbit round 8 on #1095 ---

  it('a list that was cut short is no answer of 0: what is not shown is not known to be gone, and nothing is removed', async () => {
    const sara = await owner('straytruncated');
    const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Another', origin: { kind: 'dm', ref: CHAT } });
    if (!first.ok) throw new Error('the job did not start');
    await finishJob(first.job.id, 'failed', new Date(), null, 'ours');
    fake.execAnswer = (command) => (command === strayListCommand() ? { stdout: `${first.job.id}\n`, exitCode: 0, truncated: true } : {});
    fake.commands.length = 0;
    expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1')).toBe(false);
    expect(fake.commands.map((entry) => entry.command)).toEqual([strayListCommand()]);
  });

  it('the look at the jobs is held to the one budget: a database that answers after it is no answer, and no removal is sent', async () => {
    const sara = await owner('straylate');
    const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Another', origin: { kind: 'dm', ref: CHAT } });
    if (!first.ok) throw new Error('the job did not start');
    await finishJob(first.job.id, 'failed', new Date(), null, 'ours');
    fake.execAnswer = (command) => (command === strayListCommand() ? { stdout: `${first.job.id}\n`, exitCode: 0 } : {});
    fake.commands.length = 0;
    const spy = jest.spyOn(prisma.computerJob, 'findMany').mockImplementation((() => new Promise((resolve) => setTimeout(() => resolve([]), 1_600))) as never);
    try {
      const started = Date.now();
      expect(await sweepStrayInputs(sara.brickId, fake, 'ref-1', 1_000)).toBe(false);
      // it gave up at its budget, not when the database came back
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      spy.mockRestore();
    }
    expect(fake.commands.map((entry) => entry.command)).toEqual([strayListCommand()]);
  });

  it('an empty list that comes back after the time was up is no answer of 0 either', async () => {
    const sara = await owner('straylateempty');
    let now = 0;
    const provider = {
      exec: async () => {
        now += 10_000;
        return { stdout: '', exitCode: 0 };
      },
    };
    expect(await sweepStrayInputs(sara.brickId, provider, 'ref-1', 5_000, () => now)).toBe(false);
    // in time, the same empty answer is nothing left
    now = 0;
    const quick = { exec: async () => ({ stdout: '', exitCode: 0 }) };
    expect(await sweepStrayInputs(sara.brickId, quick, 'ref-1', 5_000, () => now)).toBe(true);
  });

  it('a removal that comes back after the time was up is no answer of 0, and each removal is given only the time that is left', async () => {
    const sara = await owner('strayslowremoval');
    const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Another', origin: { kind: 'dm', ref: CHAT } });
    if (!first.ok) throw new Error('the job did not start');
    await finishJob(first.job.id, 'failed', new Date(), null, 'ours');
    let now = 0;
    const timeouts: Array<number | undefined> = [];
    const provider = {
      exec: async (_ref: string, command: string, options?: { timeoutMs?: number }) => {
        timeouts.push(options?.timeoutMs);
        if (command === strayListCommand()) {
          now += 1_000;
          return { stdout: `${first.job.id}\n`, exitCode: 0 };
        }
        // the removal takes longer than all that was left
        now += 10_000;
        return { stdout: '', exitCode: 0 };
      },
    };
    expect(await sweepStrayInputs(sara.brickId, provider, 'ref-1', 5_000, () => now)).toBe(false);
    // the list was given the budget, the removal what was left of it after the list
    expect(timeouts).toEqual([5_000, 4_000]);
  });
  it('a listing that came back after the time was up starts no look at the jobs (CodeRabbit round 12)', async () => {
    const sara = await owner('straylatelist');
    const other = randomUUID();
    let now = 0;
    const looked = jest.spyOn(prisma.computerJob, 'findMany');
    try {
      const provider = {
        exec: async () => {
          now += 10_000;
          return { stdout: `${other}\n`, exitCode: 0 };
        },
      };
      expect(await sweepStrayInputs(sara.brickId, provider, 'ref-1', 5_000, () => now)).toBe(false);
      expect(looked).not.toHaveBeenCalled();
    } finally {
      looked.mockRestore();
    }
  });
});
