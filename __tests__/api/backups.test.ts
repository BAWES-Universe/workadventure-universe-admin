/** Backups: what the job may send, what is kept of it, and who can read it or change how long copies stay. */
import { NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { GET as list, PATCH } from '@/app/api/admin/backups/route';
import { GET as config } from '@/app/api/backups/config/route';
import { POST } from '@/app/api/backups/report/route';
import { getSessionUser } from '@/lib/auth-session';
import { listBackups } from '@/lib/backup-status';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));

const mockRows = new Map<string, unknown>();
jest.mock('@/lib/db', () => {
  const appSetting = {
    findUnique: jest.fn(async ({ where }: { where: { key: string } }) => (mockRows.has(where.key) ? { key: where.key, value: mockRows.get(where.key) } : null)),
    findMany: jest.fn(async ({ where }: { where: { key: { startsWith: string } } }) => [...mockRows].sort(([a], [b]) => a.localeCompare(b)).filter(([key]) => key.startsWith(where.key.startsWith)).map(([key, value]) => ({ key, value }))),
    upsert: jest.fn(async ({ where, update }: { where: { key: string }; update: { value: unknown } }) => mockRows.set(where.key, update.value)),
  };
  return { prisma: { appSetting, $transaction: jest.fn(async (run: (tx: unknown) => unknown) => run({ appSetting })) } };
});

