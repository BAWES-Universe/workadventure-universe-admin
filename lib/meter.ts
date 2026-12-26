import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { readMeterSettings, MEMBER_ALLOWANCE_LATER_KEY, basisOfCall, personKeyOf, type MeterEventInput, type MeterSettings } from '@/lib/meter-values';

/**
 * The meter's books (game #1998, Brick 7), written. Every writer goes through `recordMeterEvent`: the one write path, once
 * under an event id. It runs in shadow: it records, nothing waits for it and nothing new is stopped by it.
 */

type Db = Pick<typeof prisma, 'meterEvent'>;

const SETTING_KEY = 'meter';

/** The meter's settings as a super admin saved them: empty where nothing was set. A read that fails is logged and reads as empty, so a reply never fails over the books. */
export async function getMeterSettings(db: Pick<typeof prisma, 'appSetting'> = prisma): Promise<MeterSettings> {
  try {
    const row = await db.appSetting.findUnique({ where: { key: SETTING_KEY } });
    return readMeterSettings(row?.value);
  } catch (error) {
    console.error('[Meter] Could not read the settings:', error instanceof Error ? error.message : 'unknown');
    return readMeterSettings(null);
  }
}

/**
 * The settings, or a thrown error when they cannot be read. For a report that says money: the empty settings `getMeterSettings` falls
 * back to would show "$0 above the usual" for a grant that has spending.
 */
export async function getMeterSettingsStrict(db: Pick<typeof prisma, 'appSetting'> = prisma): Promise<MeterSettings> {
  const row = await db.appSetting.findUnique({ where: { key: SETTING_KEY } });
  return readMeterSettings(row?.value);
}

/** Saves a super admin's change on top of what is saved (only the names it carries change) and returns all of them. */
export async function saveMeterSettings(change: Partial<MeterSettings>, userId: string, within?: Prisma.TransactionClient): Promise<MeterSettings> {
  // With `within`, the save joins the caller's transaction and commits (or fails) with it
  const run = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => (within ? work(within) : prisma.$transaction(work));
  return run(async (tx) => {
    // One super admin's save at a time, so two saves of different values never undo each other
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('meter:settings'))`;
    const row = await tx.appSetting.findUnique({ where: { key: SETTING_KEY } });
    const saved = row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? (row.value as Record<string, unknown>) : {};
    const next: Record<string, unknown> = { ...saved };
    for (const [key, value] of Object.entries(change)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    // An allowance saved now replaces one that was waiting for a later day
    if (Object.prototype.hasOwnProperty.call(change, 'memberAllowanceMicros')) {
      delete next[MEMBER_ALLOWANCE_LATER_KEY];
      const at = new Date();
      // The month's books keep the allowance that applied, so a later change never rewrites what an earlier month was worked out with
      await tx.meterAllowanceChange.deleteMany({ where: { effectiveFrom: { gt: at } } });
      await tx.meterAllowanceChange.create({ data: { effectiveFrom: at, allowanceMicros: change.memberAllowanceMicros === null || change.memberAllowanceMicros === undefined ? null : BigInt(change.memberAllowanceMicros), createdById: userId } });
    }
    const value = next as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: SETTING_KEY }, create: { key: SETTING_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
    return readMeterSettings(next);
  });
}

/** Saves a monthly computer allowance that takes the place of the current one from a later day (the 1st), and changes nothing before it. */
export async function scheduleMemberAllowance(micros: number, from: Date, userId: string, asked?: Date, within?: Prisma.TransactionClient): Promise<void> {
  const run = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => (within ? work(within) : prisma.$transaction(work));
  await run(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('meter:settings'))`;
    // The time is read once the lock is held (a save that waited for it works from the time it got it), unless the caller fixed it
    const now = asked ?? new Date();
    const row = await tx.appSetting.findUnique({ where: { key: SETTING_KEY } });
    const saved = row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? (row.value as Record<string, unknown>) : {};
    const next: Record<string, unknown> = { ...saved };
    // An allowance that was waiting for a day that has come is the allowance in force now (the reader says so): it becomes the saved
    // one before it is replaced, or scheduling the next change would quietly put the older figure back until that day
    const waiting = saved[MEMBER_ALLOWANCE_LATER_KEY] as { micros?: unknown; from?: unknown } | undefined;
    if (waiting && typeof waiting.micros === 'number' && typeof waiting.from === 'string' && new Date(waiting.from).getTime() <= now.getTime()) next.memberAllowanceMicros = waiting.micros;
    next[MEMBER_ALLOWANCE_LATER_KEY] = { micros, from: from.toISOString() };
    // Begins on that day in the month's books; one that was waiting for another day is replaced
    await tx.meterAllowanceChange.deleteMany({ where: { effectiveFrom: { gt: now } } });
    await tx.meterAllowanceChange.create({ data: { effectiveFrom: from, allowanceMicros: BigInt(micros), createdById: userId } });
    const value = next as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: SETTING_KEY }, create: { key: SETTING_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
  });
}

