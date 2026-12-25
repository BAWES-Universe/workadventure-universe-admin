import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Migrations 252 to 254 (App accounting). 252 changes an existing table (a column and an index on `app_use_outcomes`) and 254 adds a table that
 * points at `meter_events`, the table every reply, App use and computer minute writes to: its foreign key takes a SHARE ROW EXCLUSIVE lock on it,
 * so without a limit a long transaction there makes the deploy wait with no end while every new meter write queues behind it. Both run in one
 * transaction with `SET LOCAL lock_timeout = '5s'` before the first statement, as migrations 247 and 248 do. 253 and 255 each create one table and point at nothing.
 * The later App migrations that point at `users` (address approvals, usage waits) keep the same limit.
 * No database needed.
 */
const read = (name: string) => readFileSync(join(process.cwd(), 'prisma/migrations', name, 'migration.sql'), 'utf8');
const RECEIPTS = '20261218180000_app_use_receipts';
const WITHDRAWALS = '20261218181000_app_use_withdrawals';
const CORRECTIONS = '20261218182000_instant_meter_corrections';
const COLLISIONS = '20261218183000_app_use_collisions';
const APPROVALS = '20261219110000_app_address_approvals';
const WAITS = '20261219143000_usage_waits';

/** The statements of a migration in order, with comments removed. */
function statementsOf(text: string): string[] {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean)
    .map((statement) => `${statement};`);
}

/** The statements that lock something, found by their first words, that are not inside a limited transaction. */
function withoutLimit(text: string): string[] {
  const unprotected: string[] = [];
  let inTransaction = false;
  let limited = false;
  for (const statement of statementsOf(text)) {
    if (/^BEGIN\s*;$/i.test(statement)) inTransaction = true;
    else if (/^SET\s+LOCAL\s+lock_timeout\s*=\s*'5s'\s*;$/i.test(statement) && inTransaction) limited = true;
    else if (/^(COMMIT|ROLLBACK)\s*;$/i.test(statement)) {
      inTransaction = false;
      limited = false;
    } else if (/^(SET|RESET)\b/i.test(statement)) limited = false;
    else if (/^(CREATE|ALTER|DROP)\b/i.test(statement) && !limited) unprotected.push(statement);
  }
  return unprotected;
}

describe.each([RECEIPTS, CORRECTIONS, APPROVALS, WAITS])('migration %s lock limit', (name) => {
  const sql = read(name);

  it('runs in one transaction that sets the 5 s limit first and commits last', () => {
    const statements = statementsOf(sql);
    expect(statements[0]).toBe('BEGIN;');
    expect(statements[1]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(statements[statements.length - 1]).toBe('COMMIT;');
    expect(statements.filter((statement) => /^(BEGIN|COMMIT)\b/i.test(statement))).toHaveLength(2);
  });

  it('has every locking statement inside the limit', () => {
    expect(withoutLimit(sql)).toEqual([]);
    expect(statementsOf(sql).some((statement) => /^(CREATE|ALTER)\b/i.test(statement))).toBe(true);
  });

  it('is found by the check when the limit or the transaction is missing', () => {
    expect(withoutLimit(sql.replace("SET LOCAL lock_timeout = '5s';", ''))).not.toEqual([]);
    expect(withoutLimit(sql.replace('BEGIN;', ''))).not.toEqual([]);
    expect(withoutLimit(sql.replace(/SET LOCAL lock_timeout = '5s';/, "SET LOCAL lock_timeout = '5s'; SET LOCAL lock_timeout = '0';"))).not.toEqual([]);
  });
});

describe('migration 254 (Instant corrections)', () => {
  const sql = read(CORRECTIONS);

  it('points at meter_events inside the limit, and tells the deployer how to roll it back', () => {
    expect(sql).toMatch(/REFERENCES "meter_events"/);
    expect(sql).toContain(`prisma migrate resolve --rolled-back ${CORRECTIONS}`);
  });
});

describe('migration 253 (withdrawals)', () => {
  it('creates one table that points at nothing, so it takes no lock on a table that is in use', () => {
    const sql = read(WITHDRAWALS);
    expect(statementsOf(sql)).toHaveLength(1);
    expect(sql).toMatch(/^CREATE TABLE "app_use_withdrawals"/);
    expect(sql).not.toMatch(/REFERENCES|ALTER TABLE/i);
  });
});

describe('migration 255 (receipt collisions)', () => {
  it('creates one table and its date index, points at nothing, and alters no table that is in use', () => {
    const sql = read(COLLISIONS);
    expect(statementsOf(sql).map((statement) => statement.split(' ').slice(0, 3).join(' '))).toEqual(['CREATE TABLE "app_use_collisions"', 'CREATE INDEX "app_use_collisions_recorded_at_idx"']);
    expect(sql).not.toMatch(/REFERENCES|ALTER TABLE/i);
    expect(sql).toContain('DROP TABLE "app_use_collisions"');
  });
});
