/**
 * A small in-memory stand-in for the `voiceProvider` rows the key-health code reads and writes (#749): it understands only
 * the `where` and `data` shapes lib/voice-key-health.ts uses, so a test shows what the rows end up as.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ProviderRow = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Where = Record<string, any>;

const is = (value: unknown, test: unknown): boolean => {
  // As in Prisma, a filter left undefined filters nothing
  if (test === undefined) return true;
  if (test !== null && typeof test === 'object' && !(test instanceof Date)) {
    const t = test as Record<string, unknown>;
    if ('not' in t) return !is(value, t.not);
    if ('gt' in t) return (value as number) > (t.gt as number);
    if ('gte' in t) return (value as number) >= (t.gte as number);
    if ('lt' in t) return value !== null && value !== undefined && (value as Date).getTime() < (t.lt as Date).getTime();
  }
  if (test instanceof Date) return value instanceof Date && value.getTime() === test.getTime();
  return (value ?? null) === test;
};

export const matches = (row: ProviderRow, where: Where): boolean =>
  Object.entries(where).every(([field, test]) => {
    if (field === 'OR') return (test as Where[]).some((branch) => matches(row, branch));
    if (field === 'AND') return (test as Where[]).every((branch) => matches(row, branch));
    return is(row[field], test);
  });

export const applyData = (row: ProviderRow, data: ProviderRow) => {
  for (const [field, value] of Object.entries(data)) {
    row[field] = value !== null && typeof value === 'object' && !(value instanceof Date) && 'increment' in value ? (row[field] ?? 0) + (value as { increment: number }).increment : value;
  }
};

const copy = (row: ProviderRow | undefined) => (row ? { ...row } : null);

/** The `voiceProvider` delegate over `rows`. */
export const voiceProviderTable = (rows: () => ProviderRow[]) => ({
  // A read is a copy, as from the database: what is written afterwards does not change what was read
  findFirst: async ({ where }: { where: Where }) => copy(rows().find((row) => matches(row, where))),
  findUnique: async ({ where }: { where: Where }) => copy(rows().find((row) => matches(row, where))),
  updateMany: async ({ where, data }: { where: Where; data: ProviderRow }) => {
    const hit = rows().filter((row) => matches(row, where));
    for (const row of hit) applyData(row, data);
    return { count: hit.length };
  },
});