export interface RecordedEvent {
  /** False when this event id was written before: nothing was added. */
  recorded: boolean;
  /** True when the id was written before with different figures. The first write stands, and the writer has a bug to find. */
  conflict: boolean;
}

/**
 * Writes one event once. The same event id again (a retry, a reconnect, a second server) adds nothing and says so; the same id
 * with other figures adds nothing either, and says that too, so a writer that reuses an id shows up instead of hiding.
 */
export async function recordMeterEvent(input: MeterEventInput, db: Db = prisma): Promise<RecordedEvent> {
  const { count } = await db.meterEvent.createMany({
    data: [
      {
        eventId: input.eventId,
        kind: input.kind,
        pool: input.pool,
        occurredAt: input.occurredAt,
        personKey: input.personKey,
        personId: input.personId,
        botId: input.botId,
        brick: input.brick,
        payerKind: input.payerKind,
        payerPersonId: input.payerPersonId,
        route: input.route,
        jobId: input.jobId,
        quantity: BigInt(input.quantity),
        unit: input.unit,
        costMicros: input.costMicros === null ? null : BigInt(input.costMicros),
        basis: input.basis,
        sourceRef: input.sourceRef,
        detail: (input.detail ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    ],
    skipDuplicates: true,
  });
  if (count > 0) return { recorded: true, conflict: false };
  const first = await db.meterEvent.findUnique({ where: { eventId: input.eventId } });
  const same =
    !!first &&
    first.kind === input.kind &&
    first.pool === input.pool &&
    first.payerKind === input.payerKind &&
    (first.payerPersonId ?? null) === (input.payerPersonId ?? null) &&
    first.personKey === input.personKey &&
    first.botId === input.botId &&
    first.unit === input.unit &&
    Number(first.quantity) === input.quantity &&
    (first.costMicros === null ? null : Number(first.costMicros)) === input.costMicros &&
    first.jobId === input.jobId;
  return { recorded: false, conflict: !same };
}

/** What the books say about a bot: whether it is a Brick (it has no room) and whose. Null when it is not found. */
export async function describeBot(botId: string, db: Pick<typeof prisma, 'bot'> = prisma): Promise<{ brick: boolean; ownerId: string | null } | null> {
  const bot = await db.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true } });
  return bot ? { brick: bot.roomId === null, ownerId: bot.ownerId } : null;
}

/** The usage row and its request, as the ai-usage route has them after saving. */
export interface ModelCallFacts {
  usageRowId: number | string;
  botId: string;
  /** The bot server's own id for this call, when it sends one, so a retried report is one event. */
  clientEventId?: string | null;
  providerId: string;
  /** What the bot asked to run on: Universe AI, a provider of ours or a key someone lent or owns. */
  sentProviderId?: string | null;
  keyOwnerId: string | null;
  talkedUserId: string | null;
  talkedPersonId: string | null;
  talkedGuest: boolean | null;
  channel: string | null;
  tokensUsed: number;
  apiCalls: number;
  error: boolean;
  greeting: boolean;
  /** A look Universe AI's vision took at an image: the person's use and Universe's cost, never a reply. Missing means no. */
  imageRead?: boolean;
  costBasis: string | null;
  costMicros: number | null;
  tokens?: { input?: number | null; cached?: number | null; cacheWrite?: number | null; output?: number | null; reasoning?: number | null };
  occurredAt: Date;
  /** The run the bot server named for the call, as it sent it: the event's id is made from it, so a retried report has the same id whatever a lookup said. */
  runKey?: string | null;
  /** That run, once checked to be this Brick's own: only this goes in the event's detail. Empty when it was not checked or could not be (a lookup that failed once). */
  runId?: string | null;
}

/**
 * The event id of a call a run made: the Brick, the run as the bot server sent it (with its length) and the call's own id, so two Bricks can never share one
 * even when they send the same run and call ids. One that would not fit is made from a hash of all three, never cut short (a cut could join two).
 */
export function runCallEventId(botId: string, runKey: string, callId: string): string {
  // The run key's length goes in front of it, so what comes after it can never be read as part of it (and two different pairs never make one id)
  const whole = `run:${botId}:${runKey.length}:${runKey}:model:${callId}`;
  return whole.length <= 255 ? whole : `run:${createHash('sha256').update(whole).digest('hex')}`;
}

/** The id a model call is written under: a run's call by its own run key, so a retried report is still one event. */
function eventIdOf(facts: ModelCallFacts): string {
  return facts.runKey
    ? runCallEventId(facts.botId, facts.runKey, facts.clientEventId ?? `row-${facts.usageRowId}`)
    : facts.clientEventId
      ? `model:${facts.botId}:${facts.clientEventId}`.slice(0, 255)
      : `ai-usage:${facts.usageRowId}`;
}

/** Adds the run to a stored event that has none (and only then): nothing else about the event changes. */
async function addRunTo(eventId: string, runId: string, db: Pick<typeof prisma, 'meterEvent'>): Promise<void> {
  const first = await db.meterEvent.findUnique({ where: { eventId }, select: { detail: true } });
  const detail = first?.detail;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || (detail as Record<string, unknown>).runId) return;
  await db.meterEvent.updateMany({ where: { eventId }, data: { detail: { ...(detail as Record<string, Prisma.InputJsonValue>), runId } } });
}

