/**
 * The picked-reminder index is built on records that already exist, so it must not be built while 20261217080000 holds ACCESS EXCLUSIVE on the three
 * check tables: it has its own migration, CONCURRENTLY, with nothing else in the file. No database needed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const sql = (name: string) =>
  readFileSync(join(process.cwd(), 'prisma/migrations', name, 'migration.sql'), 'utf8').replace(/^--.*$/gm, '');

describe('the index on picked reminders', () => {
  it('is not built by the migration that locks the check tables', () => {
    expect(sql('20261217080000_check_item_actions')).not.toMatch(/INDEX[^;]*ON "brick_check_records"/i);
  });

  it('is built CONCURRENTLY, alone in its own migration', () => {
    const statements = sql('20261217113000_check_records_remind_index').split(';').map((one) => one.trim()).filter(Boolean);
    expect(statements).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "brick_check_records_remind_at_item_id_idx" ON "brick_check_records"("remind_at", "item_id")',
    ]);
  });
});
