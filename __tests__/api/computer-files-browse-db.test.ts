/**
 * Browsing and downloading a Brick computer's files (item 55), against a real database: only the person who holds the Brick, only out of the saved
 * copy, never a sign-in or a key, and looking never touches the computer. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated
 * THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-files-browse-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
// The bucket, for the one test of which copy is read; every other test reads its copies from memory
jest.mock('@/lib/agent37/saved-copies', () => ({ ...jest.requireActual('@/lib/agent37/saved-copies'), latestSavedCopy: jest.fn(), openSealedStream: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { Readable } from 'node:stream';
import { openSealedStream, legacyCopyKey, latestSavedCopy } from '@/lib/agent37/saved-copies';
import { listBrickFiles } from '@/lib/brick-files';
import { getServerLimits } from '@/lib/bot-limits';
import { downloads, setCopySourceForTests, mintTicket } from '@/lib/computer-browse';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { GET as browse } from '@/app/api/bricks/[id]/computer/files/route';
import { POST as link } from '@/app/api/bricks/[id]/computer/files/link/route';
import { POST as download } from '@/app/api/bricks/[id]/computer/files/download/route';
import { memoryCopies, rawTar, unzip } from '../helpers/computer-home';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string }> = {};
let brickId = '';
let otherId = '';
const provider = new FakeComputerProvider();
const copies = memoryCopies();
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const PRIVATE_KEY = `-----BEGIN ${'RSA PRIVATE'} KEY-----\nMIIEpAIBAAKCAQEA\n-----END ${'RSA PRIVATE'} KEY-----\n`;

type Who = 'sara' | 'omar' | 'root' | 'guest' | null;
function signIn(who: Who) {
  session.mockResolvedValue(who ? { id: people[who].id, uuid: people[who].uuid, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: who === 'root' } : null);
}

async function list(who: Who, query = '', id = brickId) {
  signIn(who);
  const answer = await browse(new NextRequest(`http://localhost/api/bricks/${id}/computer/files${query}`), params(id));
  return { status: answer.status, headers: answer.headers, body: await answer.json() };
}

async function ask(who: Who, body: unknown, id = brickId) {
  signIn(who);
  const request = new NextRequest(`http://localhost/api/bricks/${id}/computer/files/link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await link(request, params(id));
  return { status: answer.status, body: await answer.json() };
}

/** What the browser does with a ticket: posts it as a form, with no sign-in of any kind. */
async function fetchWith(ticket: string, id = brickId) {
  session.mockResolvedValue(null);
  const request = new NextRequest(`http://localhost/api/bricks/${id}/computer/files/download`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ticket }).toString() });
  const answer = await download(request, params(id));
  return { status: answer.status, headers: answer.headers, bytes: Buffer.from(await answer.arrayBuffer()) };
}

const HOME = () =>
  rawTar([
    { name: './notes.md', data: 'remember the milk\n' },
    { name: './shop/index.html', data: '<h1>Shop</h1>\n' },
    { name: './shop/تقرير "٢".txt', data: 'سطر\n' },
    { name: './shop/.env', data: 'STRIPE=1\n' },
    { name: './shop/server.pem', data: PRIVATE_KEY },
    { name: './shop/innocent.txt', data: PRIVATE_KEY },
    { name: './.ssh/id_rsa', data: PRIVATE_KEY },
    { name: './.hermes/.env', data: 'KEY=1\n' },
    { name: './secret-link', type: '2', link: '.ssh/id_rsa' },
  ]);

const filesOf = async () => listBrickFiles(brickId, people.sara.id, (await getServerLimits()).files);

const NEVER = ['.ssh/id_rsa', '.hermes/.env', 'shop/.env', 'shop/server.pem', 'shop/innocent.txt', 'secret-link', '../notes.md', 'shop/../.ssh/id_rsa', '/etc/passwd', '..%2F.ssh%2Fid_rsa', 'shop\\..\\.ssh\\id_rsa'];

