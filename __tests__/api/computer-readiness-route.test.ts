/** The team's readiness check: super admins only, and what it says comes from the provider and the controls. */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/computer/readiness/route';
import { computerReadiness } from '@/lib/computer-readiness';
import { getSessionUser } from '@/lib/auth-session';
import { getComputerProvider, type ComputerProvider } from '@/lib/computer-provider';
import { getMeterSettings } from '@/lib/meter';
import { isWindingDown } from '@/lib/computer';
import { reconcileCheck } from '@/lib/computer-reconcile';
import { computersArePaused } from '@/lib/capability-pause';
import { giveBackReadiness } from '@/lib/computer-fault-ops';
import { poolStatusNow } from '@/lib/meter-allowance';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/computer-provider', () => ({ getComputerProvider: jest.fn() }));
jest.mock('@/lib/meter', () => ({ getMeterSettings: jest.fn() }));
jest.mock('@/lib/computer', () => ({ isWindingDown: jest.fn() }));
jest.mock('@/lib/computer-reconcile', () => ({ reconcileCheck: jest.fn() }));
jest.mock('@/lib/capability-pause', () => ({ computersArePaused: jest.fn() }));
jest.mock('@/lib/computer-fault-ops', () => ({ giveBackReadiness: jest.fn() }));
jest.mock('@/lib/meter-allowance', () => ({ poolStatusNow: jest.fn(), USUAL_CALL_ROOM_MICROS: 20_000 }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const session = getSessionUser as jest.Mock;
const provider = getComputerProvider as jest.Mock;
const settings = getMeterSettings as jest.Mock;
const winding = isWindingDown as jest.Mock;
const books = reconcileCheck as jest.Mock;
const paused = computersArePaused as jest.Mock;
const giveBacks = giveBackReadiness as jest.Mock;
const poolNow = poolStatusNow as jest.Mock;
const POOL = { ceilingMicros: 2_000_000, totalMicros: 1_000_000, committedMicros: 100_000, reservedMicros: 200_000, unsettledMicros: 50_000, keptStorageMicros: 150_000, reserveMicros: 500_000, chatMicros: 0, lapsed: { count: 0, micros: 0, oldestLapsedAt: null }, leftMicros: 1_000_000, refusing: false };
const before = process.env.SUPER_ADMINS;
const FULL = { memberAllowanceMicros: 1, poolCeilingMicros: 1, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 1, atOnceAll: 1, renewMinutes: 10 };
const real = (checks: Array<{ name: string; ok: boolean; detail: string }>) => ({ kind: 'real', checkup: async () => checks }) as unknown as ComputerProvider;

beforeEach(() => {
  jest.resetAllMocks();
  process.env.SUPER_ADMINS = 'team@example.test';
  session.mockResolvedValue({ id: 'u1', email: 'team@example.test' });
  settings.mockResolvedValue(FULL);
  winding.mockResolvedValue(false);
  books.mockResolvedValue({ name: 'books and bill', ok: true, detail: 'On 2026-11-15 our books and the provider’s bill matched' });
  paused.mockResolvedValue(false);
  giveBacks.mockResolvedValue({ ok: true, detail: 'Computer give-backs are bounded' });
  poolNow.mockResolvedValue(POOL);
});
afterAll(() => {
  if (before === undefined) delete process.env.SUPER_ADMINS;
  else process.env.SUPER_ADMINS = before;
});

describe('the readiness check', () => {
  it('reads the pool at the moment it is read, not at the moment the check began (the checks before it can take long)', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-12-07T10:00:00Z'));
      // The provider's own check takes an hour of the clock
      provider.mockReturnValue({ kind: 'real', checkup: async () => { jest.setSystemTime(new Date('2026-12-07T11:00:00Z')); return []; } } as unknown as ComputerProvider);
      await computerReadiness();
      expect((poolNow.mock.calls[0][0] as Date).toISOString()).toBe('2026-12-07T11:00:00.000Z');
      // A test (or a caller) that names its time is used as it is, for both the status and the words about it
      poolNow.mockClear();
      const named = new Date('2026-12-01T00:00:00Z');
      await computerReadiness(named);
      expect(poolNow.mock.calls[0][0]).toBe(named);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is not ready when the settings the bound on give-backs reads are missing (they hold give-backs, they never mean no bound)', async () => {
    provider.mockReturnValue(real([]));
    giveBacks.mockResolvedValue({ ok: false, detail: 'No bound on give-backs can be read' });
    const answer = await computerReadiness();
    expect(answer.ready).toBe(false);
    expect(answer.checks.find((check) => check.name === 'give-backs')).toMatchObject({ ok: false, detail: expect.stringContaining('No bound') });
  });

  it('says the pool in parts and is not ready when a new call of the usual size would be refused for it (a pool nobody could read is not ready either)', async () => {
    provider.mockReturnValue(real([]));
    const fine = await computerReadiness();
    expect(fine.checks.find((check) => check.name === 'pool')).toMatchObject({ ok: true, detail: expect.stringContaining('$1.00 left under the $2.00 ceiling') });
    expect(fine.pool).toMatchObject({ refusing: false });
    expect(fine.ready).toBe(true);
    poolNow.mockResolvedValue({ ...POOL, totalMicros: 1_990_000, leftMicros: 10_000, refusing: true, lapsed: { count: 3, micros: 90_000, oldestLapsedAt: new Date(Date.now() - 5 * 3_600_000) } });
    const full = await computerReadiness();
    expect(full.ready).toBe(false);
    const check = full.checks.find((one) => one.name === 'pool');
    expect(check).toMatchObject({ ok: false });
    expect(check?.detail).toContain('would be refused for the pool');
    expect(check?.detail).toContain('(3, the oldest ran out 5 h ago)');
    poolNow.mockResolvedValue(null);
    expect(await computerReadiness()).toMatchObject({ ready: false, checks: expect.arrayContaining([expect.objectContaining({ name: 'pool', ok: false })]) });
    poolNow.mockRejectedValue(new Error('down'));
    expect((await computerReadiness()).checks.find((one) => one.name === 'pool')).toMatchObject({ ok: false });
  });

  it('is for super admins only', async () => {
    for (const user of [null, { id: 'u2', email: 'sara@example.test' }]) {
      session.mockResolvedValue(user);
      expect((await GET(new NextRequest('http://localhost:3333/api/admin/computer/readiness'))).status).toBe(403);
    }
  });

  it('is ready when the provider, the controls and the door all say so', async () => {
    provider.mockReturnValue(real([{ name: 'agent37 key', ok: true, detail: 'The Agent37 key works' }]));
    const answer = await computerReadiness();
    expect(answer.ready).toBe(true);
    expect(answer.checks.map((check) => check.name)).toEqual(['provider', 'agent37 key', 'usage controls', 'books and bill', 'give-backs', 'pool', 'wind-down', 'pause']);
  });

  it('says when the books did not match the provider’s bill, and when that check could not be read', async () => {
    provider.mockReturnValue(real([]));
    books.mockResolvedValue({ name: 'books and bill', ok: false, detail: 'On 2026-11-15 our books and the provider’s bill did not match (unbooked_time)' });
    const mismatch = await computerReadiness();
    expect(mismatch.ready).toBe(false);
    expect(mismatch.checks.find((check) => check.name === 'books and bill')).toMatchObject({ ok: false, detail: expect.stringContaining('did not match') });
    books.mockRejectedValue(new Error('db down'));
    expect((await computerReadiness()).checks.find((check) => check.name === 'books and bill')).toMatchObject({ ok: false, detail: expect.stringContaining('could not be read') });
  });

  it('is not ready, and says why, without a provider, with a check that failed, with controls not set, or during a wind-down', async () => {
    provider.mockReturnValue(null);
    expect((await computerReadiness()).checks[0]).toMatchObject({ name: 'provider', ok: false });
    provider.mockReturnValue(real([{ name: 'computer image', ok: false, detail: 'The computer image is being built' }]));
    expect((await computerReadiness()).ready).toBe(false);
    provider.mockReturnValue(real([]));
    settings.mockResolvedValue({ ...FULL, reserveMicros: null });
    expect((await computerReadiness()).checks.find((check) => check.name === 'usage controls')).toMatchObject({ ok: false });
    settings.mockResolvedValue(FULL);
    winding.mockResolvedValue(true);
    expect((await computerReadiness()).checks.find((check) => check.name === 'wind-down')).toMatchObject({ ok: false });
  });

  it('answers a failed provider check as a failed check, not an error', async () => {
    provider.mockReturnValue({ kind: 'real', checkup: async () => { throw new Error('boom'); } } as unknown as ComputerProvider);
    const answer = await computerReadiness();
    expect(answer.ready).toBe(false);
    expect(answer.checks.some((check) => check.detail === 'The provider could not be checked')).toBe(true);
  });
});
