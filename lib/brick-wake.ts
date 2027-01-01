import { randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { ownsBrick } from '@/lib/brick';
import { connectedState, logosOf } from '@/lib/app-connections';
import { AdapterError, getAdapter, type TriggerType } from '@/lib/app-adapter';
import { appEventsUrl, ensureEventAddress } from '@/lib/app-events/secret';
import { capExemptConnection, resolveOnApp } from '@/lib/provider-apps/resolve';
import { appUseHasRoom, appUseStoppedBy, appUseWithoutRoom } from '@/lib/app-use-cap';
import { POLLED_EVENT_MICROS, TRIGGER_EVENT_MICROS } from '@/lib/composio-rates';
import { firstDue, isTimeZone, localParts, ownZone, readCadence, repeatMinutes, type Cadence } from '@/lib/brick-item-time';
import { pickPace, watchRoom, type Pace, type PaceUse } from '@/lib/brick-wake-pace';
import { allowedDay, clearWakeMaximum } from '@/lib/brick-wake-run';
import { arrivals } from '@/lib/brick-wake-search';
import { viewOf, type ItemView, changeItem } from '@/lib/brick-items';

/**
 * An App can wake your Brick (approved item 44).
 *
 * The owner picks one of the Brick's Apps and says the job. The job is a watch (brick_items) with a BrickWake beside it:
 *  - an App that can tell us as it happens (a connected App with an event type) is subscribed to at the provider, and each
 *    verified event makes the watch due (lib/app-events). The watch groups events at the chosen pace.
 *  - any other App that has something to read is checked at the times the owner sets.
 * Either way the run is an ordinary watch run: counted on the owner's own usage, using the App only as the Brick already
 * may. Waking grants nothing, and nothing the App sent is ever kept or shown to the Brick.
 *
 * One rule keeps the provider in step (`reconcileWake`): a subscription exists only while the watch can be woken. Paused,
 * done, deleted, a Brick that is off, an App taken off the Brick, switched off or signed out, or App use Limits with no room:
 * no subscription. Nor while something that arrived waits to be looked at (that look reads all that is new; the run that
 * takes it listens again), and never once the owner's most a day of events has been charged in the last day. A watch resting
 * after the day's most runs, with paid events left, keeps it until the first thing arrives and looks once after the rest; a
 * rest in which nothing could be heard is also followed by one look. So is any other time it was on and could not hear (no
 * room under the App use Limits, the App switched off, the provider would not subscribe it): one look once it can hear again,
 * none while it cannot. That look is kept as a catch-up: the run is never told that something arrived.
 *
 * Ending a subscription is noted on the watch (`ending`) before the provider is asked, until its id is cleared: the answer
 * may never come back, so a saved id that is ending is not taken as listening. It is made again, with one catch-up look.
 * Made again right after a run was claimed, no look is owed for that: the run reads all that is new, so a provider that
 * keeps refusing to end one costs no extra runs. One on an account the owner has since signed in again over does not hold
 * up the new account: it is set aside (app_trigger_removals) and tried again until the provider ends it. After a few
 * failures the team is told, once, and it is tried once a day.
 */

const WAITING_FOR_MAX = 300;

export const HEADINGS = ['lookUp', 'make', 'change', 'deleteSend'] as const;
export type WakeHeading = (typeof HEADINGS)[number];
export type WakeSetting = 'rightAway' | 'asksFirst' | 'off';

export interface WakeApp {
  serverId: string;
  name: string;
  /** direct: it tells us as it happens. scheduled: the Brick looks at the times set. unavailable: nothing to watch. */
  delivery: 'direct' | 'scheduled' | 'unavailable';
  event: string | null;
  eventName: string | null;
  /** Orbit's own address of the App's picture, when the list has one. */
  logo: string | null;
  /** What it reports takes the App's own search, so a watch can be on part of what arrives. */
  searchable: boolean;
  /** What the Brick may do in the App while nobody is there; `stricter` when that is more careful than the choice for chat. */
  may: { heading: WakeHeading; setting: WakeSetting; stricter: boolean }[];
}

export type WakeRefused = { ok: false; status: 400 | 404 | 409 | 422 | 502; error: string; code?: 'off' | 'too_many' | 'too_often' | 'unavailable' | 'no_room' | 'try_again'; limit?: number };

const setting = (value: string): WakeSetting => (value === 'rightAway' || value === 'off' ? value : 'asksFirst');

/** The four headings as a check uses them: a step that makes something new, sends or deletes always asks first (game bots/mcp ToolApprovals TASK_ALWAYS_ASK). */
export function mayWhileAway(server: { lookUpSetting: string; makeSetting: string; changeSetting: string; deleteSendSetting: string }): WakeApp['may'] {
  const chosen: Record<WakeHeading, WakeSetting> = { lookUp: setting(server.lookUpSetting), make: setting(server.makeSetting), change: setting(server.changeSetting), deleteSend: setting(server.deleteSendSetting) };
  return HEADINGS.map((heading) => {
    const asks = (heading === 'make' || heading === 'deleteSend') && chosen[heading] !== 'off';
    const effective: WakeSetting = asks ? 'asksFirst' : chosen[heading];
    return { heading, setting: effective, stricter: effective !== chosen[heading] };
  });
}

export const WITH_APP = { connection: true, tools: { select: { heading: true, setting: true, confirmedAt: true } } } as const;
type Grant = Prisma.BotMcpServerGetPayload<{ include: typeof WITH_APP }>;

export const lostAtOf = (grant: Grant): Date | null => grant.connection?.signInLostAt ?? grant.signInLostAt;
export const usable = (grant: Grant): boolean => grant.enabled && !lostAtOf(grant) && (!grant.connection || connectedState(grant.connection).connected);

/** Whether a check of this Brick could read anything in the App. A connected App's actions are read by the bot server when it runs. */
function readable(grant: Grant): boolean {
  if (!usable(grant)) return false;
  if (grant.lookUpSetting === 'off') return false;
  if (grant.connection?.source === 'ready_made') return true;
  return grant.tools.some((tool) => tool.confirmedAt !== null && tool.heading === 'looksUp' && (tool.setting ?? grant.lookUpSetting) !== 'off');
}

// What each App can report changes with the provider's releases, not by the minute
const typesKept = new Map<string, { at: number; types: TriggerType[] }>();
const TYPES_KEPT_MS = 10 * 60 * 1000;

/**
 * The events an App reports with nothing more to type: the ones it tells us of as they happen first, then the ones the
 * provider looks for on its own schedule. None when the provider can't be asked.
 */
async function eventTypes(toolkit: string): Promise<TriggerType[]> {
  const triggers = getAdapter()?.triggers;
  if (!triggers || !appEventsUrl()) return [];
  const known = typesKept.get(toolkit);
  if (known && Date.now() - known.at < TYPES_KEPT_MS && !process.env.JEST_WORKER_ID) return known.types;
  try {
    const types = (await triggers.types(toolkit)).filter((type) => !type.needsSettings).sort((a, b) => Number(a.polled) - Number(b.polled));
    typesKept.set(toolkit, { at: Date.now(), types });
    return types;
  } catch (error) {
    console.error('[BrickWake] Could not read what an App can report:', error instanceof Error ? error.message : 'unknown');
    return known?.types ?? [];
  }
}

/** A connection that events can be subscribed on: the owner's own, signed in at the provider. */
const ownAccount = (grant: Grant, ownerId: string): { toolkit: string; accountId: string } | null => {
  const connection = grant.connection;
  if (!connection || connection.source !== 'ready_made' || connection.ownerId !== ownerId || !connection.providerToolkit || !connection.providerAccountId) return null;
  return { toolkit: connection.providerToolkit, accountId: connection.providerAccountId };
};

async function appsOf(ownerId: string, botId: string): Promise<WakeApp[]> {
  const grants = await prisma.botMcpServer.findMany({ where: { botId }, include: WITH_APP, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const logos = await logosOf(grants.flatMap((grant) => (grant.connection ? [grant.connection] : [])));
  const rows = await Promise.all(
    grants.map(async (grant): Promise<WakeApp[]> => {
      const base = { serverId: grant.id, name: grant.connection?.name ?? grant.name, logo: (grant.connection && logos.get(grant.connection.id)) ?? null, may: mayWhileAway(grant), searchable: false };
      const none = [{ ...base, delivery: 'unavailable' as const, event: null, eventName: null }];
      const account = ownAccount(grant, ownerId);
      if (grant.connection?.providerToolkit && !(await resolveOnApp(grant.connection.providerToolkit))) return none;
      if (!readable(grant)) return none;
      const types = account ? await eventTypes(account.toolkit) : [];
      if (types.length === 0) return [{ ...base, delivery: 'scheduled' as const, event: null, eventName: null }];
      return types.map((type) => ({ ...base, searchable: type.searchable, delivery: 'direct' as const, event: type.slug, eventName: type.name }));
    }),
  );
  // What can be picked first, in the order the Brick got them
  const order = { direct: 0, scheduled: 1, unavailable: 2 };
  return rows.flat().sort((a, b) => order[a.delivery] - order[b.delivery]);
}

/** Whether the provider looks for this event itself, on a schedule of its own (which costs more for each one). */
async function providerLooks(ownerId: string, botId: string, serverId: string, event: string): Promise<boolean> {
  const grant = await prisma.botMcpServer.findFirst({ where: { id: serverId, botId }, include: WITH_APP });
  const account = grant ? ownAccount(grant, ownerId) : null;
  return !!account && !!(await eventTypes(account.toolkit)).find((type) => type.slug === event)?.polled;
}

async function ownBrick(ownerId: string, botId: string): Promise<{ name: string; enabled: boolean } | null> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { name: true, enabled: true, roomId: true, ownerId: true, deletedAt: true } });
  return bot && ownsBrick(bot, ownerId) ? { name: bot.name, enabled: bot.enabled } : null;
}

