import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.cwd(), 'prisma/migrations/20261217131000_decision_spend');
const sql = readFileSync(join(dir, 'migration.sql'), 'utf8');

describe('the spending ledger migration', () => {
  it('has no budget and no retry count in it: both start empty', () => {
    expect(sql).toMatch(/"limit_micros" BIGINT,/i);
    expect(sql).toMatch(/"paid_reject_retries" INTEGER,/i);
    expect(sql).not.toMatch(/"limit_micros" BIGINT NOT NULL|DEFAULT [1-9]|INSERT INTO/i);
  });

  it('creates the table and the log index inside one lock-bounded transaction that makes no change to an existing table', () => {
    expect(sql).toMatch(/^\s*BEGIN;\s*SET LOCAL lock_timeout = '5s';/i);
    expect(sql).toMatch(/COMMIT;\s*$/i);
    expect(sql.match(/\bALTER TABLE\b/gi) ?? []).toHaveLength(0);
    expect(sql.match(/CREATE TABLE/gi)).toHaveLength(1);
    expect(sql).toMatch(/CREATE INDEX "decision_logs_slot_subject_ref_idx" ON "decision_logs"\("slot", "subject_ref"\)/i);
  });

  it('refuses a zero budget, a negative count and a negative total in the table itself', () => {
    expect(sql).toMatch(/"limit_micros" IS NULL OR "limit_micros" > 0/i);
    expect(sql).toMatch(/"committed_micros" >= 0/i);
    expect(sql).toMatch(/"paid_reject_retries" IS NULL OR "paid_reject_retries" >= 0/i);
  });
});
