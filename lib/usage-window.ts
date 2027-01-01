import { Prisma } from '@prisma/client';

/**
 * The one place that says which usage rows are in a window that began at `since`. A row counts by the moment its reply was asked for, or
 * its goal or task's try was let in (`countedAt`), and by its date when it has none. A further call of a reply already counted (`again`)
 * is in no window. The bar a person sees and the checks that stop a reply both read this, so they always agree.
 */
export const countedSince = (since: Date) =>
  ({
    again: false,
    AND: [{ OR: [{ countedAt: { gte: since } }, { countedAt: null, timestamp: { gte: since } }] }],
  }) satisfies Prisma.BotsAiUsageWhereInput;

/** The same, in SQL, for the usage rows joined as `a`. */
export const countedSinceSql = (since: Date) => Prisma.sql`a."again" = false AND COALESCE(a."counted_at", a."timestamp") >= ${since}`;
