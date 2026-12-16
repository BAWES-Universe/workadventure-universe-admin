import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FactReport } from '../helpers/run-artifact-facts';
import { acceptRender, recordFact } from '@/lib/artifact-analytics/facts';

describe('Apps on a migrated database with no PostHog key', () => {
  let report: FactReport;
  beforeAll(() => {
    const result = execFileSync(process.execPath, ['--import', 'tsx', path.join(__dirname, '../helpers/run-artifact-facts.ts')], { encoding: 'utf8' });
    report = JSON.parse(result.trim().split('\n').pop()!);
  }, 180_000);

  it('opens through the real game API and verifies the host receipt of another account', () => {
    expect(report.route.reader).toEqual({ status: 200, receipt: 204, verified: true });
  });

  it.each(['owner', 'reviewer'] as const)('keeps the real %s route from advancing the clock', (viewer) => {
    expect(report.route[viewer]).toEqual({ status: 200, receipt: 204, verified: false });
  });

  it('keeps the sharing transition, publications and completed copies, including an unknown source version', () => {
    expect(report.actions).toMatchObject([
      { action: 'copy', artifact_id: 'copy', version: 1, user_id: 'reader', source_id: 'app', source_version: 2 },
      { action: 'copy', artifact_id: 'legacy', version: 1, user_id: 'reader', source_id: 'app', source_version: null },
      { action: 'publish', artifact_id: 'app', version: 1, user_id: 'maker' },
      { action: 'share', from_scope: 'chat', to_scope: 'link', from_change: 'openers', to_change: 'owner', by_owner: true },
      { action: 'unpublish', artifact_id: 'app', version: 2, user_id: 'maker' },
    ]);
  });

  it('starts unknown, even after a successful open without a verified render', () => {
    expect(report.withoutData).toBeNull();
    expect(report.before).toBeNull();
  });

  it.each(['expired', 'owner', 'ownerAsReader', 'reviewer', 'brick', 'guestAccount', 'unknownAccount', 'guestWithId', 'personWithoutId', 'missingVersion', 'missingApp'] as const)(
    'refuses %s', (why) => expect(report.excluded[why]).toBe(false),
  );

  it('keeps a single anonymous receipt apart from verified renders', () => {
    expect(report.apart).toEqual([{ viewer: 'brick', user_id: null }, { viewer: 'guest', user_id: null }]);
    expect(report.guestClock).toBe(0);
    expect(report.anonymous).toEqual([true, false]);
    expect(report.guestFact).toMatchObject({
      action: 'open', viewer: 'guest', surface: 'public', user_id: null,
      anonymous_rendered_at: expect.any(String), verified_rendered_at: null,
    });
  });

  it.each(['app', 'version', 'account', 'surface', 'openedAt'] as const)(
    'requires the same %s as the recorded opening', (field) => expect(report.mismatches[field]).toBe(false),
  );

  it('accepts once even when two receipts arrive together and another arrives later', () => {
    expect(report.accepted.sort()).toEqual([false, true]);
    expect(report.after).toEqual(expect.any(String));
    expect(report.retry).toBe(false);
    expect(report.afterRetry).toEqual(report.after);
  });

  it('preserves a receipt arriving before the open write, one person across days, and independent version counts', () => {
    expect(report.beforeWrite).toBe(true);
    expect(report.firstOnly).toEqual([{ version: 1, renders: 2, people: 1, days: 2 }]);
    expect(report.anotherVersion).toBe(true);
    expect(report.both).toEqual([{ version: 1, renders: 2, people: 1, days: 2 }, { version: 2, renders: 1, people: 1, days: 1 }]);
  });

  it('cannot wind the clock backwards or save only half the receipt when a table is unavailable', () => {
    expect(report.retained).toBe(true);
    expect(report.unavailable).toBe(false);
    expect(report.afterFailure).toEqual(report.both);
  });
});

it('keeps every schema statement within the Orbit migration lock deadline', () => {
  const sql = readFileSync(path.join(__dirname, '../../prisma/migrations/20261217010000_artifact_facts/migration.sql'), 'utf8')
    .replace(/--.*$/gm, '').trim();
  expect(sql.startsWith("SET lock_timeout = '5s';")).toBe(true);
  expect(sql.endsWith('RESET lock_timeout;')).toBe(true);
  expect(sql.match(/\b(?:SET|RESET)\b/gi)).toHaveLength(2);
});

it('drops when the isolated writer is full and never retries a failed write', async () => {
  const target = globalThis as typeof globalThis & { artifactFactsPool?: unknown };
  const query = jest.fn().mockRejectedValue(new Error('disconnected'));
  const pool = { waitingCount: 2047, totalCount: 1, idleCount: 0, query };
  target.artifactFactsPool = pool;
  try {
    const publish = () => recordFact({ name: 'artifact_published', artifactId: 'sample', version: 1 }, 'maker', Date.now());
    await publish();
    expect(query).not.toHaveBeenCalled();
    pool.waitingCount--;
    await publish();
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    delete target.artifactFactsPool;
  }
});

it.each(['owner', 'brick', 'reviewer'] as const)('discards %s receipts before any database write', async (viewer) => {
  const target = globalThis as typeof globalThis & { artifactFactsPool?: unknown };
  const query = jest.fn().mockResolvedValue({ rowCount: 1 });
  target.artifactFactsPool = { query };
  try {
    expect(await acceptRender({ viewer, openingId: 'sample', artifactId: 'app', version: 1, userId: 'account', surface: 'game', openedAt: Date.now() })).toBe(false);
    expect(query).not.toHaveBeenCalled();
  } finally {
    delete target.artifactFactsPool;
  }
});
