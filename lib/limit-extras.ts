import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * Extra a super admin gives one person on a limit that is counted, until a day: more AI replies in each reply window, more money of
 * App uses in the month, or more voice seconds in the month. Each limit's own check adds it to the person's usual limit; nothing
 * else changes, and the limits everyone shares stay as they are. Computer and Instant Apps money is a gift in the credit books.
 */
export const EXTRA_KINDS = ['replies', 'apps', 'voice'] as const;
export type ExtraKind = (typeof EXTRA_KINDS)[number];

/** The most one extra may be, so a slip of the keyboard is refused: 100,000 replies, $100,000, or a month of voice. */
export const MOST: Record<ExtraKind, number> = { replies: 100_000, apps: 100_000_000_000, voice: 31 * 24 * 60 * 60 };

type Db = Pick<Prisma.TransactionClient, 'limitExtra'>;

/** What is running for this person now, added up. A read that fails gives nothing extra: the usual limit still holds. */
export async function extraFor(personId: string, what: ExtraKind, now: Date = new Date(), db: Db = prisma): Promise<number> {
  try {
    const sum = await db.limitExtra.aggregate({ where: { personId, what, startsAt: { lte: now }, endsAt: { gt: now } }, _sum: { amount: true } });
    return Number(sum?._sum.amount ?? 0);
  } catch (error) {
    console.error('[LimitExtra] Could not read:', error instanceof Error ? error.message : 'unknown');
    return 0;
  }
}

/** The same for everyone at once. A read that fails gives nobody anything extra. */
export async function extrasByPerson(what: ExtraKind, now: Date = new Date()): Promise<Map<string, number>> {
  try {
    const rows = await prisma.limitExtra.groupBy({ by: ['personId'], where: { what, startsAt: { lte: now }, endsAt: { gt: now } }, _sum: { amount: true } });
    return new Map(rows.map((row) => [row.personId, Number(row._sum.amount ?? 0)]));
  } catch (error) {
    console.error('[LimitExtra] Could not read:', error instanceof Error ? error.message : 'unknown');
    return new Map();
  }
}

/** Everyone with an extra running, and the latest day theirs ends. */
export async function peopleWithExtras(now: Date = new Date()): Promise<{ personId: string; endsAt: Date }[]> {
  return prisma.limitExtra.findMany({ where: { startsAt: { lte: now }, endsAt: { gt: now } }, select: { personId: true, endsAt: true } });
}

export class ExtraKeyUsed extends Error {
  constructor() {
    super('That was already given with other figures.');
  }
}

/** Gives the extra once: the same key again answers false and gives nothing, and the same key with other figures is refused. */
export async function giveExtra(input: { grantKey: string; personId: string; what: ExtraKind; amount: number; endsAt: Date; givenById: string }, now: Date = new Date()): Promise<boolean> {
  const { count } = await prisma.limitExtra.createMany({ data: [{ ...input, amount: BigInt(input.amount), startsAt: now }], skipDuplicates: true });
  if (count === 1) return true;
  const saved = await prisma.limitExtra.findUnique({ where: { grantKey: input.grantKey } });
  if (!saved || saved.personId !== input.personId || saved.what !== input.what || Number(saved.amount) !== input.amount || saved.endsAt.getTime() !== input.endsAt.getTime()) throw new ExtraKeyUsed();
  return false;
}
