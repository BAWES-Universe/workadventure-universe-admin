/**
 * A Brick looks at its own computer to answer its owner (Khalid, 23 Dec; lib/computer-look), against a real database: POST /api/bots/:id/computer-look. The pretend provider
 * runs Orbit's real commands with `sh` against a throwaway home folder. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-look-db.test.ts --runInBand
 */
/** @jest-environment node */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn(), addBreadcrumb: jest.fn(), withScope: jest.fn(), getClient: jest.fn(() => undefined), flush: jest.fn(async () => true) }));

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { finishJob, giveComputer, startJob } from '@/lib/computer';
import { holdScreenWrites, readBesideJob, resetScreenHomeForTests, untilScreenWritten } from '@/lib/computer-screen-home';
import { POST } from '@/app/api/bots/[id]/computer-look/route';
import { LOOKS_A_MINUTE, resetLooksForTests } from '@/lib/computer-look';
import { saveMeterSettings } from '@/lib/meter';
import { LOOK_TIMING, resetLookMarksForTests, underLookLock, untilLookedElsewhere, withLooksHeldOff } from '@/lib/computer-look-lock';
import { connect, createServer, type Socket } from 'node:net';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date();
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const people: string[] = [];
let made = 0;
let home: string;
let provider: FakeComputerProvider;
const env = process.env.COMPUTER_PROVIDER;

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  await giveComputer(brick.id, user.id);
  return { id: user.id, uuid: unique, brickId: brick.id };
}
type Who = { id: string; uuid: string; brickId: string };

async function ask(brickId: string, userId: string, query = '') {
  const given: Record<string, unknown> = Object.fromEntries(new URLSearchParams(query));
  if ('isGuest' in given) given.isGuest = given.isGuest === 'true';
  if ('offset' in given) given.offset = Number(given.offset);
  if (typeof given.allow === 'string') given.allow = JSON.parse(given.allow);
  const request = new NextRequest(`http://orbit.test/api/bots/${brickId}/computer-look`, { method: 'POST', body: JSON.stringify({ userId, ...given }) });
  const response = await POST(request, { params: Promise.resolve({ id: brickId }) });
  return { status: response.status, body: await response.json() };
}
const look = async (who: Who, query = '') => (await ask(who.brickId, who.uuid, query)).body;

const looks = () => provider.commands.filter((entry) => entry.command.includes('python3 -I -')).length;

async function working(who: Who, title = 'Make a remix') {
  const started = await startJob({ botId: who.brickId, personId: who.id, title, brief: 'Remix my song at 92 bpm' }, NOW);
  if (!started.ok) throw new Error('did not start');
  return started.job;
}

