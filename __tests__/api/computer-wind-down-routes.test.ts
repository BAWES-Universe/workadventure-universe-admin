/**
 * Legacy wind-downs are visible on Status. Only a super admin can lift one.
 */
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/admin/stops/route';
import { getSessionUser } from '@/lib/auth-session';
import * as computer from '@/lib/computer';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/computer');
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const session = getSessionUser as jest.Mock;
const lib = computer as jest.Mocked<typeof computer>;
const before = process.env.SUPER_ADMINS;
const status = { on: true, since: '2026-11-15T12:00:00.000Z', by: 'team@example.test', jobsLeft: 0, machinesLeft: 0 };

const post = (body: unknown) => new NextRequest('http://localhost:3333/api/admin/stops', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
const get = () => new NextRequest('http://localhost:3333/api/admin/stops', { method: 'GET' });

beforeEach(() => {
  jest.resetAllMocks();
  process.env.SUPER_ADMINS = 'team@example.test';
  session.mockResolvedValue({ id: 'u1', email: 'team@example.test' });
  lib.startWindDown.mockResolvedValue(status);
  lib.liftWindDown.mockResolvedValue({ ...status, on: false });
  lib.windDownStatus.mockResolvedValue(status);
});
afterAll(() => {
  if (before === undefined) delete process.env.SUPER_ADMINS;
  else process.env.SUPER_ADMINS = before;
});

jest.mock('@/lib/stops', () => ({ readOverview: async () => ({ stops: [], working: [] }) }));
jest.mock('@/lib/capability-pause', () => ({ getCapabilityPause: async () => ({ paused: false }) }));
jest.mock('@/lib/stops/announce', () => ({}));
jest.mock('@/lib/instant/recover', () => ({}));
jest.mock('@/lib/workbench/state', () => ({}));
jest.mock('@/lib/db', () => ({}));

const restart = { key: 'computers', action: 'start-again' };

describe('legacy computer wind-downs on Status', () => {
  it('restricts reads and lifting the stop to super admins', async () => {
    for (const user of [null, { id: 'u2', email: 'sara@example.test' }, { id: 'u3', email: null }]) {
      session.mockResolvedValue(user);
      expect((await POST(post(restart))).status).toBe(403);
      expect((await GET(get())).status).toBe(403);
    }
    expect(lib.startWindDown).not.toHaveBeenCalled();
    expect(lib.liftWindDown).not.toHaveBeenCalled();
  });

  it('no longer allows a new wind-down, even for the super admin', async () => {
    expect((await POST(post({ key: 'computers', action: 'start' }))).status).toBe(400);
    expect(lib.startWindDown).not.toHaveBeenCalled();
  });

  it('only lifts an existing wind-down on an explicit tap, as the person who asked', async () => {
    lib.isWindingDown.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await (await POST(post(restart))).json()).said).toBe('Started again.');
    expect(lib.liftWindDown).toHaveBeenCalledWith('team@example.test');
    expect((await (await POST(post(restart))).json()).said).toBeNull();
    expect(lib.liftWindDown).toHaveBeenCalledTimes(1);
  });

  it('refuses malformed commands without starting or lifting anything', async () => {
    for (const body of [{ action: 'pause' }, { action: 'lift' }, 'not json', {}]) {
      expect((await POST(post(body))).status).toBe(400);
    }
    expect(lib.startWindDown).not.toHaveBeenCalled();
    expect(lib.liftWindDown).not.toHaveBeenCalled();
  });

  it('reads status without changing anything or caching it', async () => {
    const response = await GET(get());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ stops: [], working: [] });
    expect(lib.liftWindDown).not.toHaveBeenCalled();
    expect(lib.startWindDown).not.toHaveBeenCalled();
  });
});