/** The "Wake <Brick> when" screen: each of the Brick's Apps and what it can honestly do. */
export async function wakeApps(ownerId: string, botId: string): Promise<{ ok: true; apps: WakeApp[]; shortestRepeat: number } | WakeRefused> {
  if (!(await ownBrick(ownerId, botId))) return { ok: false, status: 404, error: 'Brick not found' };
  const [apps, limits] = await Promise.all([appsOf(ownerId, botId), getBrickLimits()]);
  return { ok: true, apps, shortestRepeat: limits.shortestRepeat };
}

const paceSchema = z.union([z.literal(0), z.literal(60), z.literal(120), z.literal(1440)]);
const searchSchema = z.string().trim().min(1).max(500);
const looksForSchema = z.string().trim().min(1).max(300);
const daysSchema = z.array(z.number().int().min(0).max(6)).min(1).max(7);
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
/** The days as kept: each once, in order, and empty for every day. */
const keptDays = (days: number[] | undefined): number[] => {
  const clean = [...new Set(days ?? [])].sort((a, b) => a - b);
  return clean.length === 7 ? [] : clean;
};

/** The times of a pace for an App that can't tell us: looks on a timer, once a day at the time it is now. */
function paceCadence(pace: number, timeZone: string, days: number[], now: Date): Cadence {
  if (pace < 1440) return { type: 'every', minutes: pace };
  const local = localParts(now.getTime(), timeZone);
  const two = (value: number) => String(value).padStart(2, '0');
  return { type: 'daily', time: `${two(local.hour)}:${two(local.minute)}`, days: days.length ? days : EVERY_DAY };
}

// The most a day is the owner's own number: the only bound is what the database can hold
const maxPerDay = z.number().int().min(1).max(2_147_483_647);
export const newWakeSchema = z
  .object({
    serverId: z.string().min(1).max(64),
    /** The App's event, for one that tells at once; null for one checked at set times. */
    event: z.string().min(1).max(255).nullable(),
    words: z.string().trim().min(1).max(2000),
    maxPerDay: maxPerDay.nullish(),
    /** Its short name in the list of what wakes the Brick, and what the Brick then does, in the person's language. */
    title: z.string().trim().min(1).max(80).optional(),
    does: z.string().trim().min(1).max(160).optional(),
    cadence: z.unknown().optional(),
    timeZone: z.string().max(64),
    /** How often it looks: what the Brick picked or the person chose. Given, no most a day and no time is asked for. */
    pace: paceSchema.optional(),
    /** The App's own search for what wakes it, and the same in the person's words. */
    search: searchSchema.optional(),
    looksFor: looksForSchema.optional(),
    days: daysSchema.optional(),
  })
  .strict();
export type NewWakeInput = z.infer<typeof newWakeSchema>;
export const wakeChangeSchema = z.object({ maxPerDay }).strict();

const tryAgain: WakeRefused = { ok: false, status: 502, code: 'try_again', error: 'That App could not be set up just now. Nothing was changed.' };

const tooOften = (limit: number): WakeRefused => ({ ok: false, status: 422, code: 'too_often', limit, error: `the shortest wait between two runs is ${limit} minutes` });
/** A change the item refused: the shortest wait is said, so the person can pick a slower pace; anything else is tried again. */
const refusedChange = (changed: { code?: string; limit?: number }): WakeRefused => (changed.code === 'too_often' && changed.limit !== undefined ? tooOften(changed.limit) : tryAgain);

/**
 * "Keep watch": makes the watch and, for an App that tells at once, its subscription. Asked twice, it is the same watch, and
 * what is said the second time holds: the most a day or the time, and a watch switched off is switched on.
 */
