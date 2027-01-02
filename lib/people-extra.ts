import type { Prisma } from '@prisma/client';
import { tellPerson } from '@/lib/brick-tell';
import { prisma } from '@/lib/db';
import { createGiftFor, endGift, issuerFor } from '@/lib/grants-admin';
import { ensureIssued, type SkipReason } from '@/lib/credit-issue';
import { endLotIn } from '@/lib/credit-spend';
import { lockOfPerson } from '@/lib/credit-store';
import { EXTRA_KINDS, ExtraAlreadyRunning, endExtra, giveExtra, type ExtraKind } from '@/lib/limit-extras';
import { LIMIT_RANGES } from '@/lib/bot-limit-values';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { replyRoomNow } from '@/lib/reply-limits';
import { METER_RANGES } from '@/lib/meter-values';
import { answerRequests, closeAnsweredAskNotes } from '@/lib/meter-requests';
import { microsOfDollars } from '@/lib/grants-view';
import { GIVE_KINDS, LOT_KEY, type GiveKind } from '@/lib/people-overview-view';

/**
 * "Give extra" on the People page. A limit that is counted (replies, App uses, voice) takes an extra on top of the person's usual
 * until the day; computer time and Instant Apps take money, as a gift in the credit books. Either way it ends by itself, costs the
 * person nothing, and answers what they asked for.
 */

/**
 * Money given here is put in their name at once or not at all. Should Orbit stop between saving the gift and doing that (or while ending
 * it), the saved gift may only be put in a name this long, so it never turns up later as something nobody was told was given.
 */
const ARRIVES_WITHIN = 5 * 60 * 1000;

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
  /** The admin was told they already have this and means a second one. */
  again?: boolean;
}

const whole = (text: string) => (/^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : null);

/**
 * A gift made from this person's page that reaches them alone, in every version of it. A matching key alone does not say so: the gifts
 * call takes any key and several people.
 */
export const aloneFor = (personId: string) => ({
  kind: 'gift' as const,
  requestKey: { startsWith: `${personId}:` },
  rules: { every: { recipientType: 'people', recipients: { every: { userId: personId } } } },
});

/** Validate each extra in the same unit and range as the existing per-person setting. */
export function storedAmount(what: GiveKind, text: string): number | null {
  if (what === 'computer' || what === 'instant') return microsOfDollars(text);
  if (what === 'apps') {
    const micros = microsOfDollars(text);
    return micros !== null && micros <= METER_RANGES.appUseMemberCeilingMicros.max ? micros : null;
  }
  const count = whole(text);
  if (count === null) return null;
  const amount = what === 'voice' ? count * 60 : count;
  const max = what === 'voice' ? METER_RANGES.speechMemberCeilingSeconds.max : LIMIT_RANGES.fairUsage.signedIn.max;
  return amount > 0 && amount <= max ? amount : null;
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
    // Read before the save, which holds a database connection while it runs
    const limits = input.what === 'replies' ? await getUniverseAiReplyLimits() : null;
    await giveExtra({ grantKey: key, personId: input.personId, what: input.what as ExtraKind, amount, endsAt, givenById: admin.id }, now, { again: input.again, ...(limits && { canReply: (tx) => replyRoomNow(tx, input.personId, limits, now) }) });
    return;
  }
  await giveMoney(input, { key, amount, endsAt }, admin, now);
}

/**
 * Computer and Instant Apps: money as a gift in the credit books. It is either in their name when this returns, or it was not given.
 * No step holds a database connection while it asks for another, so any number of these can run at once.
 */
