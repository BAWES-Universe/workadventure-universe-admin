import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (name: string) => readFileSync(join(process.cwd(), 'prisma/migrations', name, 'migration.sql'), 'utf8');
const sql = read('20261217131000_decision_spend');
const month = read('20261223120000_decision_connections');

describe('the spending ledger migration', () => {
  it('has no amount and no retry count in it: both start empty', () => {
    expect(sql).not.toMatch(/limit_micros/i);
    expect(sql).toMatch(/"paid_reject_retries" INTEGER,/i);
    expect(month).toMatch(/"limit_micros" BIGINT CHECK/i);
    for (const text of [sql, month]) expect(text).not.toMatch(/"limit_micros" BIGINT NOT NULL|"limit_micros"[^,]*DEFAULT|INSERT INTO/i);
  });

  it('creates the table and the log index inside one lock-bounded transaction that makes no change to an existing table', () => {
    expect(sql).toMatch(/^\s*BEGIN;\s*SET LOCAL lock_timeout = '5s';/i);
    expect(sql).toMatch(/COMMIT;\s*$/i);
    expect(sql.match(/\bALTER TABLE\b/gi) ?? []).toHaveLength(0);
    expect(sql.match(/CREATE TABLE/gi)).toHaveLength(1);
    expect(sql).toMatch(/CREATE INDEX "decision_logs_slot_subject_ref_idx" ON "decision_logs"\("slot", "subject_ref"\)/i);
  });

  it('refuses a zero amount, a negative count and a negative total in the table itself', () => {
    expect(month).toMatch(/"limit_micros" IS NULL OR "limit_micros" > 0/i);
    expect(month).toMatch(/"committed_micros" BIGINT NOT NULL DEFAULT 0 CHECK \("committed_micros" >= 0\)/i);
    expect(sql).toMatch(/"committed_micros" >= 0/i);
    expect(sql).toMatch(/"paid_reject_retries" IS NULL OR "paid_reject_retries" >= 0/i);
  });
});
