import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { appState, lockAppLimits } from './app-limits';
import { getServerLimitsOrThrow } from './bot-limits';
import { createGiftIn } from './credit-rules';
import { currentRules, lockAll, lockName, type Tx } from './credit-store';
import { monthEnd, planLot, subjectKeyFor } from './credit-values';
import { extraLotPrefix } from './extra-room';
import { getMeterSettings, getMeterSettingsStrict } from './meter';
import { NOT_SYSTEM_USER_SQL } from './system-user';
import { endUsageWait } from './usage-waits';
import { appRoomForMany, sharedAppLimitUsedUp, sharedAppLimitUsedUpFor } from './app-use-cap';

export type ExtraProduct = 'apps' | 'instant' | 'goals';
export class ExtraGiftError extends Error {}

// "apps" is the original Instant Apps request key. A person who already
// asked from Usage should see that same open request from their Brick.
const requestKind = { apps: 'quick', instant: 'apps', goals: 'goals' } as const;
const productFor = (what: string) => (Object.keys(requestKind) as ExtraProduct[]).find(k => requestKind[k] === what);

export async function requestExtra(input: { personId: string; botId?: string | null; product: ExtraProduct }) {
  const { personId, product, botId = null } = input;
  return prisma.$transaction(async tx => {
    const what = requestKind[product];
    await lockAll(tx, ['meter_request:' + personId + ':' + what], ['extra:decisions']);
    const person = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT u.id FROM users u
      ${botId === null ? Prisma.empty : Prisma.sql`JOIN bots b ON b.owner_id = u.id AND b.id = ${botId}
        AND b.room_id IS NULL AND b.enabled AND b.deleted_at IS NULL`}
      WHERE u.id = ${personId} AND NOT u.is_guest AND ${NOT_SYSTEM_USER_SQL}
      FOR SHARE`);
    if (!person.length) throw new ExtraGiftError('Only the owner can ask for more.');
    const open = await tx.meterRequest.findFirst({ where: { personId, what, answeredAt: null }, select: { id: true } });
    if (open) return { id: open.id, created: false };
    const at = new Date();
    const request = await tx.meterRequest.create({ data: { personId, what, askedByBrickId: botId, createdAt: at } });
    await endUsageWait(tx, personId, product, 'asked', at);
    return { id: request.id, created: true };
  });
}

/**
 * The people whose open wait is for the shared limit and whose own share has room for the step: raising it is all they need. Not
 * after the limit was lowered below the one that refused them: a raise back up to that is no raise for {@link answerRaisedShared}.
 */
async function toldOnRaise(personIds: string[], now: Date): Promise<Set<string>> {
  if (personIds.length === 0) return new Set();
  const ceiling = (await getMeterSettings()).appUseCeilingMicros;
  if (ceiling === null) return new Set();
  const waits = await prisma.$queryRaw<{ person_id: string; need: bigint | null }[]>`
    SELECT person_id, need_micros AS need FROM usage_waits
    WHERE person_id = ANY(${personIds}::text[]) AND product = 'apps' AND shared AND ended_at IS NULL AND resumes_at > ${now}
      AND limit_micros <= ${ceiling}::bigint`;
  const room = await appRoomForMany(waits.map(wait => wait.person_id), now);
  const told = new Set<string>();
  for (const wait of waits) if (await room.ownShareFits(wait.person_id, Number(wait.need ?? 0) || 1)) told.add(wait.person_id);
  return told;
}

export async function pendingExtraRequests() {
  const requests = await prisma.meterRequest.findMany({
    where: { answeredAt: null, what: { in: Object.values(requestKind) } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  // For each person asking: whether the step that was refused still has no room under the limit everyone shares
  const apps = requests.filter(row => productFor(row.what) === 'apps');
  const usedUpFor = await sharedAppLimitUsedUpFor(apps.map(row => row.personId), new Date());
  const shared = new Set(apps.filter(row => usedUpFor.has(row.personId)).map(row => row.id));
  // Of those, who raising it would tell by itself: stopped by the shared limit, with room left in their own share
  const told = await toldOnRaise(requests.filter(row => shared.has(row.id)).map(row => row.personId), new Date());
  return requests.map(row => ({
    id: row.id, personId: row.personId, botId: row.askedByBrickId, product: productFor(row.what)!, requestedAt: row.createdAt.toISOString(),
    ...(shared.has(row.id) ? { shared: true as const, ...(told.has(row.personId) ? { told: true as const } : {}) } : {}),
  }));
}

/**
 * Someone asked for more because the limit everyone shares had run out, and it has been raised since: a gift would add nothing to
 * what they have, so their request is answered and they are told, with no gift. Only a raise does this (room that merely frees up
 * is not "more"), and only once their own share has room too; otherwise the request stays for the admin to answer.
 */
export async function answerRaisedShared(now = new Date()): Promise<void> {
  const ceiling = (await getMeterSettings()).appUseCeilingMicros;
  if (ceiling === null) return;
  const asked = await prisma.$queryRaw<{ id: string; person_id: string; bot_id: string | null; need: bigint | null }[]>`
    SELECT r.id, r.person_id, r.asked_by_brick_id AS bot_id, w.need_micros AS need
    FROM meter_requests r
    JOIN usage_waits w ON w.person_id = r.person_id AND w.product = 'apps' AND w.shared AND w.ended_at IS NULL
    WHERE r.what = ${requestKind.apps} AND r.answered_at IS NULL AND w.resumes_at > ${now} AND w.limit_micros < ${ceiling}::bigint`;
  if (asked.length === 0) return;
  // Answering writes no App use, so one read of the month serves everyone asked about here
  const room = await appRoomForMany(asked.map(ask => ask.person_id), now);
  for (const ask of asked) {
    try {
      if (!await room.fits(ask.person_id, Number(ask.need ?? 0) || 1)) continue;
      await prisma.$transaction(async tx => {
        // In turn with an admin answering the same request
        await lockName(tx, 'extra:decisions');
        const { count } = await tx.meterRequest.updateMany({ where: { id: ask.id, answeredAt: null }, data: { answeredAt: now } });
        if (!count) return;
        const note = { id: randomUUID(), personId: ask.person_id, product: 'apps' as const, botId: ask.bot_id, at: now.toISOString() };
        await tx.appSetting.create({ data: { key: 'extra.alert.' + note.id, value: { ...note, expiresAt: monthEnd(now).toISOString() } } });
        await endUsageWait(tx, ask.person_id, 'apps', 'gift', now);
      });
    } catch (error) {
      // One request that cannot be answered now is tried again next time, and never holds up the others
      console.error('[Apps] Could not answer a request after the shared limit was raised:', error instanceof Error ? error.message : 'unknown');
    }
  }
}

type Decision = {
  actorId: string;
  action: 'give' | 'everyone' | 'later';
  product: ExtraProduct;
  requestId?: string;
  personId?: string;
  commandId: string;
};

type GiftAlert = { id: string; personId: string; product: ExtraProduct; botId: string | null; at: string };

function starting(value: number | null): number {
  if (value === null || value <= 0 || !Number.isSafeInteger(value)) throw new ExtraGiftError('Set a starting allowance first.');
  return value;
}

// Both the base and every earlier gift keep their slots. Save this new
// program only for the fixed audience and issue it in this same transaction.
// Nothing is left to a later sign-in or sent before the lot exists.
async function giveInstant(tx: Tx, actorId: string, gifts: GiftAlert[], now: Date, end: Date) {
  const { version, plan } = await appState(tx, now);
  const amount = starting(version.active.instantMonthlyMicros);
  const needed = plan.budget + amount * gifts.length;
  if (!Number.isSafeInteger(needed) || (version.active.rolloutBudgetMicros ?? 0) < needed) {
    throw new ExtraGiftError('The issuing budget needs room for these gifts and all credit still due.');
  }
  const gift = await createGiftIn(tx, {
    categoryId: 'instant_apps', amount, schedule: 'once',
    recipients: { kind: 'people', userIds: gifts.map(row => row.personId) },
    claimEndsAt: end, lotExpiresAt: end,
  }, { userId: actorId, superAdmin: true }, now);
  const [rule] = await currentRules(tx, { programId: gift.programId, now });
  const lot = rule && planLot(rule, now);
  if (!lot || lot.source !== 'gift' || rule.share !== 'each') throw new ExtraGiftError('Could not confirm the gift.');
  await tx.creditLot.createMany({ data: gifts.map(({ personId, id }) => ({
    ...lot, id, subjectKey: subjectKeyFor(rule, personId), programId: rule.programId, ruleId: rule.id,
    ruleVersion: rule.version, fundingAccountId: rule.fundingAccountId, personId,
    amountMicros: BigInt(lot.amountMicros), covers: [...rule.covers], issuedAt: now, settlement: rule.settlement,
  })) });
  return amount;
}

async function giveAllowance(tx: Tx, product: 'apps' | 'goals', actorId: string, gifts: GiftAlert[], now: Date, end: Date) {
  // Goals renew by window. Snapshot one ordinary share in every window,
  // without giving extra voice, chat or computer time via a multiplier.
  let amount: number;
  if (product === 'apps') {
    amount = starting((await getMeterSettingsStrict(tx)).appUseMemberCeilingMicros);
  } else {
    const { bricks, fairUsage } = await getServerLimitsOrThrow(tx);
    amount = Math.max(1, Math.floor(starting(fairUsage.signedIn) * starting(bricks.goalsShare) / 100));
  }
  await tx.appSetting.createMany({ data: gifts.map(row => ({
    key: extraLotPrefix(row.personId, product, now) + row.id, updatedById: actorId,
    value: { ...row, amount, expiresAt: end.toISOString() },
  })) });
  return amount;
}

// The endpoint verifies the super admin. Serialize decisions, including an
// answer racing a "give everyone" and a retry after the first reply was lost.
export async function decideExtra(input: Decision) {
  const { actorId, action, product, requestId, personId, commandId } = input;
  const validTarget = requestId ? personId === undefined
    : action === 'give' ? Boolean(personId) : action === 'everyone' && personId === undefined;
  if (!commandId || !validTarget) {
    throw new ExtraGiftError('Choose a person or a pending request.');
  }
  const key = 'extra.command.' + createHash('sha256').update(commandId).digest('hex');
  const signature = JSON.stringify([actorId, action, product, requestId ?? null, personId ?? null]);
  return prisma.$transaction(async tx => {
    await lockName(tx, 'extra:decisions');
    const previous = await tx.appSetting.findUnique({ where: { key } });
    if (previous) {
      const saved = previous.value as { signature: string; expiresAt: string | null };
      if (saved.signature !== signature) throw new ExtraGiftError('That action was already used for another choice.');
      return { given: 0, duplicate: true, expiresAt: saved.expiresAt };
    }
    if (action !== 'later' && product === 'instant') await lockAppLimits(tx);
    const what = requestKind[product];
    const request = requestId ? await tx.meterRequest.findUnique({ where: { id: requestId } }) : null;
    if (requestId && (!request || request.what !== what)) throw new ExtraGiftError('That request does not match.');
    if (request?.answeredAt) return { given: 0, duplicate: true, expiresAt: null };

    const target = request?.personId ?? personId;
    const people = action === 'later' ? [] : await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT u.id FROM users u WHERE NOT u.is_guest AND ${NOT_SYSTEM_USER_SQL}
      ${action === 'everyone' ? Prisma.empty : Prisma.sql`AND u.id = ${target}`}
      ORDER BY u.id FOR SHARE`);
    if (action !== 'later' && (!people.length || (target && !people.some(row => row.id === target)))) {
      throw new ExtraGiftError('Choose a signed-in person.');
    }
    // A gift only extends a person's own share: with the shared limit used up it would change nothing, and the person would be told it had
    if (action !== 'later' && product === 'apps' && await sharedAppLimitUsedUp(tx, new Date(), people.map(row => row.id))) {
      throw new ExtraGiftError('The limit everyone shares for Apps is used up, so giving more would change nothing. Raise it under Limits first.');
    }
    const now = new Date();
    const end = monthEnd(now);
    const expiresAt = action === 'later' ? null : end.toISOString();
    const pending = await tx.meterRequest.findMany({
      where: { answeredAt: null, what, ...(action === 'everyone' ? {} : { personId: target }) },
    });
    const asking = new Map(pending.map(row => [row.personId, row]));
    if (request && asking.get(request.personId)?.id !== request.id) throw new ExtraGiftError('That request has already been answered.');
    const gifts = people.map(({ id: personId }) => ({
      id: randomUUID(), personId, product, botId: asking.get(personId)?.askedByBrickId ?? null, at: now.toISOString(),
    }));
    const amount = action === 'later' ? null : product === 'instant'
      ? await giveInstant(tx, actorId, gifts, now, end)
      : await giveAllowance(tx, product, actorId, gifts, now, end);
    // Close only the observed open asks that this decision actually answered.
    // A concurrent renewal or other grant answering first rolls everything back.
    const answered = action === 'later' ? [request!.id] : gifts.flatMap(row => asking.get(row.personId)?.id ?? []);
    if (answered.length) {
      const { count } = await tx.meterRequest.updateMany({
        where: { id: { in: answered }, answeredAt: null }, data: { answeredAt: now, grantKey: key },
      });
      if (count !== answered.length) throw new ExtraGiftError('The requests changed. Please check again.');
    }
    if (gifts.length) {
      await tx.appSetting.createMany({ data: gifts.map(row => ({
        key: 'extra.alert.' + row.id, value: { ...row, expiresAt }, updatedById: actorId,
      })) });
      await endUsageWait(tx, gifts.map(row => row.personId), product, 'gift', now);
    }
    await tx.appSetting.create({ data: { key, updatedById: actorId, value: {
      signature, product, action, at: now.toISOString(), expiresAt, amount, given: gifts.length,
    } } });
    return { given: gifts.length, duplicate: false, expiresAt };
  }, { timeout: 30000 });
}

// Undeliverable alerts cannot fill the head of the queue. An acknowledgement
// consumes only the delivery record. The gift and the decision stay dated.
export async function pendingGiftAlerts(limit: number, retryBefore?: Date): Promise<GiftAlert[]> {
  const rows = await prisma.$queryRaw<{ value: GiftAlert }[]>`
    SELECT a.value FROM app_settings a
    WHERE starts_with(a.key, 'extra.alert.') AND a.value->>'expiresAt' > ${new Date().toISOString()}
      AND EXISTS (SELECT 1 FROM bots b WHERE b.owner_id = a.value->>'personId'
        AND b.room_id IS NULL AND b.enabled AND b.deleted_at IS NULL)
      ${retryBefore ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM usage_gift_delivery d
        WHERE d.gift_id = a.value->>'id' AND d.offered_at > ${retryBefore})` : Prisma.empty}
    ORDER BY a.updated_at, a.key LIMIT ${limit}`;
  return rows.map(({ value: { id, personId, product, botId, at } }) => ({ id, personId, product, botId, at }));
}

export async function markGiftTold(id: string): Promise<void> {
  await prisma.appSetting.deleteMany({ where: { key: 'extra.alert.' + id } });
}
