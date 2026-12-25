import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The app wakes migration locks `brick_items` (the new table's foreign key) and `brick_item_runs` (the new column): a lock
 * limit around both, and items before their runs, the order the app takes them. No database needed.
 */
const statements = readFileSync(join(process.cwd(), 'prisma/migrations/20261223180000_app_wakes/migration.sql'), 'utf8')
  .replace(/^\s*--.*$/gm, '')
  .split(';')
  .map((statement) => statement.trim())
  .filter(Boolean);

it('limits its wait for locks from the first statement to the last', () => {
  expect(statements[0]).toBe("SET lock_timeout = '5s'");
  expect(statements[statements.length - 1]).toBe('RESET lock_timeout');
  expect(statements.filter((statement) => /lock_timeout/i.test(statement))).toHaveLength(2);
});

it('makes brick_wakes and its foreign key before it changes brick_item_runs', () => {
  const at = (start: string) => statements.findIndex((statement) => statement.startsWith(start));
  expect(at('CREATE TABLE "brick_wakes"')).toBeGreaterThan(0);
  expect(at('ALTER TABLE "brick_wakes" ADD CONSTRAINT')).toBeGreaterThan(at('CREATE TABLE "brick_wakes"'));
  expect(at('ALTER TABLE "brick_item_runs"')).toBeGreaterThan(at('ALTER TABLE "brick_wakes" ADD CONSTRAINT'));
});
