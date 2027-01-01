import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { answerRequests, lockRequests, openRequestFor } from '@/lib/meter-requests';
import { getServerLimitsOrThrow } from '@/lib/bot-limits';
import { FAIR_USAGE_WINDOW_HOURS } from '@/lib/bot-limit-values';

/**
 * Extra a super admin gives one person on a limit that is counted, until a day: more AI replies in each reply window, more money of
 * App uses in the month, or more voice seconds in the month. Each limit's own check adds it to the person's usual limit; nothing
 * else changes, and the limits everyone shares stay as they are. Computer and Instant Apps money is a gift in the credit books.
 */
export const EXTRA_KINDS = ['replies', 'apps', 'voice'] as const;
export type ExtraKind = (typeof EXTRA_KINDS)[number];

type Db = Pick<Prisma.TransactionClient, 'limitExtra'>;

/** What is running for this person now, added up, for showing it: a read that fails throws, so a page never shows none for unknown. */
export async function readExtraFor(personId: string, what: ExtraKind, now: Date = new Date(), db: Db = prisma): Promise<number> {
  const sum = await db.limitExtra.aggregate({ where: { personId, what, endedAt: null, startsAt: { lte: now }, endsAt: { gt: now } }, _sum: { amount: true } });
  return Number(sum?._sum.amount ?? 0);
}

/** The same for a limit's own check: a read that fails gives nothing extra, so the usual limit still holds. */
export async function extraFor(personId: string, what: ExtraKind, now: Date = new Date(), db: Db = prisma): Promise<number> {
  // Inside a caller's transaction a failed statement would leave it unusable: a savepoint, rolled back to, lets their work go on
  const raw = db !== prisma ? (db as Partial<Prisma.TransactionClient>).$executeRaw?.bind(db) : undefined;
  if (raw) await raw`SAVEPOINT limit_extra_read`;
  try {
    const amount = await readExtraFor(personId, what, now, db);
    if (raw) await raw`RELEASE SAVEPOINT limit_extra_read`;
    return amount;
  } catch (error) {
    if (raw) await raw`ROLLBACK TO SAVEPOINT limit_extra_read`.catch(() => undefined);
    console.error('[LimitExtra] Could not read:', error instanceof Error ? error.message : 'unknown');
    return 0;
  }
}

/** `readExtraFor` for everyone at once, for a report: a read that fails throws. */
export async function extrasByPerson(what: ExtraKind, now: Date = new Date()): Promise<Map<string, number>> {
  const rows = await prisma.limitExtra.groupBy({ by: ['personId'], where: { what, endedAt: null, startsAt: { lte: now }, endsAt: { gt: now } }, _sum: { amount: true } });
  return new Map(rows.map((row) => [row.personId, Number(row._sum.amount ?? 0)]));
}

/** Everyone with an extra running, and the latest day theirs ends. */
export async function peopleWithExtras(now: Date = new Date()): Promise<{ personId: string; endsAt: Date }[]> {
  return prisma.limitExtra.findMany({ where: { endedAt: null, startsAt: { lte: now }, endsAt: { gt: now } }, select: { personId: true, endsAt: true } });
}

export class ExtraKeyUsed extends Error {
  constructor() {
    super('That was already given with other figures.');
  }
}

export class ExtraAlreadyRunning extends Error {
  constructor() {
    super('They already have this extra until that day. Nothing was added.');
  }
}

/**
 * Gives the extra once: the same key again answers false and gives nothing, and the same key with other figures is refused. The same
 * figures under another key while that extra still runs is refused too: the answer to the first try was lost and the form opened
 * again, or a second admin gave the same thing. `again` is the admin saying they mean a second one.
 */
export async function giveExtra(input: { grantKey: string; personId: string; what: ExtraKind; amount: number; endsAt: Date; givenById: string }, now: Date = new Date(), { again = false }: { again?: boolean } = {}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`limit_extra:${input.personId}`}))`;
    const saved = await tx.limitExtra.findUnique({ where: { grantKey: input.grantKey } });
    if (saved) {
      if (saved.personId !== input.personId || saved.what !== input.what || Number(saved.amount) !== input.amount || saved.endsAt.getTime() !== input.endsAt.getTime()) throw new ExtraKeyUsed();
      return false;
    }
    const same = !again && (await tx.limitExtra.findFirst({ where: { personId: input.personId, what: input.what, amount: BigInt(input.amount), endsAt: input.endsAt, endedAt: null }, select: { grantKey: true } }));
    if (same) throw new ExtraAlreadyRunning();
    await tx.limitExtra.create({ data: { ...input, amount: BigInt(input.amount), startsAt: now } });
    // More replies is what an ask for replies asked for: answered in the same save
    if (input.what === 'replies') {
      await answerRequests(input.personId, input.grantKey, now, now, 'replies', tx);
      // A small extra can leave the rounded share unchanged. Only answer a request for that share when a task can use it.
      await lockRequests(tx, input.personId, 'tasks');
      if (await openRequestFor(input.personId, 'tasks', tx)) {
        const { goalsRoom } = await import('@/lib/brick-items');
        const { fairUsage, bricks } = await getServerLimitsOrThrow(tx);
        const room = await goalsRoom(input.personId, now, tx, { signedIn: fairUsage.signedIn, windowHours: FAIR_USAGE_WINDOW_HOURS, goalsShare: bricks.goalsShare });
        if (room.ok) await answerRequests(input.personId, input.grantKey, now, now, 'tasks', tx);
      }
    }
    return true;
  });
}

/**
 * "End it now": the extra stops counting from this moment, and the row keeps the day it was to end, when it was ended and by whom.
 * What was used stays used. Answers false when there is nothing running under that key.
 */
export async function endExtra(personId: string, grantKey: string, endedById: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await prisma.limitExtra.updateMany({ where: { grantKey, personId, endedAt: null, endsAt: { gt: now } }, data: { endedAt: now, endedById } });
  return count === 1;
}