/** Puts a call's figures where only the note of its start is booked. An event that already says what came of it is left alone. */
async function replaceNote(event: MeterEventInput, db: Pick<typeof prisma, 'meterEvent'>): Promise<void> {
  const first = await db.meterEvent.findUnique({ where: { eventId: event.eventId }, select: { detail: true } });
  const detail = first?.detail as Record<string, unknown> | null | undefined;
  if (detail?.error !== true || detail.tokensUsed !== 0) return;
  await db.meterEvent.updateMany({
    where: { eventId: event.eventId },
    data: {
      personKey: event.personKey,
      personId: event.personId,
      payerKind: event.payerKind,
      payerPersonId: event.payerPersonId,
      // The usage row takes the outcome's time too, so both stand in the same day
      occurredAt: event.occurredAt,
      route: event.route,
      quantity: BigInt(event.quantity),
      costMicros: event.costMicros === null ? null : BigInt(event.costMicros),
      basis: event.basis,
      detail: event.detail as Prisma.InputJsonValue,
    },
  });
}

/**
 * Writes a model call from the place it is already counted (the usage row of POST /api/bots/ai-usage). The person is who talked
 * (a Brick's own person when nobody did), the payer is whoever's key ran it or us, and the figure says how sure its cost is.
 * Never throws: the books are never a reason a reply or its usage report fails.
 */
export async function recordModelCall(facts: ModelCallFacts, db: Db & Pick<typeof prisma, 'bot'> = prisma): Promise<RecordedEvent | null> {
  try {
    const bot = await describeBot(facts.botId, db);
    // Who asked: the person who talked; for a Brick nobody talked to (a job it ran on its own), its owner
    const personId = facts.talkedPersonId ?? (!facts.talkedUserId && bot?.brick ? bot.ownerId : null);
    const guestId = !personId && facts.talkedGuest !== false ? facts.talkedUserId : null;
    const paidByOther = facts.keyOwnerId !== null;
    const route = facts.sentProviderId === UNIVERSE_AI_REF ? 'universe-ai' : paidByOther ? 'own-key' : 'provider';
    const event: MeterEventInput = {
      // A call a run made is under the run's own id as the bot server sent it (never as a lookup answered it), so a retried report is still one event
      eventId: eventIdOf(facts),
      kind: 'model_call',
      pool: 'chat',
      occurredAt: facts.occurredAt,
      personKey: personKeyOf({ personId, guestId }),
      personId,
      botId: facts.botId,
      brick: bot ? bot.brick : null,
      payerKind: paidByOther ? 'person' : 'universe',
      payerPersonId: facts.keyOwnerId,
      route,
      jobId: null,
      quantity: Math.max(0, Math.trunc(facts.apiCalls)),
      unit: 'call',
      costMicros: facts.costMicros,
      basis: basisOfCall(facts.costBasis, paidByOther, facts.costMicros),
      sourceRef: `bots_ai_usage:${facts.usageRowId}`,
      // Enough to compare with today's counts and the provider's own figures; never anything anybody said
      detail: {
        providerId: facts.providerId,
        channel: facts.channel,
        error: facts.error,
        greeting: facts.greeting,
        imageRead: facts.imageRead === true,
        ...(facts.runId ? { runId: facts.runId } : {}),
        // Attributed to a Brick's owner because nobody talked to it: today's reply counts have no person for these, so shadow checks leave them out
        byOwner: !facts.talkedPersonId && personId !== null,
        tokensUsed: facts.tokensUsed,
        ...(facts.tokens ? { tokens: facts.tokens } : {}),
      },
    };
    const recorded = await recordMeterEvent(event, db);
    // A retried report that carries the run the first one could not name: the stored event keeps its identity and figures and only
    // gains the run, so the task's receipt finds it (receipts attach a run's events by the run id in the detail)
    if (!recorded.recorded && !recorded.conflict && facts.runId) await addRunTo(eventIdOf(facts), facts.runId, db);
    // A website call is first booked from the note that it started (an error, nothing used): what came of it takes that place
    if (!recorded.recorded && facts.channel === 'website' && (facts.tokensUsed > 0 || !facts.error)) await replaceNote(event, db);
    return recorded;
  } catch (error) {
    console.error('[Meter] Could not record a model call:', error instanceof Error ? error.message : 'unknown');
    return null;
  }
}

/**
 * The provider's settlement covered everything recorded up to this moment: those events are settled and no longer "not yet
 * settled" in the envelope. Safe to say twice. Returns how many it settled. Events are chosen by when they entered the books, never by
 * when they happened: one that happened before the moment and was written after the provider's pass is not covered by it.
 */
export async function settleEventsThrough(through: Date, db: Db = prisma): Promise<number> {
  const { count } = await db.meterEvent.updateMany({ where: { settledAt: null, recordedAt: { lte: through } }, data: { settledAt: new Date() } });
  return count;
}