async function giveMoney(input: GiveInput, gift: { key: string; amount: number; endsAt: Date }, admin: { id: string }, now: Date): Promise<void> {
  const scope = input.what === 'computer' ? 'computers' : 'apps';
  const covers = scope === 'computers' ? 'computers' : 'instant_apps';
  const issuer = issuerFor(admin, true);
  // From the real time too: the credit is put in their name by the real clock
  const arrivesBy = new Date(Math.min(Math.max(now.getTime(), Date.now()) + ARRIVES_WITHIN, gift.endsAt.getTime()));
  const program = await createGiftFor(
    { what: 'gift', audience: { kind: 'people', userIds: [input.personId] }, scope, amountMicros: gift.amount, shared: false, endsAt: gift.endsAt.toISOString(), settlement: 'gift', note: null, grantKey: gift.key },
    issuer,
    now,
    // In the save itself, which takes gifts of one kind one at a time: two admins never both give the same thing. The same form sent
    // again finds its own gift by its key and does not come here
    input.again
      ? undefined
      : async (tx) => {
          // Given from here and in their name already, or saved by someone a moment ago and on its way there
          const given = await tx.creditLot.findFirst({ where: { personId: input.personId, source: 'gift', amountMicros: BigInt(gift.amount), expiresAt: gift.endsAt, covers: { has: covers } }, select: { id: true } });
          const saved = await tx.grantProgram.findFirst({
            where: { kind: 'gift', status: 'active', requestKey: { startsWith: `${input.personId}:`, not: gift.key }, rules: { some: { state: 'current', amount: BigInt(gift.amount), lotExpiresAt: gift.endsAt, covers: { has: covers }, claimEndsAt: { gt: new Date() } } } },
            select: { id: true },
          });
          if (given || saved) throw new ExtraAlreadyRunning();
        },
    { claimEndsAt: arrivesBy, answerLater: true },
  );
  // The same key sent with another day is not the same gift: the first one stands, and the admin is told
  if (program.lotExpiresAt?.getTime() !== gift.endsAt.getTime()) throw new GiveRefused('That was already given with a different day. Nothing changed.');
  const inTheirName = async () => !!(await prisma.creditLot.findFirst({ where: { programId: program.programId, personId: input.personId }, select: { id: true } }));
  let reason: SkipReason | undefined;
  try {
    // The credit is put in their name now, not at their next use: it shows on this page, and work waiting on it can go on
    reason = (await ensureIssued(input.personId)).skipped.find((skip) => skip.programId === program.programId)?.reason;
  } catch (error) {
    console.error('[People] Could not issue a gift:', error instanceof Error ? error.message : 'unknown');
  }
  if (!(await inTheirName())) {
    // Not in their name, so it is not left waiting to arrive later: the gift is ended. Looked at once more, since issuing elsewhere
    // may have got there first and what was given stays given
    await endGift(program.programId, issuer, now);
    if (!(await inTheirName())) throw new GiveRefused(notGiven(reason));
  }
  // What was asked before the gift was made is answered. The same form sent again answers no more than the first did: nothing new is given
  const made = await prisma.grantProgram.findUnique({ where: { id: program.programId }, select: { createdAt: true } });
  // Said under the gift's own name for Instant Apps, so ending a gift that paid them nothing asks again
  const lots = await prisma.creditLot.findMany({ where: { programId: program.programId, personId: input.personId }, select: { id: true } });
  await prisma.$transaction(async (tx) => {
    await answerRequests(input.personId, input.what === 'computer' ? gift.key : `gift:${gift.key}`, new Date(), made?.createdAt ?? now, input.what === 'computer' ? 'computer' : 'apps', tx);
    // An ask for Instant Apps is answered as the credit arrives, under the credit's own name: what was written back on it is answered with it
    await closeAnsweredAskNotes([input.personId], { grantKeys: lots.map((lot) => `lot:${lot.id}`) }, tx);
  });
}

/**
 * Their Brick says an extra ended early, once, saved with the ending itself. "Ask for more" is offered where there is something to
 * ask for: AI replies, computer time and Instant Apps ("apps", as an ask names them).
 */
async function tellEnded(personId: string, key: string, ask: 'replies' | 'computer' | 'apps' | null, tx: Prisma.TransactionClient): Promise<void> {
  await tellPerson(
    {
      userId: personId,
      key: `extra-ended:${key}`,
      text: 'Your extra usage ended early. You don’t owe anything for what you used.',
      card: { buttons: [{ label: 'See usage', href: '#usage' }, ...(ask ? [{ label: 'Ask for more', href: `#ask-more=${ask}` }] : [])] },
    },
    tx,
  );
}

/**
 * "End it now" on the People page. A counted extra stops counting; money given here is taken back as far as it is unused. Either way
 * what was used stays used and work already running finishes, and their Brick tells them. Answers false when there is nothing
 * running under that key.
 */
export async function endPersonExtra(personId: string, key: string, admin: { id: string }, now: Date = new Date()): Promise<boolean> {
  if (!key.startsWith(LOT_KEY)) return endExtra(personId, key, admin.id, now, (tx, what) => tellEnded(personId, key, what === 'replies' ? 'replies' : null, tx));
  const lot = await prisma.creditLot.findFirst({ where: { id: key.slice(LOT_KEY.length), personId, source: 'gift' }, select: { id: true, programId: true, covers: true } });
  if (!lot?.programId) return false;
  // Only a gift that is theirs alone: a gift to several people is ended where it was made
  const program = await prisma.grantProgram.findFirst({ where: { id: lot.programId, ...aloneFor(personId) }, select: { id: true } });
  if (!program) return false;
  // The gift and what is left of it end in one commit, with their Brick's word about it: it is never shown as ended while it can still be spent
  let ended = false;
  await endGift(program.id, issuerFor(admin, true), now, {
    locks: [lockOfPerson(personId)],
    run: async (tx) => {
      ended = await endLotIn(tx, { lotId: lot.id, personId, note: `Ended from the People page by ${admin.id}` }, now);
      if (ended) await tellEnded(personId, key, lot.covers.includes('computers') ? 'computer' : 'apps', tx);
    },
  });
  return ended;
}
