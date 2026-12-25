import { prisma } from '@/lib/db';
import { createGiftFor, issuerFor } from '@/lib/grants-admin';
import { ensureIssued } from '@/lib/credit-issue';
import { EXTRA_KINDS, MOST, giveExtra, type ExtraKind } from '@/lib/limit-extras';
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

/** `held` is true when the gift is saved but this month's budget has no room to put it in their name yet. */
export async function givePersonExtra(input: GiveInput, admin: { id: string }, now: Date = new Date()): Promise<{ held: boolean }> {
  const amount = storedAmount(input.what, input.amount);
  if (amount === null) throw new GiveRefused('Type an amount above 0');
  const endsAt = new Date(input.endsAt);
  if (Number.isNaN(endsAt.getTime()) || endsAt <= now || endsAt.getTime() - now.getTime() > MAX_AHEAD) throw new GiveRefused('Pick a day in the future, up to a year from now');
  const person = await prisma.user.findFirst({ where: { id: input.personId, isGuest: false }, select: { id: true } });
  if (!person) throw new GiveRefused('Person not found');
  const key = `${input.personId}:${input.grantKey}`;
  if (EXTRA_KINDS.includes(input.what as ExtraKind)) {
    await giveExtra({ grantKey: key, personId: input.personId, what: input.what as ExtraKind, amount, endsAt, givenById: admin.id }, now);
    return { held: false };
  }
  const scope = input.what === 'computer' ? 'computers' : 'apps';
  const program = await createGiftFor(
    { what: 'gift', audience: { kind: 'people', userIds: [input.personId] }, scope, amountMicros: amount, shared: false, endsAt: endsAt.toISOString(), settlement: 'gift', note: null, grantKey: key },
    issuerFor(admin, true),
    now,
  );
  // The credit is put in their name now, not at their next use: it shows on this page, and work waiting on it can go on
  const { skipped } = await ensureIssued(input.personId);
  await answerRequests(input.personId, key, new Date(), now, input.what === 'computer' ? 'computer' : 'apps');
  return { held: skipped.some((skip) => skip.programId === program.programId && skip.reason === 'over_budget') };
}