export async function createWake(ownerId: string, botId: string, input: NewWakeInput, now: Date = new Date()): Promise<{ ok: true; item: ItemView } | WakeRefused> {
  const bot = await ownBrick(ownerId, botId);
  if (!bot) return { ok: false, status: 404, error: 'Brick not found' };
  if (!bot.enabled) return { ok: false, status: 409, code: 'off', error: 'This Brick is switched off' };
  if (!isTimeZone(input.timeZone)) return { ok: false, status: 400, error: 'timeZone must be a time zone like Asia/Kuwait' };
  const app = (await appsOf(ownerId, botId)).find((one) => one.serverId === input.serverId && one.event === input.event && one.delivery !== 'unavailable');
  if (!app) return { ok: false, status: 422, code: 'unavailable', error: 'That App has nothing this Brick can watch' };
  const limits = await getBrickLimits();
  const timeZone = ownZone(input.timeZone);
  const atOnce = app.delivery === 'direct';
  // Older callers can still supply a daily maximum or timer. With neither, use the same suggestion as the preview.
  const automatic = input.pace === undefined && (atOnce ? input.maxPerDay == null : input.cadence === undefined);
  let pace = input.pace ?? null;
  if (automatic) {
    const result = await previewForApp(ownerId, botId, app, input.search, now);
    if (!result.ok) return result;
    pace = result.preview.pace;
  }
  if (!atOnce && pace === 0) return { ok: false, status: 400, error: 'That App can’t tell us as things come: it needs a time' };
  // A pace is its own times: with a time as well, one of the two would be kept and not done
  if (!atOnce && pace !== null && input.cadence !== undefined) return { ok: false, status: 400, error: 'Give a pace or a time, not both' };
  const days = keptDays(input.days);
  const search = app.searchable ? (input.search ?? null) : null;
  const looksFor = search ? (input.looksFor ?? null) : null;
  const cadence = atOnce ? { type: 'none' as const } : pace !== null ? paceCadence(pace, timeZone, days, now) : readCadence(input.cadence);
  if (!atOnce) {
    if (!cadence || (cadence.type !== 'daily' && cadence.type !== 'every')) return { ok: false, status: 400, error: 'cadence must be daily (time and days) or every (minutes)' };
    const gap = repeatMinutes(cadence);
    if (gap !== null && gap < limits.shortestRepeat) return { ok: false, status: 422, code: 'too_often', limit: limits.shortestRepeat, error: `the shortest wait between two runs is ${limits.shortestRepeat} minutes` };
  }
  if (atOnce) {
    try {
      await ensureEventAddress();
    } catch (error) {
      console.error('[BrickWake] Could not set the address Apps send events to:', error instanceof Error ? error.message : 'unknown');
      return tryAgain;
    }
  }
  // What an event costs is known before there is a subscription, so a watch with no room for one is not kept
  const polled = atOnce && (await providerLooks(ownerId, botId, app.serverId, app.event!));
  const waitingFor = `${app.name}${app.eventName ? `: ${app.eventName}` : ''}`.slice(0, WAITING_FOR_MAX);

  const made = await prisma.$transaction(async (tx) => {
    // The same lock as setting any goal or task (createItem), so the most a person may have holds across both
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-items:${ownerId}`}))`;
    const alive = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "bots" WHERE "id" = ${botId} AND "enabled" = true AND "deleted_at" IS NULL FOR SHARE`);
    if (!alive.length) return { ok: false as const, status: 409 as const, code: 'off' as const, error: 'This Brick is switched off' };
    const same = await tx.brickItem.findFirst({ where: { ownerId, botId, words: input.words, state: { in: ['on', 'paused'] }, wake: { is: { serverId: app.serverId, event: app.event } } }, include: { wake: true } });
    if (same) return { ok: true as const, id: same.id, fresh: false };
    const have = await tx.brickItem.count({ where: { ownerId, parentId: null, state: { in: ['on', 'paused'] } } });
    if (have >= limits.itemsPerPerson) return { ok: false as const, status: 422 as const, code: 'too_many' as const, limit: limits.itemsPerPerson, error: `${limits.itemsPerPerson} goals and tasks at once is the most` };
    const row = await tx.brickItem.create({
      data: {
        ownerId,
        botId,
        kind: 'watch',
        words: input.words,
        condition: `something new arrived in ${app.name}`,
        cadence: cadence as unknown as Prisma.InputJsonValue,
        timeZone,
        nextDueAt: atOnce ? null : firstDue(cadence!, timeZone, now),
        waitingFor: atOnce ? waitingFor : null,
        wake: {
          create: {
            serverId: app.serverId,
            appName: app.name.slice(0, 255),
            event: app.event,
            polled,
            eventName: app.eventName?.slice(0, 255) ?? null,
            maxPerDay: atOnce && pace === null ? input.maxPerDay! : null,
            paceMinutes: pace,
            search,
            looksFor,
            days,
            title: input.title ?? null,
            does: input.does ?? null,
            logo: app.logo?.slice(0, 255) ?? null,
          },
        },
      },
    });
    return { ok: true as const, id: row.id, fresh: true };
  });
  if (!made.ok) return made;

  if (!made.fresh) {
    const refused = await askedAgain(ownerId, botId, made.id, { ...input, search: search ?? undefined, looksFor: looksFor ?? undefined }, atOnce || automatic ? null : cadence!, timeZone, now);
    if (refused) return refused;
  }

  if (atOnce) {
    const state = await reconcileWake(made.id, now);
    // Nothing is left behind that would look as if it were watching
    if (made.fresh && (state === 'failed' || state === 'no_room')) {
      await dropSubscription(made.id);
      await prisma.brickItem.delete({ where: { id: made.id } });
      if (state === 'no_room') return { ok: false, status: 422, code: 'no_room', error: 'App use is used up for now, so nothing would tell this Brick' };
      return tryAgain;
    }
  }
  const row = await prisma.brickItem.findUniqueOrThrow({ where: { id: made.id }, include: { wake: true } });
  return { ok: true, item: viewOf(row) };
}

/** The same watch asked for again: what the person says now replaces what they said before. */
async function askedAgain(ownerId: string, botId: string, itemId: string, input: NewWakeInput, cadence: Cadence | null, timeZone: string, now: Date): Promise<WakeRefused | null> {
  const owner = await prisma.user.findUniqueOrThrow({ where: { id: ownerId }, select: { uuid: true } });
  if (input.title || input.does) await prisma.brickWake.update({ where: { itemId }, data: { ...(input.title ? { title: input.title } : {}), ...(input.does ? { does: input.does } : {}) } });
  if (cadence) {
    const changed = await changeItem(botId, itemId, { userId: owner.uuid, action: 'change', change: { cadence, timeZone } }, now);
    if (!changed.ok) return refusedChange(changed);
  } else if (input.event !== null && input.timeZone) {
    // A watch told at once has no times of its own to change, but its days are read in this zone
    await prisma.brickItem.updateMany({ where: { id: itemId, timeZone: { not: timeZone } }, data: { timeZone } });
  }
  const item = await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId }, select: { state: true, pausedBy: true } });
  if (item.state === 'paused' && item.pausedBy === 'owner') {
    const resumed = await changeItem(botId, itemId, { userId: owner.uuid, action: 'resume' }, now);
    if (!resumed.ok) return tryAgain;
  }
  // Whatever of these is said again replaces what was said before, with or without a new pace
  if ([input.pace, input.days, input.search, input.looksFor].some((one) => one !== undefined) && !(await keepPace(itemId, { pace: input.pace, days: input.days, search: input.search, looksFor: input.looksFor }, now))) return tryAgain;
  if (input.pace === undefined && input.maxPerDay) {
    const set = await setWakeMax(ownerId, botId, itemId, input.maxPerDay, now);
    if (!set.ok && set.status !== 404) return set;
  }
  return null;
}

export interface PaceChange {
  pace?: number;
  days?: number[];
  search?: string;
  looksFor?: string;
}

/** Keeps a new pace, days or search on a watch. A new search needs a new subscription, and a pace ends any wait the old one set. */
async function keepPace(itemId: string, change: PaceChange, now: Date): Promise<boolean> {
  const wake = await prisma.brickWake.findUnique({ where: { itemId } });
  if (!wake) return true;
  const searched = change.search !== undefined && change.search !== wake.search;
  // Kept in the step that lets the old subscription go, so no new one is made with the old search. What was left out is
  // measured against the new search from now on
  const keepSearch = (db: Prisma.TransactionClient | typeof prisma) => db.brickWake.updateMany({ where: { itemId }, data: { search: change.search, leftOutAt: now, leftOut: null } });
  if (searched && !(await dropSubscription(itemId, true, keepSearch))) return false;
  await prisma.brickWake.update({
    where: { itemId },
    data: {
      ...(change.pace !== undefined ? { paceMinutes: change.pace, maxPerDay: null } : {}),
      ...(change.days !== undefined ? { days: keptDays(change.days) } : {}),
      ...(change.looksFor !== undefined && (change.search ?? wake.search) ? { looksFor: change.looksFor } : {}),
      ...(change.pace !== undefined || change.days !== undefined ? { windowUntil: null, ...(wake.restingUntil ? { restingUntil: now } : {}) } : {}),
    },
  });
  if (change.pace !== undefined || change.days !== undefined) {
    // What waits is due by the new pace, not the old one
    await prisma.brickItem.updateMany({ where: { id: itemId, state: 'on', cadence: { path: ['type'], equals: 'none' }, nextDueAt: { gt: now } }, data: { nextDueAt: now } });
  }
  return true;
}

export const wakePaceSchema = z
  .object({ pace: paceSchema.optional(), days: daysSchema.optional(), search: searchSchema.optional(), looksFor: looksForSchema.optional() })
  .strict()
  .refine((value) => Object.values(value).some((one) => one !== undefined), 'Say what to change');

/** The person picks another pace, other days, or widens what is looked for. */
export async function setWakePace(ownerId: string, botId: string, itemId: string, change: PaceChange, now: Date = new Date()): Promise<{ ok: true; item: ItemView } | WakeRefused> {
  if (!(await ownBrick(ownerId, botId))) return { ok: false, status: 404, error: 'Brick not found' };
  const row = await prisma.brickItem.findFirst({ where: { id: itemId, ownerId, botId, state: { not: 'deleted' } }, include: { wake: true } });
  if (!row?.wake) return { ok: false, status: 404, error: 'Not found' };
  const atOnce = row.wake.event !== null;
  if (!atOnce && change.pace === 0) return { ok: false, status: 400, error: 'That App can’t tell us as things come: it needs a time' };
  if (change.search !== undefined && !row.wake.search) return { ok: false, status: 422, code: 'unavailable', error: 'This watch is on everything that arrives already' };
  if (!atOnce && (change.pace !== undefined || change.days !== undefined)) {
    const days = keptDays(change.days ?? row.wake.days);
    const current = readCadence(row.cadence);
    // Other days alone leave the times as they are: a daily look keeps its time, and one every so often keeps to the days as it comes
    const cadence = change.pace !== undefined ? paceCadence(change.pace, row.timeZone, days, now) : current?.type === 'daily' ? { ...current, days: days.length ? days : EVERY_DAY } : null;
    if (cadence) {
      const owner = await prisma.user.findUniqueOrThrow({ where: { id: ownerId }, select: { uuid: true } });
      const changed = await changeItem(botId, itemId, { userId: owner.uuid, action: 'change', change: { cadence, timeZone: row.timeZone } }, now);
      if (!changed.ok) return refusedChange(changed);
    } else if (current?.type === 'every') {
      // One held until one of its old days takes its next turn, and the days are read then
      const turn = new Date(now.getTime() + current.minutes * 60 * 1000);
      await prisma.brickItem.updateMany({ where: { id: itemId, state: 'on', nextDueAt: { gt: turn } }, data: { nextDueAt: turn } });
    }
  }
  if (!(await keepPace(itemId, change, now))) return tryAgain;
  await reconcileWake(itemId, now);
  const fresh = await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId }, include: { wake: true } });
  return { ok: true, item: viewOf(fresh) };
}

export interface WakePreview {
  delivery: 'direct' | 'scheduled';
  searchable: boolean;
  /** How many arrived in the last week (only what the search finds), null when that can't be counted; `more` when it is at least this. */
  lastWeek: number | null;
  more: boolean;
  pace: Pace;
  paces: { pace: Pace; use: PaceUse }[];
}

/** What the card under the Brick's answer says before anything is set up: last week's count and the pace the Brick picks. */
export async function previewWake(ownerId: string, botId: string, input: { serverId: string; event: string | null; search?: string }, now: Date = new Date()): Promise<{ ok: true; preview: WakePreview } | WakeRefused> {
  const bot = await ownBrick(ownerId, botId);
  if (!bot) return { ok: false, status: 404, error: 'Brick not found' };
  const app = (await appsOf(ownerId, botId)).find((one) => one.serverId === input.serverId && one.event === input.event && one.delivery !== 'unavailable');
  if (!app) return { ok: false, status: 422, code: 'unavailable', error: 'That App has nothing this Brick can watch' };
  return previewForApp(ownerId, botId, app, input.search, now);
}

async function previewForApp(ownerId: string, botId: string, app: WakeApp, search: string | undefined, now: Date): Promise<{ ok: true; preview: WakePreview } | WakeRefused> {
  const delivery = app.delivery === 'direct' ? ('direct' as const) : ('scheduled' as const);
  const counted = await countArrivals(ownerId, botId, app.serverId, app.searchable ? (search ?? null) : null, 7);
  const [room, { runsPerDay, shortestRepeat }] = await Promise.all([watchRoom(ownerId, botId, now), getBrickLimits()]);
  const picked = pickPace(room, { perDay: counted ? counted.ids.length / 7 : null, scheduled: delivery === 'scheduled', cap: runsPerDay, shortestRepeat });
  if (picked.paces.length === 0) return tooOften(shortestRepeat);
  return { ok: true, preview: { delivery, searchable: app.searchable, lastWeek: counted?.ids.length ?? null, more: counted?.more ?? false, ...picked } };
}

/** The paces of a watch already set up, with what each takes now, for the person to pick another. */
export async function wakePaces(ownerId: string, botId: string, itemId: string, now: Date = new Date()): Promise<{ ok: true; pace: number | null; paces: { pace: Pace; use: PaceUse }[] } | WakeRefused> {
  if (!(await ownBrick(ownerId, botId))) return { ok: false, status: 404, error: 'Brick not found' };
  const row = await prisma.brickItem.findFirst({ where: { id: itemId, ownerId, botId, state: { not: 'deleted' } }, include: { wake: true } });
  if (!row?.wake) return { ok: false, status: 404, error: 'Not found' };
  const scheduled = row.wake.event === null;
  const counted = await countArrivals(ownerId, botId, row.wake.serverId, row.wake.search, 7);
  const [room, { runsPerDay, shortestRepeat }] = await Promise.all([watchRoom(ownerId, botId, now, itemId), getBrickLimits()]);
  const { pace, paces } = pickPace(room, { perDay: counted ? counted.ids.length / 7 : null, scheduled, cap: runsPerDay, shortestRepeat });
  if (!paces.length) return tooOften(shortestRepeat);
  // The saved pace may predate this choice or a change in the minimum interval. Reading never rewrites the watch.
  const saved = row.wake.paceMinutes;
  return { ok: true, pace: paces.some((one) => one.pace === saved) ? saved : pace, paces };
}

/** Counts with the Brick's own grant of the App, and only when looking in it needs no yes while the person is away. */
async function countArrivals(ownerId: string, botId: string, serverId: string, search: string | null, days: number) {
  const grant = await prisma.botMcpServer.findFirst({ where: { id: serverId, botId }, include: WITH_APP });
  if (!grant?.connection || !usable(grant) || mayWhileAway(grant).find((one) => one.heading === 'lookUp')?.setting !== 'rightAway') return null;
  const account = ownAccount(grant, ownerId);
  if (!account) return null;
  return arrivals({ botId, connectionId: grant.connection.id, ownerId, toolkit: account.toolkit, search, days });
}

/** The owner changes the most times a day. Raising it past what was used ends the rest at once. */
export async function setWakeMax(ownerId: string, botId: string, itemId: string, max: number, now: Date = new Date()): Promise<{ ok: true; item: ItemView } | WakeRefused> {
  if (!(await ownBrick(ownerId, botId))) return { ok: false, status: 404, error: 'Brick not found' };
  const row = await prisma.brickItem.findFirst({ where: { id: itemId, ownerId, botId, state: { not: 'deleted' } }, include: { wake: true } });
  if (!row?.wake?.event) return { ok: false, status: 404, error: 'Not found' };
  const used = await prisma.brickItemRun.count({ where: { itemId, manual: false, itemReminder: false, claimedAt: { gt: new Date(now.getTime() - 24 * 60 * 60 * 1000) }, NOT: { state: 'dropped', attempts: 0 } } });
  // Under the new most there is room again: the rest ends now, with the one look if something arrived during it (reconcile)
  await prisma.brickWake.update({ where: { itemId }, data: { maxPerDay: max, ...(row.wake.restingUntil && used < max ? { restingUntil: now } : {}) } });
  await reconcileWake(itemId, now);
  const fresh = await prisma.brickItem.findUniqueOrThrow({ where: { id: itemId }, include: { wake: true } });
  return { ok: true, item: viewOf(fresh) };
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * One at a time for each account at the provider. A subscription is shared by every watch of one account on one event, so
 * making one, ending one, judging one unknown and taking what it sends never overlap.
 *
 * No database connection is ever held while the provider is asked: the account is marked "making" or "ending" in one short
 * transaction, the provider is asked with none open, and the answer is kept in a second one. Whoever meets the mark waits
 * with nothing held, or (an arriving event) is asked to send again.
 */

/** A mark older than this was left by a process that stopped: longer than any one call to the provider with its own waits. */
export const CALL_STALE_MS = 3 * 60 * 1000;
/** How long a step waits for the account's mark to clear before it is left for later: longer than one subscribe may take. */
const CALL_WAIT_MS = 35_000;
const CALL_POLL_MS = 100;
const SHORT = { maxWait: 10_000, timeout: 20_000 } as const;
const lockKey = (accountId: string) => `app-events:${accountId}`;

/** Another step for this account is under way: the sender of an event is asked to send it again. */
export class AccountBusy extends Error {
  constructor() {
    super('This account is busy');
    this.name = 'AccountBusy';
  }
}

/** A short transaction under the account's lock. Nothing inside it may call the provider. */
export function withAccountLock<T>(accountId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(accountId)}))`;
    return work(tx);
  }, SHORT);
}

