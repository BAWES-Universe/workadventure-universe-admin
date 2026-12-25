import { prisma } from '@/lib/db';
import { createGiftFor, endGift, issuerFor } from '@/lib/grants-admin';
import { ensureIssued, type SkipReason } from '@/lib/credit-issue';
import { EXTRA_KINDS, ExtraAlreadyRunning, MOST, giveExtra, type ExtraKind } from '@/lib/limit-extras';
import { answerRequests } from '@/lib/meter-requests';
import { microsOfDollars } from '@/lib/grants-view';
import { GIVE_KINDS, type GiveKind } from '@/lib/people-overview-view';

/**
 * "Give extra" on the People page. A limit that is counted (replies, App uses, voice) takes an extra on top of the person's usual
 * until the day; computer time and Instant Apps take money, as a gift in the credit books. Either way it ends by itself, costs the
 * person nothing, and answers what they asked for.
 */

/** The furthest ahead an extra may end: one year, as gifts and extra usage already do. */
const MAX_AHEAD = 366 * 24 * 60 * 60 * 1000;

export class GiveRefused extends Error {}

export interface GiveInput {
  grantKey: string;
  personId: string;
  what: GiveKind;
  /** As typed: replies, dollars, or minutes. */
  amount: string;
  endsAt: string;
}

const whole = (text: string) => (/^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : null);

/** The typed amount in the unit it is stored in, or null when it is not one that can be given. */
export function storedAmount(what: GiveKind, text: string): number | null {
  if (what === 'computer' || what === 'instant') return microsOfDollars(text);
  if (what === 'apps') {
    const micros = microsOfDollars(text);
    return micros !== null && micros <= MOST.apps ? micros : null;
  }
  const count = whole(text);
  if (count === null) return null;
  const amount = what === 'voice' ? count * 60 : count;
  return amount > 0 && amount <= MOST[what] ? amount : null;
}

export const isGiveKind = (value: unknown): value is GiveKind => GIVE_KINDS.includes(value as GiveKind);

/** Why a gift could not be put in the person's name, in words for the admin who gave it. */
function notGiven(reason: SkipReason | undefined): string {
  if (reason === 'not_set') return 'Not given. Set “Gifts and extra” on the Limits page first.';
  if (reason === 'over_budget') return 'Not given. This month’s budget for “Gifts and extra” is used up.';
  return 'Not given. The money couldn’t be added. Nothing changed.';
}

export async function givePersonExtra(input: GiveInput, admin: { id: string }, now: Date = new Date()): Promise<void> {
  const amount = storedAmount(input.what, input.amount);
  if (amount === null) throw new GiveRefused('Type an amount above 0');
  const endsAt = new Date(input.endsAt);
  if (Number.isNaN(endsAt.getTime()) || endsAt <= now || endsAt.getTime() - now.getTime() > MAX_AHEAD) throw new GiveRefused('Pick a day in the future, up to a year from now');
  const person = await prisma.user.findFirst({ where: { id: input.personId, isGuest: false }, select: { id: true } });
  if (!person) throw new GiveRefused('Person not found');
  const key = `${input.personId}:${input.grantKey}`;
  if (EXTRA_KINDS.includes(input.what as ExtraKind)) {
    await giveExtra({ grantKey: key, personId: input.personId, what: input.what as ExtraKind, amount, endsAt, givenById: admin.id }, now);
    return;
  }
  await giveMoney(input, { key, amount, endsAt }, admin, now);
}

/** Computer and Instant Apps: money as a gift in the credit books. It is either in their name when this returns, or it was not given. */
async function giveMoney(input: GiveInput, gift: { key: string; amount: number; endsAt: Date }, admin: { id: string }, now: Date): Promise<void> {
  const scope = input.what === 'computer' ? 'computers' : 'apps';
  const issuer = issuerFor(admin, true);
  // One gift to a person at a time, held until this one is in their name or ended, so two admins never both give the same thing
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`people_gift:${input.personId}`}))`;
      const retry = await tx.grantProgram.findUnique({ where: { requestKey: gift.key }, select: { id: true } });
      if (!retry) {
        const same = await tx.creditLot.findFirst({
          where: { personId: input.personId, source: 'gift', amountMicros: BigInt(gift.amount), expiresAt: gift.endsAt, covers: { has: scope === 'computers' ? 'computers' : 'instant_apps' } },
          select: { id: true },
        });
        if (same) throw new ExtraAlreadyRunning();
      }
      const program = await createGiftFor(
        { what: 'gift', audience: { kind: 'people', userIds: [input.personId] }, scope, amountMicros: gift.amount, shared: false, endsAt: gift.endsAt.toISOString(), settlement: 'gift', note: null, grantKey: gift.key },
        issuer,
        now,
      );
      // The credit is put in their name now, not at their next use: it shows on this page, and work waiting on it can go on
      const { skipped } = await ensureIssued(input.personId);
      const given = async () => !!(await prisma.creditLot.findFirst({ where: { programId: program.programId, personId: input.personId }, select: { id: true } }));
      if (await given()) return;
      // Not in their name, so it is not left waiting to arrive later: the gift is ended. Looked at once more, since issuing elsewhere
      // may have got there first and what was given stays given
      await endGift(program.programId, issuer, now);
      if (await given()) return;
      throw new GiveRefused(notGiven(skipped.find((skip) => skip.programId === program.programId)?.reason));
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
  await answerRequests(input.personId, gift.key, new Date(), now, input.what === 'computer' ? 'computer' : 'apps');
}
