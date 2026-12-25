import type { Prisma } from '@prisma/client';

/**
 * What the paid decision checks have cost in a calendar month, voice and community pages together: a count, never a stop (a test books its
 * own cost and is not in it). A call is counted at the most it can cost BEFORE it is sent and corrected to the measured charge afterwards,
 * so a call whose charge is never known stays counted at its maximum. The month is the database's own UTC clock, so two servers can never
 * disagree about it.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
const ROW = 'all';

export async function readMonth(db: Db): Promise<{ spentMicros: number }> {
  const [row] = await db.$queryRaw<Array<{ spent: bigint }>>`
    SELECT CASE WHEN "period" = to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM') THEN "committed_micros" ELSE 0 END AS spent
    FROM "decision_month" WHERE "id" = ${ROW}`;
  return { spentMicros: row ? Number(row.spent) : 0 };
}

export async function countMonth(db: Db, micros: number): Promise<{ period: string }> {
  const [row] = await db.$queryRaw<Array<{ period: string }>>`
    INSERT INTO "decision_month" ("id", "period", "committed_micros")
    VALUES (${ROW}, to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM'), ${micros}::bigint)
    ON CONFLICT ("id") DO UPDATE SET
      "committed_micros" = (CASE WHEN "decision_month"."period" = EXCLUDED."period" THEN "decision_month"."committed_micros" ELSE 0 END) + ${micros}::bigint,
      "period" = EXCLUDED."period",
      "updated_at" = CURRENT_TIMESTAMP
    RETURNING "period"`;
  return { period: row.period };
}

/** Corrects a count to what the call really cost. A charge that is not known leaves the maximum counted. */
export async function settleMonth(db: Db, period: string, reserved: number, actual: number | null): Promise<void> {
  if (actual === null) return;
  await db.$executeRaw`
    UPDATE "decision_month" SET "committed_micros" = GREATEST(0, "committed_micros" - ${reserved}::bigint + ${actual}::bigint), "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = ${ROW} AND "period" = ${period}`;
}
