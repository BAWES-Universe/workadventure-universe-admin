/** The Server page and the backup cards on Issues: who can read them, what each backup is called, and that no error text leaves the server. */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/server/route';
import { getSessionUser } from '@/lib/auth-session';
import { backupCard } from '@/lib/backup-view';
import { backupSentence, itemName } from '@/lib/backup-words';
import type { BackupItem, BackupSource } from '@/lib/backup-status';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

const mockRows = new Map<string, unknown>();
jest.mock('@/lib/db', () => ({
  prisma: {
    appSetting: {
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => [...mockRows].map(([key, value]) => ({ key, value }))),
    },
    $queryRaw: jest.fn(async () => [{ bytes: BigInt(4_500_000_000) }]),
  },
}));

const admin = { id: 'admin-1', email: 'admin@example.com', name: 'Admin' };
const NOW = new Date('2026-12-23T12:00:00Z');
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
const item = (over: Partial<BackupItem> = {}): BackupItem => ({ kind: 'postgres', name: 'app', ok: true, bytes: 100, tablesRestored: 3, ...over });
const source = (over: Partial<BackupSource> = {}): BackupSource => ({
  source: 'orbit',
  full: { startedAt: at(10), finishedAt: at(10), ok: true, items: [item(), { kind: 'deletions', name: 'app', ok: true }] },
  lastGoodFullAt: at(10),
  lastGoodDeletionsAt: at(0.5),
  overdue: false,
  deletionListOverdue: false,
  ...over,
});
const failedWith = (items: BackupItem[]) => backupCard(source({ full: { startedAt: at(1), finishedAt: at(1), ok: false, items } }), NOW);

const saved = { ...process.env };
const realFetch = global.fetch;
beforeEach(() => {
  mockRows.clear();
  process.env.SUPER_ADMINS = admin.email;
  process.env.PLAY_URL = 'http://play.test/';
  delete process.env.PUBLIC_MAP_STORAGE_URL;
  (getSessionUser as jest.Mock).mockResolvedValue(admin);
});
afterAll(() => {
  process.env = saved;
  global.fetch = realFetch;
});