/** The same, but never waiting for the lock: AccountBusy when someone holds it. */
export function tryAccountLock<T>(accountId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${lockKey(accountId)})) AS "locked"`;
    if (!locked) throw new AccountBusy();
    return work(tx);
  }, SHORT);
}

const freshSince = () => new Date(Date.now() - CALL_STALE_MS);

/** The call to the provider under way for this account, if any. */
export const callUnderWay = (db: Prisma.TransactionClient, accountId: string) => db.appAccountCall.findFirst({ where: { accountId, startedAt: { gt: freshSince() } } });

/** Marks the account while one call is made for it. Under the account's lock, with no other call under way. */
export async function markCall(tx: Prisma.TransactionClient, accountId: string, kind: 'making' | 'ending', itemId: string | null): Promise<string> {
  const data = { kind, itemId, token: randomUUID(), startedAt: new Date() };
  await tx.appAccountCall.upsert({ where: { accountId }, create: { accountId, ...data }, update: data });
  return data.token;
}

export const unmarkCall = (db: Prisma.TransactionClient | typeof prisma, accountId: string, token: string) => db.appAccountCall.deleteMany({ where: { accountId, token } });

/** Runs `decide` under the account's lock once no call is under way for it. Null when it stayed busy. */
async function whenFree<T>(accountId: string, wait: boolean, decide: (tx: Prisma.TransactionClient) => Promise<T>): Promise<{ value: T } | null> {
  const until = Date.now() + (wait ? CALL_WAIT_MS : 0);
  for (;;) {
    const got = await withAccountLock(accountId, async (tx) => ((await callUnderWay(tx, accountId)) ? null : { value: await decide(tx) }));
    if (got || Date.now() >= until) return got;
    await new Promise((resolve) => setTimeout(resolve, CALL_POLL_MS));
  }
}

/** Whether as many events as the owner's most a day have been charged for this watch in the last day. */
export async function paidOut(db: Prisma.TransactionClient | typeof prisma, itemId: string, maxPerDay: number | null, now: Date): Promise<boolean> {
  return maxPerDay !== null && (await db.appEventReceipt.count({ where: { itemId, receivedAt: { gt: new Date(now.getTime() - DAY) } } })) >= maxPerDay;
}

/**
 * Ends this watch's subscription, unless another watch shares it (one account, one event, one subscription). False: not yet.
 * `also` is kept in the step that takes the subscription off the watch.
 */
async function dropSubscription(itemId: string, wait = true, also: (db: Prisma.TransactionClient | typeof prisma) => Promise<unknown> = async () => undefined): Promise<boolean> {
  const wake = await prisma.brickWake.findUnique({ where: { itemId } });
  // One being made for this watch this moment has to be known before it can be ended
  const making = await prisma.appAccountCall.findFirst({ where: { itemId, kind: 'making', startedAt: { gt: freshSince() } } });
  const accountId = wake?.accountId ?? wake?.triggerId ?? making?.accountId;
  if (!accountId) {
    await also(prisma);
    return true;
  }
  const marked = await whenFree(accountId, wait, async (tx) => {
    const triggerId = (await tx.brickWake.findUnique({ where: { itemId } }))?.triggerId;
    if (!triggerId) {
      await also(tx);
      return null;
    }
    if ((await tx.brickWake.count({ where: { triggerId, itemId: { not: itemId } } })) > 0) {
      await tx.brickWake.updateMany({ where: { itemId, triggerId }, data: { triggerId: null, accountId: null, ending: false } });
      await also(tx);
      return null;
    }
    // Kept before the provider is asked: from here the saved id may name nothing
    await tx.brickWake.updateMany({ where: { itemId, triggerId }, data: { ending: true } });
    return { triggerId, token: await markCall(tx, accountId, 'ending', itemId) };
  });
  if (!marked) return false;
  if (!marked.value) return true;
  const { triggerId, token } = marked.value;
  try {
    // With no way to ask the provider it is still subscribed there: the id is kept, and ending it is tried again
    const triggers = getAdapter()?.triggers;
    if (!triggers) throw new Error('No adapter to end it with');
    await triggers.remove(triggerId);
    await withAccountLock(accountId, async (tx) => {
      await tx.brickWake.updateMany({ where: { itemId, triggerId }, data: { triggerId: null, accountId: null, ending: false } });
      await also(tx);
    });
    return true;
  } catch (error) {
    console.error('[BrickWake] Could not end an event subscription; tried again later:', error instanceof Error ? error.message : 'unknown');
    return false;
  } finally {
    await unmarkCall(prisma, accountId, token);
  }
}

/** Takes an old account's subscription off this watch while the provider will not end it, keeping it to be tried again. */
async function setAside(itemId: string, accountId: string, now: Date): Promise<void> {
  await withAccountLock(accountId, async (tx) => {
    const wake = await tx.brickWake.findUnique({ where: { itemId } });
    if (!wake?.triggerId || wake.accountId !== accountId) return;
    await tx.appTriggerRemoval.createMany({ data: [{ triggerId: wake.triggerId, accountId, triedAt: now }], skipDuplicates: true });
    await tx.brickWake.update({ where: { itemId }, data: { triggerId: null, accountId: null, ending: false } });
  });
}

/**
 * A look is owed although nothing is known to have arrived: after being away, or after a time it could not hear. Kept apart
 * from an arrival, so the run is not told of one. Nothing changes when something already waits. True when it was noted.
 */
async function noteCatchUp(itemId: string, now: Date, where: Prisma.BrickWakeWhereInput = {}): Promise<boolean> {
  return (await prisma.brickWake.updateMany({ where: { ...where, itemId, arrivedAt: null }, data: { arrivedAt: now, catchUp: true, unheard: false } })).count > 0;
}

/**
 * Makes the watch due, once: now, or when the time in which what arrives is read together is over (lib/brick-wake-run.ts). A run
 * already due or waiting for usage is left as it is.
 */
export async function dueNow(tx: Prisma.TransactionClient | typeof prisma, itemId: string, now: Date): Promise<void> {
  const until = (await tx.brickWake.findUnique({ where: { itemId }, select: { windowUntil: true } }))?.windowUntil;
  await tx.brickItem.updateMany({ where: { id: itemId, state: 'on', nextDueAt: null }, data: { nextDueAt: until && until > now ? until : now } });
}

/** Due only while something still waits: a run claimed since that was read has taken it, and is not followed by an empty one. */
async function dueWhileWaiting(itemId: string, now: Date): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // The item first, as a claim does
    await tx.$queryRaw`SELECT "id" FROM "brick_items" WHERE "id" = ${itemId} FOR UPDATE`;
    if (await tx.brickWake.findFirst({ where: { itemId, arrivedAt: { not: null } }, select: { itemId: true } })) await dueNow(tx, itemId, now);
  }, SHORT);
}

export type WakeState = 'gone' | 'idle' | 'listening' | 'no_room' | 'failed';

/**
 * Puts the provider's subscription, and what the watch knows of being away or resting, in step with how things are now.
 * `claimed`: a run of this watch was claimed this moment, so what an ending subscription missed is in what that run reads.
 */
export async function reconcileWake(itemId: string, now: Date = new Date(), { wait = true, claimed = false }: { wait?: boolean; claimed?: boolean } = {}): Promise<WakeState> {
  const wake = await prisma.brickWake.findUnique({ where: { itemId }, include: { item: { include: { bot: { select: { enabled: true, deletedAt: true, ownerId: true } } } } } });
  if (!wake) return 'gone';
  const { item } = wake;
  const grant = await prisma.botMcpServer.findFirst({ where: { id: wake.serverId, botId: item.botId }, include: WITH_APP });

  // Finished or deleted: it listens no more. A deleted one keeps nothing of the App
  if (item.state === 'deleted' || item.state === 'done') {
    if (!(await dropSubscription(itemId, wait))) return 'failed';
    // A done one keeps its App, so Reopen listens again
    if (item.state === 'deleted') await prisma.brickWake.deleteMany({ where: { itemId } });
    return 'idle';
  }
  // The App was taken off the Brick (or disconnected): the watch ends and says why
  if (!grant) {
    if (!(await dropSubscription(itemId, wait))) return 'failed';
    await prisma.brickItem.updateMany({
      where: { id: itemId, state: { in: ['on', 'paused'] } },
      data: { state: 'done', pausedBy: null, nextDueAt: null, regularDueAt: null, snoozedUntil: null, heldSince: null, heldToldAt: null, heldNoticeAt: null, doneAt: now, result: `${wake.appName} was disconnected`.slice(0, 1000), revision: { increment: 1 } },
    });
    return 'gone';
  }
  if (!wake.event) return 'idle';

  const on = item.state === 'on' && item.bot.enabled && !item.bot.deletedAt && item.bot.ownerId === item.ownerId && readCadence(item.cadence)?.type === 'none';
  const lostAt = lostAtOf(grant);
  const account = ownAccount(grant, item.ownerId);
  const appOn = grant.connection?.providerToolkit ? (await resolveOnApp(grant.connection.providerToolkit)) !== null : true;
  if (capExemptConnection(grant.connection?.connectKind ?? null)) await clearWakeMaximum(prisma, wake);
  const resting = wake.restingUntil !== null && wake.restingUntil > now;
  if (on && lostAt && (!wake.awaySignIn || wake.awayUntil)) await prisma.brickWake.update({ where: { itemId }, data: { awaySince: wake.awaySince ?? lostAt, awayUntil: null, awaySignIn: true } });

  const spent = on && (await paidOut(prisma, itemId, wake.maxPerDay, now));
  const able = on && appOn && usable(grant) && account !== null;
  // Each event is paid for: with no room for one, nothing is asked to send
  const price = wake.polled ? POLLED_EVENT_MICROS : TRIGGER_EVENT_MICROS;
  const room = able && (capExemptConnection(grant.connection!.connectKind) || (await appUseHasRoom(item.ownerId, price, now)));

  // Used up is noted once, so its owner is told once; room again (or a watch that no longer asks) forgets it
  if (able && !room) {
    if (!wake.noRoomSince) {
      const stopped = await appUseStoppedBy(item.ownerId, price, now).catch(() => null);
      if (stopped === 'month' || stopped === 'person') await prisma.brickWake.update({ where: { itemId }, data: { noRoomSince: now } });
    }
  } else if (able) {
    // Room again, so the next time it is used up is said anew. A watch that was only switched off forgets nothing
    if (wake.noRoomSince) await prisma.brickWake.update({ where: { itemId }, data: { noRoomSince: null } });
    if (!capExemptConnection(grant.connection!.connectKind)) await prisma.brickWakePause.deleteMany({ where: { ownerId: item.ownerId } });
  }

  let arrivedAt = wake.arrivedAt;
  if (able) {
    // Back after being away: nothing was heard meanwhile, so it looks once. A rest that ended with something noted during it
    // gets that one look too
    const back = wake.awaySince !== null && wake.awayUntil === null;
    const rested = wake.restingUntil !== null && !resting;
    if (back || rested) {
      await prisma.brickWake.update({ where: { itemId }, data: { ...(back ? { awayUntil: now } : {}), ...(rested ? { restingUntil: null } : {}) } });
      // With no room for an event there is no look yet: it is owed as what could not be heard (below), and comes when it can listen
      if (back && !arrivedAt && room) {
        await noteCatchUp(itemId, now);
        arrivedAt = now;
      }
    }
    // Whatever waits to be looked at is due, unless it rests
    if (arrivedAt && !resting) await dueWhileWaiting(itemId, now);
  }

  // It cannot hear: the day's paid events are used up, there is no room for one, or the App is switched off. A watch switched
  // off itself owes no look for that, and one signed out has the look after being away. A look that is due covers what came before
  const deaf = on && !lostAt && arrivedAt === null && !(able && room);
  const covered = able && arrivedAt !== null && !resting;
  const unheard = on && (spent || deaf || (wake.unheard && !covered));
  if (unheard !== wake.unheard) await prisma.brickWake.update({ where: { itemId }, data: { unheard } });

  const want = able && room && arrivedAt === null && !spent;
  // Signing in again makes a new account at the provider, and a subscription stays on the one it was made on
  const moved = wake.triggerId !== null && account !== null && wake.accountId !== account.accountId;
  if ((!want || moved) && !(await dropSubscription(itemId, wait))) {
    if (!moved) return 'failed';
    // The old account's could not be ended: that is tried again apart, and does not keep the new account unheard
    await setAside(itemId, wake.accountId!, now);
  }
  if (!want) return able && !room ? 'no_room' : 'idle';

  try {
    const heard = await subscribe(itemId, item.ownerId, wake.event, account!.accountId, { wait, claimed });
    // It hears again: the one look at what it could not hear meanwhile. Not before, so a provider that keeps refusing costs no
    // runs. Only for what was already so on arriving here: an event noted while this call ran is left for its retry
    if (heard === 'listening' && !resting && (wake.unheard || (wake.ending && !claimed)) && (await noteCatchUp(itemId, now, { unheard: true }))) {
      await dueWhileWaiting(itemId, now);
      if (!(await dropSubscription(itemId, wait))) return 'failed';
    }
    return heard;
  } catch (error) {
    console.error('[BrickWake] Could not keep an event subscription; tried again later:', error instanceof Error ? error.message : 'unknown');
    return 'failed';
  }
}

/** Makes the watch's subscription, if it has none or one that was ending. The provider is asked between two short transactions. */
async function subscribe(itemId: string, person: string, event: string, accountId: string, { wait, claimed }: { wait: boolean; claimed: boolean }): Promise<WakeState> {
  const triggers = getAdapter()?.triggers;
  const marked = await whenFree(accountId, wait, async (tx): Promise<{ state: WakeState } | { token: string; again: boolean; search: string | null }> => {
    const current = await tx.brickWake.findUnique({ where: { itemId } });
    if (!current) return { state: 'gone' };
    if (current.triggerId && !current.ending) return { state: 'listening' };
    if (current.arrivedAt) return { state: 'idle' };
    if (!triggers) return { state: 'failed' };
    return { token: await markCall(tx, accountId, 'making', itemId), again: current.ending && !claimed, search: current.search };
  });
  if (!marked) return 'failed';
  if ('state' in marked.value) return marked.value.state;
  const { token, again, search } = marked.value;
  try {
    let made: { triggerId: string; polled: boolean };
    try {
      made = await triggers!.create({ event, person, providerAccountId: accountId, ...(search ? { config: { query: search } } : {}) });
    } catch (error) {
      console.error('[BrickWake] Could not subscribe to an App’s events; tried again later:', error instanceof Error ? error.message : 'unknown');
      await prisma.brickWake.updateMany({ where: { itemId }, data: { unheard: true } });
      return 'failed';
    }
    // Kept to be ended when no watch holds it: left alone when another watch shares it (endSetAside)
    const endLater = (db: Prisma.TransactionClient | typeof prisma) => db.appTriggerRemoval.createMany({ data: [{ triggerId: made.triggerId, accountId, triedAt: new Date(0) }], skipDuplicates: true });
    try {
      return await withAccountLock(accountId, async (tx): Promise<WakeState> => {
        // One that was ending may have been gone for a while: nothing was heard then (unless a run has just been claimed)
        const kept = await tx.brickWake.updateMany({ where: { itemId, search }, data: { triggerId: made.triggerId, accountId, polled: made.polled, ending: false, ...(again ? { unheard: true } : {}) } });
        // The row went with its Brick, or what it looks for changed, while the provider was asked
        if (kept.count === 0) {
          await endLater(tx);
          return (await tx.brickWake.count({ where: { itemId } })) === 0 ? 'gone' : 'failed';
        }
        return 'listening';
      });
    } catch (error) {
      await endLater(prisma).catch((failed) => console.error('[BrickWake] Could not keep a subscription to be ended:', failed instanceof Error ? failed.message : 'unknown'));
      throw error;
    }
  } finally {
    await unmarkCall(prisma, accountId, token);
  }
}

/** A watch is sent nothing while something waits to be looked at: once a run has taken it, it listens again. */
export async function listenAgain(runs: { itemId: string; wake?: unknown }[], now: Date = new Date()): Promise<void> {
  for (const run of runs) {
    if (!run.wake) continue;
    await reconcileWake(run.itemId, now, { claimed: true }).catch((error) => console.error('[BrickWake] Could not put a watch in step:', error instanceof Error ? error.message : 'unknown'));
  }
}

const HOUSEKEEPING_BATCH = 50;
/** A subscription the provider would not make or end is tried again after this long, not on every look. */
const TRY_AGAIN_MS = 10 * 60 * 1000;
/** After this many failed asks a set-aside subscription is told to the team and asked about once a day. */
const SET_ASIDE_TRIES = 5;
const failedAt = new Map<string, number>();
let housekeeping = false;

/** Asks the provider again to end what was set aside, the longest untried first. */
async function endSetAside(now: Date): Promise<void> {
  const triggers = getAdapter()?.triggers;
  if (!triggers) return;
  const before = (ms: number) => ({ lte: new Date(now.getTime() - ms) });
  const due = await prisma.appTriggerRemoval.findMany({
    where: { OR: [{ tries: { lt: SET_ASIDE_TRIES }, triedAt: before(TRY_AGAIN_MS) }, { triedAt: before(DAY) }] },
    orderBy: { triedAt: 'asc' },
    take: HOUSEKEEPING_BATCH,
  });
  for (const { triggerId, accountId } of due) {
    try {
      const marked = await whenFree(accountId, false, async (tx) => {
        // Held by a watch again: ending it is that watch's business now
        if ((await tx.brickWake.count({ where: { triggerId } })) > 0) {
          await tx.appTriggerRemoval.deleteMany({ where: { triggerId } });
          return null;
        }
        await tx.appTriggerRemoval.updateMany({ where: { triggerId }, data: { triedAt: now } });
        return markCall(tx, accountId, 'ending', null);
      });
      if (!marked?.value) continue;
      try {
        await triggers.remove(triggerId);
        await prisma.appTriggerRemoval.deleteMany({ where: { triggerId } });
      } catch (error) {
        const { tries } = await prisma.appTriggerRemoval.update({ where: { triggerId }, data: { tries: { increment: 1 } } });
        // Once for each: the count passes this only one time
        if (tries === SET_ASIDE_TRIES) {
          const status = error instanceof AdapterError ? error.status : undefined;
          Sentry.captureMessage(`An old account's event subscription could not be ended ${tries} times: now tried once a day`, { level: 'error', tags: { area: 'brick-wake' }, extra: { triggerId, status } });
        }
        throw error;
      } finally {
        await unmarkCall(prisma, accountId, marked.value);
      }
    } catch (error) {
      console.error('[BrickWake] Could not end an old account’s subscription; tried again later:', error instanceof Error ? error.message : 'unknown');
    }
  }
}

