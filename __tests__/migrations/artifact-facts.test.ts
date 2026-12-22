import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FactReport } from '../helpers/run-artifact-facts';
import { acceptRender, recordFact, ANONYMOUS_RENDERS_PER_MINUTE, OPEN_ROWS_PER_MINUTE } from '@/lib/artifact-analytics/facts';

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

  it('writes at most one minute\'s budget of opening rows per App version, however many pages are loaded, and not for other Apps', () => {
    expect(report.limits.flooded).toBe(OPEN_ROWS_PER_MINUTE);
    expect(report.limits.nextMinute).toBe(1);
    expect(report.limits.otherApp).toBe(1);
  });

  it('counts the minute on the clock, so a write held up and committed after later ones cannot make a 121st row in its minute', () => {
    expect(report.limits.outOfOrder).toEqual({ impressions: OPEN_ROWS_PER_MINUTE, receipt: false, secondPath: OPEN_ROWS_PER_MINUTE, nextMinute: 1 });
  });

  it('states in the operating contract that the opening budget is a clock-minute bucket per kind of row and what that allows across a boundary', () => {
    const doc = readFileSync(path.join(__dirname, '../../docs/analytics/artifacts.md'), 'utf8');
    expect(doc).toContain(`At most ${OPEN_ROWS_PER_MINUTE} rows of each kind per App version in each clock minute`);
    expect(doc).toContain(`up to ${OPEN_ROWS_PER_MINUTE * 2} rows of one kind in a short interval`);
    expect(doc).toContain('cannot make a 121st row');
    expect(doc).not.toContain('in any one minute, whether a page load');
    expect(doc).not.toContain('The same bucket bounds');
  });

  it('gives each kind of row its own minute budget for an App version: openings, Discover impressions, Discover openings and saves do not take each other\'s room', () => {
    expect(report.limits.perKind).toEqual({ impression: OPEN_ROWS_PER_MINUTE, discoverOpen: OPEN_ROWS_PER_MINUTE, star: OPEN_ROWS_PER_MINUTE, open: OPEN_ROWS_PER_MINUTE });
  });

  it('keeps one save fact per member and App version however often they save it again, inside the minute\'s budget', () => {
    expect(report.limits.saved).toEqual({ afterRepeats: 1, twoMembers: 2, anotherVersion: 1, template: 1, minuteBudget: OPEN_ROWS_PER_MINUTE });
  });

  it('holds a receipt that would create an opening row to the opening budget, and still updates a stored one', () => {
    expect(report.limits.receiptCap).toEqual({ created: false, stored: true, rows: OPEN_ROWS_PER_MINUTE });
  });

  it('accepts a guest\'s verified render only up to the minute\'s budget for the App version', () => {
    expect(report.limits.anonymous.filter(Boolean)).toHaveLength(ANONYMOUS_RENDERS_PER_MINUTE);
    expect(report.limits.anonymous.slice(ANONYMOUS_RENDERS_PER_MINUTE)).toEqual([false, false, false, false, false]);
    expect(report.limits.guestRenders).toBe(ANONYMOUS_RENDERS_PER_MINUTE);
  });

  it('accepts one verified render per account per App version per hour, and a different account or a later hour again', () => {
    expect(report.limits.account).toEqual({ first: true, again: false, otherPerson: true, afterAnHour: true });
  });

  it('holds every shared limit across separate workers racing at once (real Postgres only)', () => {
    // PGlite has one session, so there is nothing to race: the database tests workflow runs this on a real server.
    if (!report.limits.race) return;
    expect(report.limits.race).toEqual({ verified: 1, guests: ANONYMOUS_RENDERS_PER_MINUTE, rows: OPEN_ROWS_PER_MINUTE });
  });

  it('deletes openings that never rendered after the retention period, and nothing that is a record', () => {
    expect(report.limits.retention).toEqual({ before: 3, swept: 1, left: 2, kept: 1, staleLeft: 0 });
  });

  it('erases every fact that names an account, and only those', () => {
    expect(report.limits.erasure.named).toBeGreaterThan(0);
    expect(report.limits.erasure).toMatchObject({ erased: report.limits.erasure.named, left: 0 });
    expect(report.limits.erasure.others).toBeGreaterThan(0);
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
  // The retention sweep and the erasure of one account read by time and by account.
  expect(sql).toContain('CREATE INDEX "artifact_facts_occurred_at_idx" ON "artifact_facts"("occurred_at")');
  expect(sql).toContain('CREATE INDEX "artifact_facts_user_id_idx" ON "artifact_facts"("user_id")');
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

it('looks for old unrendered openings at most once an hour, in this process', async () => {
  const target = globalThis as typeof globalThis & { artifactFactsPool?: unknown };
  const query = jest.fn().mockResolvedValue({ rowCount: 0 });
  // An opening is written in a transaction that takes the App version's lock first
  const connect = jest.fn().mockResolvedValue({ query, release: jest.fn() });
  target.artifactFactsPool = { query, connect, waitingCount: 0, totalCount: 0, idleCount: 0 };
  const open = (n: number) => recordFact({ name: 'artifact_opened', artifactId: 'app', version: 1, openingId: `0000000${n}-0000-4000-8000-000000000000`, surface: 'public', viewer: 'guest' }, null, Date.now());
  try {
    await open(1);
    await open(2);
    await open(3);
    const deletes = query.mock.calls.filter(([sql]) => String(sql).startsWith('DELETE FROM artifact_facts'));
    expect(deletes.length).toBeLessThanOrEqual(1);
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO artifact_facts'))).toHaveLength(3);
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