describe('what a backup is shown as', () => {
  it('is backed up, with its copies and not the steps of the run', () => {
    expect(backupCard(source(), NOW)).toMatchObject({ state: 'ok', problem: null, items: [{ name: 'app', database: true, ok: true, restored: true }] });
  });

  it.each([
    ['psql exited 2: could not connect to server', 'postgres', 'The app database didn’t answer, so it was not copied.'],
    ['restic exited 1: dial tcp: connection refused', 'postgres', 'The place that keeps the copies didn’t answer.'],
    ['restic exited 1: write: no space left on device', 'postgres', 'There was no room left to make the copy.'],
    ['Restore test failed, rows differ: "public"."users": 1 of 2', 'postgres', 'The app database was copied, but its restore test failed.'],
    ['/usr/libexec/postgresql16/pg_restore exited 1: bad archive', 'postgres', 'The app database was copied, but its restore test failed.'],
    ['/usr/libexec/postgresql16/pg_dump exited 1: connection refused', 'postgres', 'The app database didn’t answer, so it was not copied.'],
    ['restic exited 1: lookup store.example: no such host', 'run', 'The place that keeps the copies didn’t answer.'],
    ['psql exited 2: could not connect to server', 'run', 'The backup stopped before it finished. No known cause was sent.'],
    ['psql exited 2: could not connect to server', 'deletions', 'The hourly list of deleted items was not saved.'],
    ['restic exited 1: wrong password or no key found', 'postgres', 'The password for the stored copies was turned down.'],
    ['pg_dump exited 1: something new about secret_table', 'postgres', 'The app database was not copied. No known cause was sent.'],
    ['restic exited 1: pack is damaged', 'check', 'The stored copies did not pass their check.'],
    ['restic exited 1: cannot forget', 'prune', 'The new copy was made, but old copies could not be removed.'],
  ])('says what went wrong for %s', (error, kind, words) => {
    const card = failedWith([item({ kind, ok: false, error })]);
    expect(card.state).toBe('failed');
    expect(backupSentence(card.problem!)).toBe(words);
    // The job's own error text never leaves the server
    expect(JSON.stringify(card)).not.toContain(error.slice(0, 20));
  });

  it('names the copy that failed before a step of the run that did', () => {
    const card = failedWith([item({ kind: 'check', ok: false, error: 'x' }), item({ kind: 'redis', name: 'rooms', ok: false, error: 'redis-cli exited 1: Connection refused' })]);
    expect(card.problem).toEqual({ code: 'database_unreachable', item: { name: 'rooms', database: false } });
  });

  it('is failed when the hourly list failed after the last full run, and not when a later full run took the lists', () => {
    const deletions = { startedAt: at(1), finishedAt: at(1), ok: false, items: [{ kind: 'deletions', name: 'app', ok: false, error: 'x' }] };
    expect(backupCard(source({ deletions }), NOW)).toMatchObject({ state: 'failed', problem: { code: 'deletion_list' }, retrying: true });
    // Also when the run fell over as a whole, or for a cause a copy would name
    const fell = { ...deletions, items: [{ kind: 'run', name: 'orbit', ok: false, error: 'restic exited 1: no space left on device' }] };
    expect(backupCard(source({ deletions: fell }), NOW).problem).toEqual({ code: 'deletion_list', item: null });
    expect(backupCard(source({ deletions: { ...deletions, finishedAt: at(20) } }), NOW).state).toBe('ok');
  });

  it('stops promising another try once the job has gone silent', () => {
    const full = { startedAt: at(30), finishedAt: at(30), ok: false, items: [item({ ok: false, error: 'x' })] };
    expect(backupCard(source({ full, lastGoodDeletionsAt: at(30) }), NOW)).toMatchObject({ state: 'failed', retrying: false });
  });

  it('is late when it has gone quiet, and says for how long', () => {
    expect(backupSentence(backupCard(source({ overdue: true, lastGoodFullAt: at(73) }), NOW).problem!)).toBe('No backup for 3 days, and no reason was sent.');
    expect(backupCard(source({ overdue: true, full: undefined, lastGoodFullAt: undefined }), NOW)).toMatchObject({ state: 'late', problem: { code: 'never' }, lastGoodAt: null });
    expect(backupCard(source({ deletionListOverdue: true, lastGoodDeletionsAt: at(5) }), NOW).problem).toEqual({ code: 'list_quiet', item: null, hours: 5 });
  });

  it('calls a database a database once', () => {
    expect(itemName({ name: 'app', database: true })).toBe('App database');
    expect(itemName({ name: 'app-database', database: true })).toBe('App database');
    expect(itemName({ name: 'uploads', database: false })).toBe('Uploads');
  });
});

describe('GET /api/admin/server', () => {
  const get = () => GET(new NextRequest('http://localhost:3333/api/admin/server'));

  it('is for a super admin only', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u', email: 'a@example.com' });
    expect((await get()).status).toBe(403);
  });

  it('says what answers, leaving unchecked what Orbit was not told about', async () => {
    global.fetch = jest.fn(async (url: string | URL | Request) => new Response('', { status: String(url).endsWith('/ping-backs') ? 503 : 200 })) as typeof fetch;
    const view = await (await get()).json();
    expect(view.working).toEqual([
      { service: 'game', state: 'answering' },
      { service: 'rooms', state: 'down' },
      { service: 'maps', state: 'unchecked' },
    ]);
    expect(global.fetch).toHaveBeenCalledWith('http://play.test/ping', expect.anything());
    expect(view).toMatchObject({ backups: [], databaseBytes: 4_500_000_000, settings: { keepDaily: 7 } });
    expect(view.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('calls a server that cannot be reached down', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    const view = await (await get()).json();
    expect(view.working.slice(0, 2)).toEqual([
      { service: 'game', state: 'down' },
      { service: 'rooms', state: 'unchecked' },
    ]);
  });

  it('lists Orbit’s backup first', async () => {
    const run = { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), ok: true, items: [] };
    for (const name of ['game', 'orbit']) mockRows.set(`backup-status:${name}`, { full: run, lastGoodFullAt: run.finishedAt });
    global.fetch = jest.fn(async () => new Response('pong')) as typeof fetch;
    const view = await (await get()).json();
    expect(view.backups.map((card: { source: string }) => card.source)).toEqual(['orbit', 'game']);
  });
});