/**
 * The owners of a paid watch that is listening who have no room for one more event of its kind: an event the provider looks
 * for itself costs more than one it is told of. Another App use can take the last of it, which changes nothing on the watch
 * itself. A failed read names nobody: the next look asks again.
 */
async function listeningWithoutRoom(now: Date): Promise<{ told: string[]; polled: string[] }> {
  try {
    const owners = await prisma.$queryRaw<{ owner_id: string; polled: boolean }[]>(Prisma.sql`
      SELECT DISTINCT i."owner_id", w."polled" FROM "brick_wakes" w
      JOIN "brick_items" i ON i."id" = w."item_id"
      JOIN "bot_mcp_servers" s ON s."id" = w."server_id"
      JOIN "app_connections" c ON c."id" = s."connection_id"
      WHERE w."trigger_id" IS NOT NULL AND w."arrived_at" IS NULL AND i."state" = 'on' AND c."connect_kind" IS DISTINCT FROM 'key'`);
    const of = (polled: boolean) => owners.filter((row) => row.polled === polled).map((row) => row.owner_id);
    return { told: await appUseWithoutRoom(of(false), TRIGGER_EVENT_MICROS, now), polled: await appUseWithoutRoom(of(true), POLLED_EVENT_MICROS, now) };
  } catch (error) {
    console.error('[BrickWake] Could not check who has no room left; tried again later:', error instanceof Error ? error.message : 'unknown');
    return { told: [], polled: [] };
  }
}

