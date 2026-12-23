import type { Prisma } from '@prisma/client';

/**
 * The one monthly amount every paid decision check comes out of, voice and community pages together (not the tests: each of those has its
 * own typed amount). A call reserves the most it can cost BEFORE it is sent, in one conditional update on one row, so two servers can never
 * both take the last of it, and is corrected to the measured charge afterwards. No amount typed: nothing is spent. A call whose charge is
 * not known stays counted at its maximum. The month is the database's own UTC clock, so two servers can never disagree about it.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
const ROW = 'all';

export type MonthReservation = { period: string } | { refusal: 'spending_limit_required' | 'spending_limit_reached' };

export async function readMonth(db: Db): Promise<{ limitMicros: number | null; spentMicros: number }> {
  const [row] = await db.$queryRaw<Array<{ limit: bigint | null; spent: bigint }>>`
    SELECT "limit_micros" AS "limit",
      CASE WHEN "period" = to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM') THEN "committed_micros" ELSE 0 END AS spent
    FROM "decision_month" WHERE "id" = ${ROW}`;
  return { limitMicros: row?.limit == null ? null : Number(row.limit), spentMicros: row ? Number(row.spent) : 0 };
}

export async function reserveMonth(db: Db, micros: number): Promise<MonthReservation> {
  const [taken] = await db.$queryRaw<Array<{ period: string }>>`
    UPDATE "decision_month" SET
      "committed_micros" = (CASE WHEN "period" = to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM') THEN "committed_micros" ELSE 0 END) + ${micros}::bigint,
      "period" = to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM'),
      "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = ${ROW} AND "limit_micros" IS NOT NULL
      AND (CASE WHEN "period" = to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM') THEN "committed_micros" ELSE 0 END) + ${micros}::bigint <= "limit_micros"
    RETURNING "period"`;
  if (taken) return { period: taken.period };
  return { refusal: (await readMonth(db)).limitMicros === null ? 'spending_limit_required' : 'spending_limit_reached' };
}

/** Corrects a reservation to what the call really cost. A charge that is not known leaves the maximum counted. */
export async function settleMonth(db: Db, period: string, reserved: number, actual: number | null): Promise<void> {
  if (actual === null) return;
  await db.$executeRaw`
    UPDATE "decision_month" SET "committed_micros" = GREATEST(0, "committed_micros" - ${reserved}::bigint + ${actual}::bigint), "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = ${ROW} AND "period" = ${period}`;
}

export async function setMonthLimit(db: Db, limitMicros: number | null): Promise<void> {
  await db.$executeRaw`
    INSERT INTO "decision_month" ("id", "limit_micros") VALUES (${ROW}, ${limitMicros}::bigint)
    ON CONFLICT ("id") DO UPDATE SET "limit_micros" = ${limitMicros}::bigint, "updated_at" = CURRENT_TIMESTAMP`;
}