run('a Brick looks at its own computer, in a real database', () => {
  beforeAll(async () => {
    process.env.COMPUTER_PROVIDER = 'fake';
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
  });
  beforeEach(() => {
    resetScreenHomeForTests();
    resetLooksForTests();
    home = mkdtempSync(join(tmpdir(), 'look-db-'));
    mkdirSync(join(home, 'Outputs'), { recursive: true });
    mkdirSync(join(home, '.universe'), { recursive: true });
    writeFileSync(join(home, '.universe/relay.json'), '{"key":"cjt_shouldneverbeseen"}');
    writeFileSync(join(home, 'My Song.mp3'), Buffer.from([73, 68, 51, 0, 1, 2]));
    writeFileSync(join(home, 'Outputs/notes.txt'), 'the tempo is 92\npassword: hunter22\n');
    provider = new FakeComputerProvider();
    provider.execAnswer = async (command: string) => {
      if (command === 'universe-clean') return { stdout: 'cleaned=1\n' };
      if (!command.includes('python3 -I -') && !command.startsWith('HOME_DIR=')) return {};
      return { stdout: execFileSync('sh', ['-c', command], { env: { ...process.env, HOME: home }, encoding: 'utf8' }) };
    };
    setComputerProviderForTests(provider);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  afterAll(async () => {
    await prisma.computerGiveBackDecision.deleteMany({ where: { personId: { in: people } } });
    await prisma.computerRefundObligation.deleteMany({ where: { personId: { in: people } } });
    await prisma.computerJobFile.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.computerStartMark.deleteMany({});
    await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
    await prisma.meterEvent.deleteMany({});
    await prisma.meterReservation.deleteMany({});
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env;
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('while a job has it awake: the files as they are now, what is installed, and what a file says, with a password file asked about first and every hidden file left out', async () => {
    const khalid = await person('live');
    await working(khalid);
    const overview = await look(khalid);
    expect(overview).toMatchObject({ mine: true, now: true, notNow: null, computer: { has: true, state: 'working' } });
    expect(overview.files.source).toBe('now');
    expect(overview.files.items.map((item: { path: string }) => item.path).sort()).toEqual(['My Song.mp3', 'Outputs/notes.txt']);
    expect(overview.inventory).toMatchObject({ homeFiles: 2 });
    expect(overview.inventoryNow).toBe(true);
    expect(overview.jobs).toMatchObject([{ title: 'Make a remix', status: 'running' }]);

    // The notes mention a password: nothing of them is read or quoted until the person says yes
    const closed = await look(khalid, `&view=read&path=${encodeURIComponent('Outputs/notes.txt')}`);
    expect(closed.file).toMatchObject({ path: 'Outputs/notes.txt', needsYes: true });
    expect(closed.closed).toEqual([{ path: 'Outputs/notes.txt', sha256: closed.file.sha256 }]);
    expect(JSON.stringify(closed)).not.toContain('tempo is');
    const unasked = await look(khalid, '&view=search&query=tempo');
    expect(unasked).toMatchObject({ matches: [], closed: closed.closed });
    const allow = `&allow=${encodeURIComponent(JSON.stringify(closed.closed))}`;
    const file = await look(khalid, `&view=read&path=${encodeURIComponent('Outputs/notes.txt')}${allow}`);
    expect(file.file.text).toBe('the tempo is 92\n[a line with a password or key is not shown]\n');
    expect(file.closed).toBeUndefined();
    expect((await ask(khalid.brickId, khalid.uuid, `&view=read&path=notes&allow=${encodeURIComponent('[{"path":"Outputs/notes.txt","sha256":"yes"}]')}`)).status).toBe(400);
    const hidden = await look(khalid, `&view=read&path=${encodeURIComponent('.universe/relay.json')}`);
    expect(hidden.file).toEqual({ path: '.universe/relay.json', missing: true });
    expect(JSON.stringify([overview, file, hidden])).not.toContain('cjt_');

    const found = await look(khalid, `&view=search&query=tempo${allow}`);
    expect(found.matches).toEqual([{ path: 'Outputs/notes.txt', line: 1, text: 'the tempo is 92' }]);
    const jobs = await look(khalid, '&view=jobs&query=remix');
    expect(jobs.jobs[0].details.asked).toBe('Remix my song at 92 bpm');
  });

  it('asleep after the job: answered from what was kept when it ended, and nothing is sent to the computer', async () => {
    const khalid = await person('asleep');
    const job = await working(khalid);
    await finishJob(job.id, 'done', minutes(1));
    const sent = provider.commands.length;
    const files = await look(khalid, '&view=files&query=mp3');
    expect(files).toMatchObject({ now: false, notNow: 'asleep', files: { source: 'last_job', count: 1 } });
    expect(files.files.items[0].path).toBe('My Song.mp3');
    const overview = await look(khalid);
    expect(overview.inventory).toMatchObject({ homeFiles: 2 });
    const file = await look(khalid, `&view=read&path=${encodeURIComponent('My Song.mp3')}`);
    expect(file.file).toMatchObject({ path: 'My Song.mp3', bytes: 6 });
    expect(file.file.text).toBeUndefined();
    expect(provider.commands.length).toBe(sent);
  });

  it('the files were listed but what runs could not be read: the list kept from the last job is given with its own time, not as now', async () => {
    const khalid = await person('stale');
    await finishJob((await working(khalid)).id, 'done', minutes(1));
    await untilScreenWritten(khalid.brickId);
    const kept = (await look(khalid)).inventory;
    await working(khalid, 'Another remix');
    const answer = provider.execAnswer!;
    const system = Buffer.from(JSON.stringify({ verb: 'system' })).toString('base64');
    provider.execAnswer = async (command: string) => (command.includes(system) ? {} : answer(command));
    resetLooksForTests();
    const overview = await look(khalid);
    expect(overview).toMatchObject({ now: true, inventoryNow: false, files: { source: 'now' } });
    expect(overview.inventory.takenAt).toBe(kept.takenAt);
  });

  it('says how long a file plays only while it is the file that was measured', async () => {
    const khalid = await person('lengths');
    const wav = (rate: number) => {
      const data = Buffer.alloc(32000);
      const head = Buffer.alloc(44);
      head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
      head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28);
      head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
      return Buffer.concat([head, data]);
    };
    const path = join(home, 'Outputs/beat.wav');
    writeFileSync(path, wav(8000));
    utimesSync(path, 1_700_000_000, 1_700_000_000);
    await finishJob((await working(khalid)).id, 'done', minutes(1));
    await untilScreenWritten(khalid.brickId);
    await working(khalid, 'Change the beat');
    const beat = async () => (await look(khalid, '&view=files&query=beat')).files.items[0];
    expect(await beat()).toMatchObject({ seconds: 2 });
    // The same name and size, another sound
    writeFileSync(path, wav(16000));
    utimesSync(path, 1_700_000_100, 1_700_000_100);
    expect((await beat()).seconds).toBeUndefined();
  });

  it('a rest or a take-over on another server waits for a look that is sending', async () => {
    const khalid = await person('elsewhere');
    await working(khalid);
    const answer = provider.execAnswer!;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let sending = false;
    provider.execAnswer = async (command: string) => {
      if (command.includes('python3 -I -')) { sending = true; await gate; }
      return answer(command);
    };
    const looking = look(khalid);
    while (!sending) await new Promise((resolve) => setTimeout(resolve, 20));
    let waited = false;
    const wait = untilLookedElsewhere(khalid.brickId).then(() => { waited = true; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(waited).toBe(false);
    open();
    await looking;
    await wait;
    expect(waited).toBe(true);
  });

  it('nothing is sent while a fence runs on any server, also one that marks nothing on the row', async () => {
    const khalid = await person('fenced');
    await working(khalid);
    const before = looks();
    const during = await withLooksHeldOff(khalid.brickId, () => look(khalid));
    expect(during).toMatchObject({ now: false, notNow: 'changing_hands' });
    expect(looks()).toBe(before);
    expect(await look(khalid)).toMatchObject({ now: true });
  });

  const marks = async () => Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n);

  /** Marks are let go of behind the answer: wait for the database to show it. */
  const settled = async (count: number) => {
    for (let tries = 0; (await marks()) !== count && tries < 300; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await marks()).toBe(count);
  };

  /** The marks once those let go of behind an earlier answer are gone: the count has to hold still. */
  const baseline = async () => {
    let count = await marks();
    for (let since = Date.now(); Date.now() - since < 500;) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const now = await marks();
      if (now !== count) [count, since] = [now, Date.now()];
    }
    return count;
  };

  it('any number of fences and looks run at once, none waits for another, and nothing stays held', async () => {
    const before = await baseline();
    let inside = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const stay = async () => { inside++; await gate; return 'done'; };
    const all = [
      ...Array.from({ length: 12 }, (_, n) => withLooksHeldOff(`many-${n % 3}`, stay)),
      ...Array.from({ length: 12 }, (_, n) => underLookLock(`other-${n % 3}`, stay)),
    ];
    while (inside < 24) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await marks()).toBeGreaterThan(before);
    open();
    expect(await Promise.all(all)).toEqual(Array(24).fill('done'));
    await settled(before);
  });

  it('two looks at once never read each other as a fence', async () => {
    const answers = await Promise.all(Array.from({ length: 20 }, () => underLookLock('same-brick', async () => 'sent')));
    expect(answers).toEqual(Array(20).fill('sent'));
  });

  it('a fence that fails still says why, and runs once', async () => {
    let times = 0;
    const before = await baseline();
    await expect(withLooksHeldOff('no-such-brick', async () => { times++; throw new Error('fence broke'); })).rejects.toThrow('fence broke');
    expect(times).toBe(1);
    await settled(before);
  });

  it('a look that a fence turned away leaves nothing behind', async () => {
    const before = await baseline();
    await withLooksHeldOff('turned-brick', async () => expect(await underLookLock('turned-brick', async () => 'sent')).toBe('fenced'));
    await new Promise((resolve) => setTimeout(resolve, 500));
    await settled(before);
  });

  it('a lost connection takes its live marks again, and leaves none behind', async () => {
    const before = await baseline();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let inside = false;
    const running = withLooksHeldOff('lost-brick', async () => { inside = true; await gate; return 'done'; });
    while (!inside) await new Promise((resolve) => setTimeout(resolve, 20));
    await prisma.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // Still fenced, on a new connection
    expect(await underLookLock('lost-brick', async () => 'sent')).toBe('fenced');
    open();
    expect(await running).toBe('done');
    await settled(before);
    expect(await underLookLock('lost-brick', async () => 'sent')).toBe('sent');
  });

  it('a connection that stops answering delays nothing for ever, and leaves no mark behind', async () => {
    const before = await baseline();
    const way = await quietable();
    try {
      expect(await underLookLock('quiet-brick', async () => 'sent')).toBe('sent');
      await settled(before);

      // A mark is held when the database goes quiet: letting go of it does not delay the answer
      let began = 0;
      expect(await underLookLock('quiet-brick', async () => { way.quiet(true); began = Date.now(); return 'sent'; })).toBe('sent');
      expect(Date.now() - began).toBeLessThan(1_000);

      // A fence still starts, and a look says it cannot be marked, in bounded time
      began = Date.now();
      expect(await withLooksHeldOff('quiet-brick', async () => 'fenced anyway')).toBe('fenced anyway');
      await expect(underLookLock('quiet-brick', async () => 'sent')).rejects.toThrow();
      expect(Date.now() - began).toBeLessThan(25_000);

      way.quiet(false);
      await settled(before);
      expect(await underLookLock('quiet-brick', async () => 'sent')).toBe('sent');
    } finally {
      way.close();
    }
  }, 60_000);

  it('a look whose mark was lost sends nothing more', async () => {
    await underLookLock('lost-send', async (inTime) => {
      expect(inTime()).toBe(true);
      await prisma.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      for (let i = 0; i < 100 && inTime(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(inTime()).toBe(false);
    });
  });

  it('a fence whose mark cannot be taken on its own connection is still seen by other servers', async () => {
    const direct = process.env.DATABASE_URL!;
    const nowhere = new URL(direct);
    nowhere.port = '1';
    // The test before this one lost its connection, and taking its marks again may still be on the way: a connection opened then, to the right address, would be used here
    expect(await baseline()).toBe(0);
    await resetLookMarksForTests();
    process.env.DATABASE_URL = nowhere.toString();
    const marks = async () => (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n;
    try {
      let during = 0;
      expect(await withLooksHeldOff('unmarked-brick', async () => { during = await marks(); return 'fenced anyway'; })).toBe('fenced anyway');
      expect(during).toBe(1);
      expect(await marks()).toBe(0);
    } finally {
      process.env.DATABASE_URL = direct;
    }
  }, 20_000);

  it('the marking connection is closed once it has had nothing to hold for a while, and the next look opens another', async () => {
    await resetLookMarksForTests();
    const marks = async () => (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n;
    // The very connection that holds the mark, told by its own id: other test files leave connections of theirs open
    const holder = async () => (await prisma.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0]?.pid;
    const open = async (pid: number) => (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${pid}`)[0].n;
    const before = LOOK_TIMING.idleMs;
    LOOK_TIMING.idleMs = 200;
    try {
      let first = 0;
      expect(await underLookLock('idle-brick', async () => { first = (await holder()) ?? 0; return 'sent'; })).toBe('sent');
      expect(first).toBeGreaterThan(0);
      for (let i = 0; i < 100 && (await open(first)) > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await open(first)).toBe(0);
      let held = 0;
      let second = 0;
      await underLookLock('idle-brick', async () => { held = await marks(); second = (await holder()) ?? 0; return 'again'; });
      expect(held).toBe(1);
      expect(second).not.toBe(first);
      // The lock is let go after the look returns
      await settled(0);
    } finally {
      LOOK_TIMING.idleMs = before;
    }
  });

  /** Runs `run` while no new marking connection can be made (the pool's own connections go on). */
  async function cutOff(run: (marks: () => Promise<number>) => Promise<void>) {
    const direct = process.env.DATABASE_URL!;
    const nowhere = new URL(direct);
    nowhere.port = '1';
    const marks = async () => (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n;
    try {
      await run(async () => { process.env.DATABASE_URL = nowhere.toString(); return marks(); });
    } finally {
      process.env.DATABASE_URL = direct;
    }
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('a mark lost while its look runs, with no way back, is held by the pool until the look ends', async () => {
    await resetLookMarksForTests();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const running = underLookLock('cut-off-brick', async () => { started = true; await gate; return 'sent'; });
    for (let i = 0; i < 100 && !started; i++) await pause(20);
    await cutOff(async (marks) => {
      await marks();
      await prisma.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      await pause(600);
      expect(await marks()).toBe(1);
      let over = false;
      const waiting = untilLookedElsewhere('cut-off-brick').then(() => { over = true; });
      await pause(1_200);
      expect(over).toBe(false);
      release();
      expect(await running).toBe('sent');
      await waiting;
      expect(await marks()).toBe(0);
    });
  }, 20_000);

  it('a fence is held twice: losing the marking connection, with no way back, leaves no moment without its mark', async () => {
    await resetLookMarksForTests();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const running = withLooksHeldOff('cut-off-fence', async () => { started = true; await gate; return 'done'; });
    for (let i = 0; i < 100 && !started; i++) await pause(20);
    await cutOff(async (marks) => {
      for (let i = 0; i < 100 && (await marks()) !== 2; i++) await pause(20);
      expect(await marks()).toBe(2);
      // The marking connection only (idle): the pool's holds its mark inside a transaction
      await prisma.$queryRaw`SELECT pg_terminate_backend(a.pid) FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid WHERE l.locktype = 'advisory' AND a.datname = current_database() AND a.state = 'idle'`;
      for (let i = 0; i < 20; i++) {
        expect(await marks()).toBe(1);
        await pause(20);
      }
      release();
      expect(await running).toBe('done');
      await pause(300);
      expect(await marks()).toBe(0);
    });
  }, 20_000);

  it('many fences whose marks cannot be taken never use up the pool', async () => {
    await resetLookMarksForTests();
    await cutOff(async (marks) => {
      await marks();
      const answers = await Promise.all(Array.from({ length: 15 }, (_, n) => withLooksHeldOff(`full-${n}`, async () => {
        await pause(200);
        await prisma.$queryRaw`SELECT 1`;
        return 'done';
      })));
      expect(answers).toEqual(Array(15).fill('done'));
      expect(await marks()).toBe(0);
    });
  }, 30_000);

  it('a fence that found every pool hold taken is marked as soon as one is free', async () => {
    await resetLookMarksForTests();
    await cutOff(async (marks) => {
      await marks();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const first = [1, 2, 3].map((n) => withLooksHeldOff(`first-${n}`, () => gate));
      for (let i = 0; i < 100 && (await marks()) < 3; i++) await pause(50);
      let finish: () => void = () => undefined;
      const later = new Promise<void>((resolve) => { finish = resolve; });
      let inside = false;
      const fourth = withLooksHeldOff('fourth', () => { inside = true; return later; });
      for (let i = 0; i < 200 && !inside; i++) await pause(50);
      // It was not kept waiting for a hold
      expect(inside).toBe(true);
      expect(await marks()).toBe(3);
      release();
      await Promise.all(first);
      await pause(1_200);
      expect(await marks()).toBe(1);
      finish();
      await fourth;
      expect(await marks()).toBe(0);
    });
  }, 30_000);

  it('nothing is read while a person has the computer', async () => {
    const khalid = await person('held-by-them');
    await working(khalid);
    await prisma.brickComputer.update({ where: { botId: khalid.brickId }, data: { controlState: 'human_ready' } });
    const before = looks();
    for (const query of ['', '&view=files', '&view=read&path=Outputs%2Fnotes.txt', '&view=search&query=tempo']) {
      expect(await look(khalid, query)).toMatchObject({ now: false, notNow: 'person_has_it' });
    }
    expect(looks()).toBe(before);
  });

  it.each([
    ['is still with them', { controlState: 'human_ready' }, 'person_has_it'],
    ['went to them and came back', { controlState: 'agent' }, 'changing_hands'],
  ])('what a command saw is dropped when control moved while it ran and %s', async (name, data, notNow) => {
    const khalid = await person(`moved-${notNow}`);
    await working(khalid);
    const answer = provider.execAnswer!;
    provider.execAnswer = async (command: string) => {
      const result = await answer(command);
      if (command.includes('python3 -I -')) await prisma.brickComputer.update({ where: { botId: khalid.brickId }, data: { ...data, controlEpoch: { increment: 2 } } });
      return result;
    };
    const seen = await look(khalid, '&view=read&path=Outputs%2Fnotes.txt');
    expect(seen).toMatchObject({ now: false, notNow });
    expect(JSON.stringify(seen)).not.toContain('tempo is');
  });

  /** A way to the database that can go quiet: what is on a quiet socket is passed nowhere, and nothing is closed. */
  async function quietable() {
    const real = new URL(process.env.DATABASE_URL!);
    const sockets: { near: Socket; far: Socket; quiet: boolean; waiting: (() => void)[] }[] = [];
    let all = false;
    const proxy = createServer((near) => {
      const far = connect(Number(real.port || 5432), real.hostname);
      const one = { near, far, quiet: false, waiting: [] as (() => void)[] };
      sockets.push(one);
      for (const [from, to] of [[near, far], [far, near]]) {
        from.on('data', (chunk) => { if (!all && !one.quiet) to.write(chunk); });
        from.on('error', () => undefined);
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const through = new URL(process.env.DATABASE_URL!);
    through.hostname = '127.0.0.1';
    through.port = String((proxy.address() as { port: number }).port);
    const direct = process.env.DATABASE_URL;
    resetLookMarksForTests();
    process.env.DATABASE_URL = through.toString();
    return {
      /** The connections made so far go quiet; new ones work. */
      quietOnes: () => sockets.forEach((one) => { one.quiet = true; }),
      quiet: (on: boolean) => { all = on; },
      close: () => {
        process.env.DATABASE_URL = direct;
        resetLookMarksForTests();
        sockets.forEach((one) => { one.near.destroy(); one.far.destroy(); });
        proxy.close();
      },
    };
  }

  it('a connection that had died quietly does not leave a fence unmarked', async () => {
    const before = await baseline();
    const way = await quietable();
    try {
      await underLookLock('dead-brick', async () => 'sent');
      await settled(before);
      way.quietOnes();
      expect(await withLooksHeldOff('dead-brick', async () => underLookLock('dead-brick', async () => 'sent'))).toBe('fenced');
    } finally {
      way.close();
    }
  }, 60_000);

  it('a wait for looks gives up soon when the database will not say', async () => {
    const down = jest.spyOn(prisma, '$queryRaw').mockRejectedValue(new Error('the database is down'));
    const from = Date.now();
    try {
      await untilLookedElsewhere('unknown-brick');
    } finally {
      down.mockRestore();
    }
    // It kept asking for a while (not knowing is not "no look"), but not for the whole of a look's time
    expect(Date.now() - from).toBeGreaterThanOrEqual(5_000);
    expect(Date.now() - from).toBeLessThan(12_000);
  }, 30_000);

  it('a look whose connection is lost is still waited for', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let inside = false;
    const looking = underLookLock('dropped-brick', async () => { inside = true; await gate; return 'sent'; });
    while (!inside) await new Promise((resolve) => setTimeout(resolve, 20));
    await prisma.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    let waited = false;
    const wait = untilLookedElsewhere('dropped-brick').then(() => { waited = true; });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(waited).toBe(false);
    open();
    await looking;
    await wait;
  }, 30_000);

  it('a computer the provider says is asleep is not sent a command (a command would wake it)', async () => {
    const khalid = await person('dozed');
    await working(khalid);
    jest.spyOn(provider, 'awake').mockResolvedValue(false);
    const before = looks();
    expect(await look(khalid)).toMatchObject({ now: false, notNow: 'asleep' });
    expect(looks()).toBe(before);
  });

  it.each(['fencing', 'returning'])('nothing is read while control is %s', async (controlState) => {
    const khalid = await person(`c-${controlState}`);
    await working(khalid);
    await prisma.brickComputer.update({ where: { botId: khalid.brickId }, data: { controlState } });
    const before = looks();
    expect(await look(khalid)).toMatchObject({ now: false, notNow: 'changing_hands' });
    expect(looks()).toBe(before);
  });

  it('the take-over fence starts no read, and waits for one that is running', async () => {
    const khalid = await person('fence');
    await working(khalid);
    const release = holdScreenWrites(khalid.brickId);
    const before = looks();
    expect(await look(khalid)).toMatchObject({ now: false, notNow: 'changing_hands' });
    expect(looks()).toBe(before);
    release();

    let finish: (value: string) => void = () => undefined;
    const reading = readBesideJob(khalid.brickId, () => new Promise<string>((resolve) => { finish = resolve; }));
    let waited = false;
    const fence = untilScreenWritten(khalid.brickId).then(() => { waited = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(waited).toBe(false);
    finish('done');
    await Promise.all([reading, fence]);
    expect(waited).toBe(true);
  });

  it('a job that ends while the provider is being asked leaves the computer alone: no command after it', async () => {
    const khalid = await person('gone');
    const job = await working(khalid);
    let after = -1;
    jest.spyOn(provider, 'awake').mockImplementationOnce(async () => {
      await finishJob(job.id, 'done', minutes(1));
      after = looks();
      return true;
    });
    const said = await look(khalid, '&view=files');
    expect(said).toMatchObject({ now: false, notNow: 'asleep' });
    expect(after).toBeGreaterThanOrEqual(0);
    expect(looks()).toBe(after);
  });

  it('one look at a time, and past the limit the record answers with nothing sent', async () => {
    const khalid = await person('often');
    await working(khalid);
    const results = await Promise.all(Array.from({ length: LOOKS_A_MINUTE }, () => look(khalid, '&view=files')));
    expect(results.every((one) => one.now === true)).toBe(true);
    const before = looks();
    expect(await look(khalid, '&view=files')).toMatchObject({ now: false, notNow: 'too_many' });
    expect(looks()).toBe(before);
  });

  it('the computer is not put to rest under a look that is running', async () => {
    const khalid = await person('rest');
    const job = await working(khalid);
    const rest = jest.spyOn(provider, 'rest');
    let finish: (value: string) => void = () => undefined;
    const reading = readBesideJob(khalid.brickId, () => new Promise<string>((resolve) => { finish = resolve; }));
    const ending = finishJob(job.id, 'done', minutes(1));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(rest).not.toHaveBeenCalled();
    finish('done');
    await Promise.all([reading, ending]);
    expect(rest).toHaveBeenCalledTimes(1);
  });

  it('a job ends while the inventory is still being read; the computer rests only after it, and it is kept', async () => {
    const khalid = await person('later');
    const job = await working(khalid);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = false;
    const answer = provider.execAnswer;
    provider.execAnswer = async (command: string) => {
      // The inventory is the one look made while a job ends
      if (command.includes('python3 -I -')) {
        asked = true;
        await held;
      }
      return answer(command);
    };
    const rest = jest.spyOn(provider, 'rest');
    const ending = finishJob(job.id, 'done', minutes(1));
    // The ending is over (the person may be told, the line may move) with the read still held
    await ending;
    expect(asked).toBe(true);
    expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: 'done', endClosedAt: expect.any(Date) });
    expect(rest).not.toHaveBeenCalled();
    release();
    for (let i = 0; i < 200 && rest.mock.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rest).toHaveBeenCalledTimes(1);
    const row = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: khalid.brickId } });
    expect(row.filesList).toMatchObject({ inventory: { homeFiles: 2 } });
  });

  it('only the owner: another person and a guest get nothing, and nothing is sent', async () => {
    const khalid = await person('owner');
    const other = await person('other');
    await working(khalid);
    const before = looks();
    expect((await ask(khalid.brickId, other.uuid)).body).toEqual({ mine: false });
    expect((await ask(khalid.brickId, khalid.uuid.replace('owner', 'nobody'), '&isGuest=true')).body).toEqual({ mine: false });
    expect(looks()).toBe(before);
  });

  it('refuses a view it does not know', async () => {
    const khalid = await person('bad');
    expect((await ask(khalid.brickId, khalid.uuid, '&view=run')).status).toBe(400);
  });

  it('a Brick with no computer yet says so', async () => {
    const user = await person('none');
    await prisma.brickComputer.deleteMany({ where: { botId: user.brickId } });
    expect(await look(user)).toMatchObject({ mine: true, computer: { has: false }, now: false });
  });
});