const admin = { id: 'admin-1', email: 'admin@example.com', name: 'Admin' };
const request = (url: string, method = 'GET', body?: unknown, token?: string) =>
  new NextRequest(`http://localhost:3333${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const report = (over: object = {}) => ({
  source: 'orbit',
  type: 'full',
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  finishedAt: new Date().toISOString(),
  ok: true,
  items: [
    { kind: 'postgres', name: 'app', ok: true, bytes: 1234, tablesRestored: 190 },
    { kind: 'deletions', name: 'app', ok: true, rows: 5000 },
  ],
  ...over,
});
const send = (body: unknown, token = 'backup-token') => POST(request('/api/backups/report', 'POST', body, token));
const read = async () => (await list(request('/api/admin/backups'))).json();

const saved = { ...process.env };
beforeAll(() => {
  process.env.SUPER_ADMINS = admin.email;
  process.env.BACKUP_REPORT_TOKEN = 'backup-token';
  process.env.BOT_SERVICE_TOKEN = 'bot-token';
});
afterAll(() => {
  process.env = saved;
});
beforeEach(() => {
  jest.clearAllMocks();
  mockRows.clear();
  (getSessionUser as jest.Mock).mockResolvedValue(admin);
});

describe('who may', () => {
  it('lets only the backup token report or read the settings, not the bot token', async () => {
    expect((await send(report(), 'bot-token')).status).toBe(401);
    expect((await config(request('/api/backups/config', 'GET', undefined, 'bot-token'))).status).toBe(401);
    expect((await config(request('/api/backups/config', 'GET', undefined, 'backup-token'))).status).toBe(200);
    expect(mockRows.size).toBe(0);
  });

  it('refuses everyone while no backup token is set', async () => {
    delete process.env.BACKUP_REPORT_TOKEN;
    expect((await send(report(), '')).status).toBe(401);
    process.env.BACKUP_REPORT_TOKEN = 'backup-token';
  });

  it('shows and changes them for a super admin only', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u', email: 'a@example.com' });
    expect((await list(request('/api/admin/backups'))).status).toBe(403);
    expect((await PATCH(request('/api/admin/backups', 'PATCH', { keepDaily: 30 }))).status).toBe(403);
    expect(mockRows.size).toBe(0);
  });
});

describe('reports', () => {
  it('keeps the last run and when it was last good, with size and the restore test', async () => {
    expect((await send(report())).status).toBe(200);
    const [source] = (await read()).sources;
    expect(source).toMatchObject({ source: 'orbit', overdue: false, deletionListOverdue: false });
    expect(source.full.items[0]).toEqual({ kind: 'postgres', name: 'app', ok: true, bytes: 1234, tablesRestored: 190 });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('keeps the last good time through a failure, keeps why without showing the raw text, and alerts', async () => {
    const good = report();
    await send(good);
    await send(report({ items: [{ kind: 'postgres', name: 'app', ok: false, error: 'connection refused' }] }));
    const [source] = (await read()).sources;
    expect(source.lastGoodFullAt).toBe(good.finishedAt);
    expect(source.full).toMatchObject({ ok: false, items: [{ name: 'app', ok: false }] });
    expect(JSON.stringify(source)).not.toContain('connection refused');
    expect((await listBackups())[0].full?.items[0].error).toBe('connection refused');
    expect(Sentry.captureMessage).toHaveBeenCalledWith('A backup failed', expect.objectContaining({ tags: { area: 'backup', source: 'orbit', type: 'full' } }));
  });

  it('says a place has gone quiet after two nights, and its list after three hours', async () => {
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    await send(report({ finishedAt: at(49) }));
    await send(report({ source: 'game', finishedAt: at(4) }));
    const { sources } = await read();
    expect(sources.map((s: { source: string; overdue: boolean; deletionListOverdue: boolean }) => [s.source, s.overdue, s.deletionListOverdue])).toEqual([
      ['game', false, true],
      ['orbit', true, true],
    ]);
  });

  it('does not call a list fresh when a retry only carried it on', async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const list = { kind: 'deletions', of: 'postgres', name: 'app', ok: true };
    const redis = { kind: 'redis', name: 'rooms', ok: true };
    await send(report({ finishedAt: hoursAgo(4), items: [list, redis] }));
    await send(report({ items: [{ ...list, carried: true }, redis] }));
    expect((await read()).sources[0]).toMatchObject({ deletionListOverdue: true });
    await send(report({ items: [list, redis] }));
    expect((await read()).sources[0]).toMatchObject({ deletionListOverdue: false });
  });

  it('turns down what is not a report', async () => {
    for (const body of [null, {}, report({ source: '../x' }), report({ type: 'other' }), report({ finishedAt: 'yesterday' }), report({ items: [{ kind: 1 }] })]) {
      expect((await send(body)).status).toBe(400);
    }
    expect(mockRows.size).toBe(0);
  });
});

describe('settings', () => {
  it('starts at 2 AM Kuwait with 7 daily, 4 weekly and 6 monthly copies, and changes what is named', async () => {
    const ask = async () => (await config(request('/api/backups/config', 'GET', undefined, 'backup-token'))).json();
    const start = { hourUtc: 23, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, dropPercent: 50, minimumDays: 7, wholeDays: 31, repackGigabytes: 20, commandMinutes: 180 };
    expect(await ask()).toEqual(start);
    expect((await PATCH(request('/api/admin/backups', 'PATCH', { keepDaily: 30, hourUtc: 1 }))).status).toBe(200);
    expect(await ask()).toEqual({ ...start, hourUtc: 1, keepDaily: 30 });
  });

  it('records when an admin accepts what was held, and keeps that through later changes', async () => {
    const before = Date.now();
    expect((await PATCH(request('/api/admin/backups', 'PATCH', { acceptDrops: true }))).status).toBe(200);
    await PATCH(request('/api/admin/backups', 'PATCH', { dropPercent: 80 }));
    const answer = await (await config(request('/api/backups/config', 'GET', undefined, 'backup-token'))).json();
    expect(answer.dropPercent).toBe(80);
    expect(Date.parse(answer.dropsAcceptedAt)).toBeGreaterThanOrEqual(before);
  });

  it('accepts only up to what the page had seen, and never moves that back', async () => {
    const accept = async (seenAt: string) => (await (await PATCH(request('/api/admin/backups', 'PATCH', { acceptDrops: true, seenAt }))).json()).settings.dropsAcceptedAt;
    expect(await accept('2026-01-01T12:00:00Z')).toBe('2026-01-01T12:00:00.000Z');
    expect(await accept('2026-01-01T06:00:00Z')).toBe('2026-01-01T12:00:00.000Z');
    expect(Date.parse(await accept('2999-01-01T00:00:00Z'))).toBeLessThanOrEqual(Date.now());
  });

  it('keeps that a copy was held, so a page can say so without the raw text', async () => {
    const at = '2026-01-01T03:00:00.000Z';
    await send(report({ ok: false, items: [{ kind: 'deletions', of: 'postgres', name: 'app', ok: false, held: true, at, error: 'held, far less than before' }] }));
    const [source] = (await read()).sources;
    expect(source.full.items).toEqual([{ kind: 'deletions', of: 'postgres', name: 'app', ok: false, held: true, at }]);
  });

  it('refuses values that would keep nothing or make no sense', async () => {
    for (const body of [{}, { keepDaily: 0 }, { hourUtc: 24 }, { keepWeekly: 1.5 }, { dropPercent: 100 }, { minimumDays: 6 }, { acceptDrops: false }, { seenAt: '2026-01-01T00:00:00Z' }, { acceptDrops: true, seenAt: 'soon' }, { dropsAcceptedAt: '2030-01-01' }, { constructor: 1 }, { other: 1 }]) {
      expect((await PATCH(request('/api/admin/backups', 'PATCH', body))).status).toBe(400);
    }
    expect(mockRows.size).toBe(0);
  });
});