run('a Brick computer’s files (real database)', () => {
  beforeAll(async () => {
    for (const name of ['sara', 'omar', 'root', 'guest']) {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name, isGuest: name === 'guest' } });
      people[name] = { id: user.id, uuid: user.uuid };
    }
    brickId = (await createBrick({ ownerId: people.sara.id, name: 'Brick' })).id;
    otherId = (await createBrick({ ownerId: people.sara.id, name: 'Recipes' })).id;
    setComputerProviderForTests(provider);
    setCopySourceForTests(copies.source);
  });

  afterAll(async () => {
    setComputerProviderForTests(null);
    setCopySourceForTests(null);
    await prisma.brickComputer.deleteMany({ where: { botId: { in: [brickId, otherId] } } });
    await prisma.bot.deleteMany({ where: { id: { in: [brickId, otherId] } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.brickComputer.deleteMany({ where: { botId: { in: [brickId, otherId] } } });
    await prisma.brickComputer.create({ data: { botId: brickId, machine: 'resting', filesSavedAt: new Date('2026-11-09T10:00:00Z'), filesBytes: BigInt(1_288_490_188) } });
    await prisma.bot.update({ where: { id: brickId }, data: { ownerId: people.sara.id, deletedAt: null, goneAt: null, enabled: true, enabledBeforeDelete: null } });
    copies.save('unused', Buffer.alloc(0));
    copies.save(brickId, HOME(), new Date('2026-11-09T10:00:00Z'));
    provider.calls.length = 0;
  });

  it('lists the holder’s own files, and none of the sign-ins and keys', async () => {
    const home = await list('sara');
    expect(home.status).toBe(200);
    expect(home.headers.get('cache-control')).toContain('no-store');
    expect(home.body).toMatchObject({ state: 'ready', savedAt: '2026-11-09T10:00:00.000Z', working: false, path: '', total: 2, cut: false, nextCursor: null });
    expect(home.body.folders.map((folder: { path: string }) => folder.path)).toEqual(['shop']);
    const shop = await list('sara', '?path=shop');
    expect(shop.body.files.map((file: { name: string }) => file.name).sort()).toEqual(['index.html', 'تقرير "٢".txt']);
  });

  it.each(['omar', 'root'] as const)('answers %s as for a Brick that does not exist', async (who) => {
    expect((await list(who)).status).toBe(404);
    expect((await ask(who, { kind: 'folder', path: '' })).status).toBe(404);
    expect((await ask(who, { kind: 'file', path: 'notes.md' })).status).toBe(404);
  });

  it('answers nobody signed in, and a guest, with no files', async () => {
    expect((await list(null)).status).toBe(401);
    expect((await ask(null, { kind: 'folder', path: '' })).status).toBe(401);
    expect((await list('guest')).status).toBe(403);
    expect((await ask('guest', { kind: 'folder', path: '' })).status).toBe(403);
  });

  it('gives one file, under its own name', async () => {
    const made = await ask('sara', { kind: 'file', path: 'shop/تقرير "٢".txt' });
    expect(made.body.state).toBe('ready');
    const got = await fetchWith(made.body.ticket);
    expect(got.status).toBe(200);
    expect(got.bytes.toString('utf8')).toBe('سطر\n');
    expect(got.headers.get('content-length')).toBe(String(Buffer.byteLength('سطر\n')));
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');
    expect(got.headers.get('cache-control')).toContain('no-store');
    expect(got.headers.get('content-disposition')).toMatch(/^attachment; filename\*=UTF-8''[%A-Za-z0-9.!#$&+^_`|~-]+$/);
    expect(decodeURIComponent(got.headers.get('content-disposition')!.split("''")[1])).toBe('تقرير -٢-.txt');
  });

  it('gives a folder, and everything, as a zip with nothing refused in it', async () => {
    const folder = await fetchWith((await ask('sara', { kind: 'folder', path: 'shop' })).body.ticket);
    expect(folder.headers.get('content-type')).toBe('application/zip');
    expect(folder.headers.get('content-disposition')).toContain('shop.zip');
    expect(Object.keys(unzip(folder.bytes)).sort()).toEqual(['shop/index.html', 'shop/تقرير "٢".txt']);
    const all = unzip((await fetchWith((await ask('sara', { kind: 'folder', path: '' })).body.ticket)).bytes);
    expect(Object.keys(all).sort()).toEqual(['notes.md', 'shop/index.html', 'shop/تقرير "٢".txt']);
    expect(JSON.stringify(all)).not.toMatch(/PRIVATE KEY|STRIPE/);
  });

  it.each(NEVER)('has no link and no folder for %j', async (path) => {
    expect((await ask('sara', { kind: 'file', path })).status).toBe(404);
    expect((await ask('sara', { kind: 'folder', path })).status).toBe(404);
    expect((await list('sara', `?path=${encodeURIComponent(path)}`)).status).toBe(404);
  });

  it.each(NEVER)('gives nothing for %j even with a ticket that names it', async (path) => {
    for (const kind of ['file', 'folder'] as const) {
      const got = await fetchWith(mintTicket({ botId: brickId, userId: people.sara.id, kind, path }));
      expect(got.status).toBe(404);
      expect(got.bytes.toString()).not.toContain('PRIVATE KEY');
    }
  });

  it('refuses a wrong kind, a wrong body and a ticket that is not ours, changed, old, or for another Brick', async () => {
    expect((await ask('sara', { kind: 'all', path: '' })).status).toBe(400);
    expect((await ask('sara', { kind: 'file', path: 7 })).status).toBeGreaterThanOrEqual(400);
    const good = (await ask('sara', { kind: 'file', path: 'notes.md' })).body.ticket as string;
    expect((await fetchWith(`${good}x`)).status).toBe(401);
    expect((await fetchWith('')).status).toBe(401);
    expect((await fetchWith(good, otherId)).status).toBe(401);
    expect((await fetchWith(mintTicket({ botId: brickId, userId: people.sara.id, kind: 'file', path: 'notes.md' }, Date.now() - 6 * 60_000))).status).toBe(401);
    // Someone else's ticket for this Brick is no key to it
    expect((await fetchWith(mintTicket({ botId: brickId, userId: people.omar.id, kind: 'file', path: 'notes.md' }))).status).toBe(404);
  });

  it('gives one file whose own name holds a backslash', async () => {
    copies.save(brickId, rawTar([{ name: './a\\b.txt', data: 'slash' }]), new Date('2026-11-09T11:00:00Z'));
    const made = await ask('sara', { kind: 'file', path: 'a\\b.txt' });
    expect(made.body.state).toBe('ready');
    expect((await fetchWith(made.body.ticket)).bytes.toString()).toBe('slash');
  });

  it('keeps no download place for a browser that left while the copy was being read', async () => {
    const gone = new AbortController();
    gone.abort();
    session.mockResolvedValue(null);
    const ticket = mintTicket({ botId: brickId, userId: people.sara.id, kind: 'file', path: 'notes.md' });
    const request = new NextRequest(`http://localhost/api/bricks/${brickId}/computer/files/download`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ticket }).toString(), signal: gone.signal });
    expect((await download(request, params(brickId))).status).not.toBe(200);
    expect(downloads.free(people.sara.id)).toBe(true);
  });

  it('takes a ticket once', async () => {
    const ticket = (await ask('sara', { kind: 'file', path: 'notes.md' })).body.ticket as string;
    expect((await fetchWith(ticket)).status).toBe(200);
    expect((await fetchWith(ticket)).status).toBe(401);
  });

  it('asks a person to wait while as many of their downloads run as it takes, and gives a place back after each', async () => {
    const waiting = (await ask('sara', { kind: 'file', path: 'notes.md' })).body.ticket as string;
    const held = [downloads.take(people.sara.id)!, downloads.take(people.sara.id)!];
    expect((await ask('sara', { kind: 'file', path: 'notes.md' })).body).toEqual({ state: 'preparing' });
    const busy = await fetchWith(waiting);
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('30');
    held.forEach((done) => done());
    // Turned away, the ticket is not used up
    expect((await fetchWith(waiting)).status).toBe(200);
    for (let at = 0; at < 4; at++) {
      expect((await fetchWith((await ask('sara', { kind: 'folder', path: '' })).body.ticket)).status).toBe(200);
      expect((await fetchWith(mintTicket({ botId: brickId, userId: people.sara.id, kind: 'file', path: 'gone.txt' }))).status).toBe(404);
    }
    expect(downloads.free(people.sara.id)).toBe(true);
    // A download the browser drops gives its place back too
    session.mockResolvedValue(null);
    for (let at = 0; at < 4; at++) {
      const ticket = mintTicket({ botId: brickId, userId: people.sara.id, kind: 'folder', path: '' });
      const request = new NextRequest(`http://localhost/api/bricks/${brickId}/computer/files/download`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ticket }).toString() });
      const answer = await download(request, params(brickId));
      expect(answer.status).toBe(200);
      await answer.body!.cancel();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(downloads.free(people.sara.id)).toBe(true);
  });

  it('stops a ticket the moment the Brick is not theirs, or is deleted', async () => {
    const ticket = (await ask('sara', { kind: 'file', path: 'notes.md' })).body.ticket as string;
    await prisma.bot.update({ where: { id: brickId }, data: { ownerId: people.omar.id } });
    expect((await fetchWith(ticket)).status).toBe(404);
    expect((await list('sara')).status).toBe(404);
    await prisma.bot.update({ where: { id: brickId }, data: { ownerId: people.sara.id, deletedAt: new Date(), goneAt: new Date(), enabled: false, enabledBeforeDelete: true } });
    expect((await fetchWith(ticket)).status).toBe(404);
    expect((await list('sara')).status).toBe(404);
  });

  it('never touches the computer: resting stays resting, off stays off', async () => {
    for (const [machine, enabled] of [['resting', true], ['stopped', false], ['cold', true]] as const) {
      await prisma.brickComputer.update({ where: { botId: brickId }, data: { machine, enabled } });
      expect((await list('sara')).body.state).toBe('ready');
      expect((await fetchWith((await ask('sara', { kind: 'folder', path: '' })).body.ticket)).status).toBe(200);
      expect(await prisma.brickComputer.findUnique({ where: { botId: brickId }, select: { machine: true, enabled: true } })).toEqual({ machine, enabled });
    }
    expect(provider.calls).toEqual([]);
  });

  it('says when the computer is working, so the date of the copy is what is shown', async () => {
    await prisma.brickComputer.update({ where: { botId: brickId }, data: { machine: 'working' } });
    expect((await list('sara')).body.working).toBe(true);
    expect(provider.calls).toEqual([]);
  });

  it('says there is nothing when no copy was saved', async () => {
    await prisma.brickComputer.create({ data: { botId: otherId } });
    expect((await list('sara', '', otherId)).body).toEqual({ state: 'none', working: false });
    expect((await ask('sara', { kind: 'folder', path: '' }, otherId)).status).toBe(404);
  });

  it('reads the newer of the copy saved before a rest and the copy packed away, and never one that failed its check', async () => {
    const held = new Map<string, { body: Buffer; at: Date }>();
    let plainKey = legacyCopyKey(brickId);
    jest.mocked(latestSavedCopy).mockImplementation(async (botId) => {
      const plain = held.get(plainKey);
      if (botId !== brickId || !plain) return null;
      return { key: plainKey, info: { bytes: plain.body.length, savedAt: plain.at, version: `"${plain.at.getTime()}"` } };
    });
    jest.mocked(openSealedStream).mockImplementation(async (key) => ({ stream: Readable.from([held.get(key)!.body], { objectMode: false }), bytes: held.get(key)!.body.length, version: `"${held.get(key)!.at.getTime()}"` }));
    const pack = async (generation: number, state: string, name: string, createdAt: Date) => {
      const id = randomUUID();
      const objectKey = `computer-cold/${brickId}/${generation}.${id}.ubc`;
      held.set(objectKey, { body: rawTar([{ name, data: 'x' }]), at: createdAt });
      await prisma.computerArchive.create({ data: { id, botId: brickId, generation, state, objectKey, createdAt } });
    };
    const names = async () => ((await list('sara')).body.files as { name: string }[]).map((file) => file.name);
    setCopySourceForTests(null);
    try {
      expect((await list('sara')).body.state).toBe('none');
      held.set(plainKey, { body: rawTar([{ name: 'plain.txt', data: 'x' }]), at: new Date('2026-11-05T00:00:00Z') });
      expect(await names()).toEqual(['plain.txt']);
      await pack(1, 'verified', 'packed.txt', new Date('2026-11-06T00:00:00Z'));
      await pack(2, 'failed', 'failed.txt', new Date('2026-11-07T00:00:00Z'));
      expect(await names()).toEqual(['packed.txt']);
      const got = await fetchWith((await ask('sara', { kind: 'file', path: 'packed.txt' })).body.ticket);
      expect(got.bytes.toString()).toBe('x');
      held.set(plainKey, { body: rawTar([{ name: 'newer.txt', data: 'x' }]), at: new Date('2026-11-08T00:00:00Z') });
      expect(await names()).toEqual(['newer.txt']);
      const at = new Date('2026-11-09T00:00:00Z');
      plainKey = `computer-saves/${brickId}.v${String(at.getTime()).padStart(15, '0')}.${randomUUID()}.ubc`;
      held.set(plainKey, { body: rawTar([{ name: 'versioned.txt', data: 'latest' }]), at });
      expect(await names()).toEqual(['versioned.txt']);
      const versioned = await fetchWith((await ask('sara', { kind: 'file', path: 'versioned.txt' })).body.ticket);
      expect(versioned.bytes.toString()).toBe('latest');
    } finally {
      setCopySourceForTests(copies.source);
      await prisma.computerArchive.deleteMany({ where: { botId: brickId } });
    }
  });

  it('tells the Files list what is kept, on or off, once a copy was saved', async () => {
    expect((await filesOf()).computer).toEqual({ state: 'on', files: null, bytes: 1_288_490_188, savedAt: '2026-11-09T10:00:00.000Z' });
    await prisma.brickComputer.update({ where: { botId: brickId }, data: { enabled: false } });
    expect((await filesOf()).computer).toMatchObject({ state: 'off' });
    await prisma.brickComputer.update({ where: { botId: brickId }, data: { filesSavedAt: null } });
    expect((await filesOf()).computer).toBeNull();
  });
});