const LEFT_OUT_BATCH = 10;

/**
 * Once a day, for a watch on part of what arrives (a search): is there anything the search left out? Counted by ids, free of
 * the person's usage. Only when there is something is the Brick woken to check it.
 */
export async function checkLeftOut(now: Date = new Date()): Promise<void> {
  const dayAgo = new Date(now.getTime() - DAY);
  const due = await prisma.brickWake.findMany({
    where: {
      search: { not: null },
      event: { not: null },
      createdAt: { lte: dayAgo },
      OR: [{ leftOutAt: null }, { leftOutAt: { lte: dayAgo } }],
      item: { state: 'on', bot: { enabled: true, deletedAt: null } },
    },
    orderBy: { itemId: 'asc' },
    take: LEFT_OUT_BATCH,
    include: { item: { select: { ownerId: true, botId: true, timeZone: true } } },
  });
  for (const wake of due) {
    // Claimed by the write itself, so two servers never count the same day twice. A count that fails waits for tomorrow
    const claimed = await prisma.brickWake.updateMany({ where: { itemId: wake.itemId, leftOutAt: wake.leftOutAt }, data: { leftOutAt: now } });
    if (claimed.count === 0 || !allowedDay(wake.days, wake.item.timeZone, now)) continue;
    const { ownerId, botId } = wake.item;
    const all = await countArrivals(ownerId, botId, wake.serverId, null, 1);
    if (!all || all.ids.length === 0) continue;
    const found = await countArrivals(ownerId, botId, wake.serverId, wake.search, 1);
    if (!found) continue;
    const matched = new Set(found.ids);
    const leftOut = all.ids.filter((id) => !matched.has(id)).length;
    if (leftOut === 0) continue;
    await noteCatchUp(wake.itemId, now);
    await prisma.brickWake.updateMany({ where: { itemId: wake.itemId }, data: { leftOut } });
    await reconcileWake(wake.itemId, now);
  }
}

