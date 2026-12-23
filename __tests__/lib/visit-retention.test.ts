/**
 * How long visit records are kept (lib/visit-retention.ts): nothing is deleted until a super admin saves a number; then only records
 * older than it go, in steps, and emptying the setting stops a clean-up at once.
 */
let stored: unknown = null;
let records: { id: string; accessedAt: Date }[] = [];

const older = (where: { accessedAt: { lt: Date } }) => records.filter((record) => record.accessedAt < where.accessedAt.lt);

jest.mock('@/lib/db', () => ({
  prisma: {
    appSetting: {
      findUnique: jest.fn(async () => (stored === null ? null : { value: stored })),
      upsert: jest.fn(async ({ update }: { update: { value: unknown } }) => {
        stored = update.value;
      }),
    },
    roomAccess: {
      count: jest.fn(async ({ where }) => older(where).length),
      findMany: jest.fn(async ({ where, take }) =>
        older(where).sort((a, b) => a.accessedAt.getTime() - b.accessedAt.getTime()).slice(0, take).map(({ id }) => ({ id })),
      ),
      deleteMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        const before = records.length;
        records = records.filter((record) => !where.id.in.includes(record.id));
        return { count: before - records.length };
      }),
    },
  },
}));

import { prisma } from '@/lib/db';
import {
  countOlderThan,
  getKeepDays,
  isKeepDays,
  saveKeepDays,
  startVisitRetentionSweep,
  stopVisitRetentionSweep,
  sweepVisitRecords,
  visitSweepLimits,
} from '@/lib/visit-retention';

const NOW = new Date('2026-12-23T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60_000);

beforeEach(() => {
  jest.clearAllMocks();
  stored = null;
  records = [
    { id: 'today', accessedAt: daysAgo(0) },
    { id: 'month', accessedAt: daysAgo(31) },
    { id: 'year', accessedAt: daysAgo(400) },
  ];
  visitSweepLimits.batch = 1000;
  visitSweepLimits.rounds = 500;
  jest.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  stopVisitRetentionSweep();
  jest.restoreAllMocks();
});

it('keeps every record when nothing is set, or when what is stored cannot be read as a number of days', async () => {
  for (const value of [null, { keepDays: null }, { keepDays: 0 }, { keepDays: -1 }, { keepDays: 1.5 }, { keepDays: '30' }, { keepDays: 4000 }, {}]) {
    stored = value;
    expect(await getKeepDays()).toBeNull();
    expect(await sweepVisitRecords(NOW)).toBe(0);
    expect(records).toHaveLength(3);
  }
});

it('takes whole days from 1 to 3650', () => {
  expect([1, 30, 3650].every(isKeepDays)).toBe(true);
  expect([0, 3651, 2.5, '30', null, undefined, NaN].some(isKeepDays)).toBe(false);
});

it('counts what a number would delete, then deletes only that', async () => {
  expect(await countOlderThan(30, NOW)).toBe(2);
  await saveKeepDays(30, 'admin');
  expect(await sweepVisitRecords(NOW)).toBe(2);
  expect(records.map((record) => record.id)).toEqual(['today']);
});

it('deletes in steps, oldest first, until none are left', async () => {
  visitSweepLimits.batch = 1;
  stored = { keepDays: 30 };
  expect(await sweepVisitRecords(NOW)).toBe(2);
  expect((prisma.roomAccess.deleteMany as jest.Mock).mock.calls.map(([args]) => args.where.id.in)).toEqual([['year'], ['month']]);
});

it('stops at once when the setting is emptied during a clean-up', async () => {
  visitSweepLimits.batch = 1;
  stored = { keepDays: 30 };
  (prisma.roomAccess.deleteMany as jest.Mock).mockImplementationOnce(async () => {
    records = records.filter((record) => record.id !== 'year');
    stored = { keepDays: null };
    return { count: 1 };
  });
  expect(await sweepVisitRecords(NOW)).toBe(1);
  expect(records.map((record) => record.id)).toEqual(['today', 'month']);
});

it('deletes nothing when the setting cannot be read', async () => {
  (prisma.appSetting.findUnique as jest.Mock).mockRejectedValueOnce(new Error('down'));
  await expect(sweepVisitRecords(NOW)).rejects.toThrow('down');
  expect(records).toHaveLength(3);
});

it('runs on its timer once per process, and a failing run never escapes', async () => {
  jest.useFakeTimers();
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const run = jest.fn().mockRejectedValue(new Error('boom'));
  const second = jest.fn();
  startVisitRetentionSweep(run, 1000);
  startVisitRetentionSweep(second, 1000);
  await jest.advanceTimersByTimeAsync(2000);
  expect(run).toHaveBeenCalledTimes(2);
  expect(second).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledWith('[Visits] Clean-up failed:', 'boom');
  stopVisitRetentionSweep();
  jest.useRealTimers();
});
