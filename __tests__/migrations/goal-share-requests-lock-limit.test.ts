import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Migration 20261219203000_goal_share_requests (the "Ask for more" queue of a paused check). It creates one table whose foreign key points at
 * `brick_items`, the table every check and reminder writes to: the foreign key takes a SHARE ROW EXCLUSIVE lock on it, so without a limit a long
 * transaction there makes the deploy wait with no end while every new write to `brick_items` queues behind it. It therefore runs in one
 * transaction with `SET LOCAL lock_timeout = '5s'` before its first statement, as migrations 247 to 251 do. Its one change to an existing table is a nullable column on `users` (a metadata-only change in Postgres 16), inside the same limit. No database needed.
 */
const NAME = '20261219203000_goal_share_requests';
const sql = readFileSync(join(process.cwd(), 'prisma/migrations', NAME, 'migration.sql'), 'utf8');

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

describe(`migration ${NAME} lock limit`, () => {
  it('runs in one transaction that sets the 5 s limit first and commits last', () => {
    const statements = statementsOf(sql);
    expect(statements[0]).toBe('BEGIN;');
    expect(statements[1]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(statements[statements.length - 1]).toBe('COMMIT;');
    expect(statements.filter((statement) => /^(BEGIN|COMMIT)\b/i.test(statement))).toHaveLength(2);
  });

  it('has every locking statement inside the limit, including the foreign key to brick_items', () => {
    expect(withoutLimit(sql)).toEqual([]);
    const locking = statementsOf(sql).filter((statement) => /^(CREATE|ALTER)\b/i.test(statement));
    expect(locking.some((statement) => statement.startsWith('CREATE TABLE "goal_share_requests"') && statement.includes('REFERENCES "brick_items"'))).toBe(true);
    expect(locking.some((statement) => /^CREATE UNIQUE INDEX "goal_share_requests_item_id_held_since_key"/.test(statement))).toBe(true);
  });

  it('creates its own table and indexes, and changes no table that is already in use except two nullable columns on users, inside the limit', () => {
    expect(statementsOf(sql).filter((statement) => /^ALTER\b/i.test(statement))).toEqual(['ALTER TABLE "users" ADD COLUMN "matrix_chat_verified_at" TIMESTAMP(3), ADD COLUMN "matrix_chat_verified_id" TEXT;']);
    const created = statementsOf(sql).filter((statement) => /^CREATE\b/i.test(statement)).map((statement) => statement.match(/^CREATE (?:UNIQUE )?(?:TABLE|INDEX) "[a-z_]+"/)?.[0]);
    expect(created).toEqual([
      'CREATE TABLE "goal_share_requests"',
      'CREATE UNIQUE INDEX "goal_share_requests_item_id_held_since_key"',
      'CREATE INDEX "goal_share_requests_answered_at_created_at_idx"',
      'CREATE INDEX "goal_share_requests_told_at_claimed_at_idx"',
    ]);
  });

  it('is found by the check when the limit or the transaction is missing', () => {
    expect(withoutLimit(sql.replace("SET LOCAL lock_timeout = '5s';", ''))).not.toEqual([]);
    expect(withoutLimit(sql.replace('BEGIN;', ''))).not.toEqual([]);
    expect(withoutLimit(sql.replace(/SET LOCAL lock_timeout = '5s';/, "SET LOCAL lock_timeout = '5s'; SET LOCAL lock_timeout = '0';"))).not.toEqual([]);
  });
});