/**
 * Asked with every look for due work: the watches whose subscription no longer matches how things are (paused, finished,
 * signed out, rested, a new sign-in, an App taken off, the App use Limits used up) are put right. Also forgets old event receipts. One at a time.
 */
export async function wakeHousekeeping(now: Date = new Date()): Promise<void> {
  if (housekeeping) return;
  housekeeping = true;
  try {
    await prisma.appEventReceipt.deleteMany({ where: { receivedAt: { lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) } } });
    await prisma.appAccountCall.deleteMany({ where: { startedAt: { lt: freshSince() } } });
    // Apps a super admin has switched off since they were subscribed to: their subscriptions end
    const listened = await prisma.$queryRaw<{ toolkit: string }[]>(Prisma.sql`
      SELECT DISTINCT c."provider_toolkit" AS "toolkit" FROM "brick_wakes" w
      JOIN "bot_mcp_servers" s ON s."id" = w."server_id"
      JOIN "app_connections" c ON c."id" = s."connection_id"
      WHERE w."trigger_id" IS NOT NULL AND c."provider_toolkit" IS NOT NULL`);
    const off: string[] = [];
    for (const { toolkit } of listened) if (!(await resolveOnApp(toolkit))) off.push(toolkit);
    const full = await listeningWithoutRoom(now);
    const out = await prisma.$queryRaw<{ item_id: string }[]>(Prisma.sql`
      SELECT w."item_id" FROM "brick_wakes" w
      JOIN "brick_items" i ON i."id" = w."item_id"
      JOIN "bots" b ON b."id" = i."bot_id"
      LEFT JOIN "bot_mcp_servers" s ON s."id" = w."server_id"
      LEFT JOIN "app_connections" c ON c."id" = s."connection_id"
      WHERE (s."id" IS NULL AND i."state" <> 'done')
        OR w."ending"
        OR (w."trigger_id" IS NOT NULL AND (i."state" <> 'on' OR NOT b."enabled" OR b."deleted_at" IS NOT NULL OR b."owner_id" IS DISTINCT FROM i."owner_id" OR NOT s."enabled"
              OR c."sign_in_lost_at" IS NOT NULL OR c."provider_account_id" IS DISTINCT FROM w."account_id" OR w."arrived_at" IS NOT NULL OR c."provider_toolkit" = ANY(${off}::text[])))
        OR (w."event" IS NOT NULL AND i."state" = 'on' AND i."cadence"->>'type' = 'none' AND b."enabled" AND b."deleted_at" IS NULL AND b."owner_id" = i."owner_id" AND s."enabled"
              AND c."sign_in_lost_at" IS NULL AND c."provider_confirmed_at" IS NOT NULL
              AND ((c."connect_kind" = 'key' AND w."max_per_day" IS NOT NULL)
                OR (w."arrived_at" IS NULL AND (w."trigger_id" IS NULL OR w."resting_until" <= ${now} OR (w."unheard" AND w."resting_until" IS NULL)))
                OR (w."arrived_at" IS NOT NULL AND i."next_due_at" IS NULL AND (w."resting_until" IS NULL OR w."resting_until" <= ${now}))))
        OR (w."event" IS NOT NULL AND i."state" = 'on' AND c."sign_in_lost_at" IS NOT NULL AND (NOT w."away_sign_in" OR w."away_until" IS NOT NULL))
        OR (w."trigger_id" IS NOT NULL AND w."arrived_at" IS NULL AND i."state" = 'on' AND c."connect_kind" IS DISTINCT FROM 'key' AND ((NOT w."polled" AND i."owner_id" = ANY(${full.told}::text[])) OR (w."polled" AND i."owner_id" = ANY(${full.polled}::text[]))))
        OR (i."state" = 'deleted')
      ORDER BY random() LIMIT ${HOUSEKEEPING_BATCH}`);
    for (const { item_id: itemId } of out) {
      if (now.getTime() - (failedAt.get(itemId) ?? -TRY_AGAIN_MS) < TRY_AGAIN_MS) continue;
      try {
        const state = await reconcileWake(itemId, now);
        if (state === 'failed' || state === 'no_room') failedAt.set(itemId, now.getTime());
        else failedAt.delete(itemId);
      } catch (error) {
        failedAt.set(itemId, now.getTime());
        console.error('[BrickWake] Could not put a watch in step:', error instanceof Error ? error.message : 'unknown');
      }
    }
    await endSetAside(now);
    await checkLeftOut(now);
  } finally {
    housekeeping = false;
  }
}
