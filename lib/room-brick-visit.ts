import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { canManageBots } from '@/lib/bot-permissions';
import { askToVisit, clearAsks, tellAsker, worldLabel } from '@/lib/room-brick-host';
import { placeOfRoomId, placeOfRoomUrl, visitEndsAfterMs, type Place } from '@/lib/brick-visit';
import { holdHome, mayTakeOut, ROOM_BRICK_SELECT, visitSettings, widensVisit, type VisitSettings } from '@/lib/room-brick-stands';
import { getBrickLimits } from '@/lib/bot-limits';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

/**
 * A room's Brick visits another place.
 *
 * A person who manages a room bot can take it along to another place that takes visiting Bricks. It keeps working at
 * home. What walks with them is its visiting record: a bot row of its own for that home bot and that universe
 * (`visitOfBotId`, `visitUniverseId`), holding the name, the look and only the text written for that place. Memory,
 * files, Apps, a computer and keys are all kept by bot id, so the record has none of the home Brick's, and nothing said
 * on the visit is kept under the home Brick's id. It runs on Universe AI, on the allowance of whoever it answers.
 *
 * The record is nobody's Brick (`ownsBrick` is false for it, so none of a Brick's own routes reach it). Other people
 * there may talk to it nearby by the place's roles, and nothing else: no direct message, call, summon or change.
 * The visit itself is a `brick_visits` row like any other, so it follows its person, ends by itself when they are gone,
 * and one Brick walks with a person at a time.
 *
 * The world visited says yes first (lib/room-brick-host.ts): taking a Brick somewhere that has not only asks. What the
 * Brick takes along and whom it listens to there are its manager's settings (`VisitSettings`).
 */

const lineCount = (text: string | null) => (text ? text.split('\n').filter((line) => line.trim()).length : 0);

export interface RoomBrickVisitStatus {
  /** The person asking took it out. */
  mine: boolean;
  by: string | null;
  /** Null when the person asking may not see where it is. */
  place: string | null;
  /** It stands where the person asking is now: this world said yes to it. False: the visit follows its person but it is not on this map. */
  here: boolean;
}

export interface RoomBrickCard {
  /** The home bot's id: what every route here takes. */
  id: string;
  name: string;
  look: string | null;
  home: { universe: string; room: string };
  /** It lives in the room the person is in. */
  atHome: boolean;
  /** Lines written for this place; 0 means it visits knowing its name only. */
  knows: number;
  settings: VisitSettings;
  /** What the world the person is in has said: null when nothing was asked there yet. */
  permit: 'asked' | 'yes' | 'no' | 'home' | null;
  visit: RoomBrickVisitStatus | null;
}

async function seenSince(now: Date): Promise<Date> {
  return new Date(now.getTime() - (await visitEndsAfterMs()));
}

/** The name of the place a visit is in, only for a person who may see that room: a co-manager is not told of a place closed to them. */
async function placeNameFor(roomId: string | null, userId: string): Promise<string | null> {
  const place = roomId ? await placeOfRoomId(roomId) : null;
  return place && (await mayReadRoomBots(place.room, userId)) ? place.name : null;
}

/** Who has these room bots out right now, by home bot id. A visit whose taker may no longer take it out does not count. */
async function visitsOut(homeIds: string[], userId: string, now: Date, place: Place | null): Promise<Map<string, RoomBrickVisitStatus>> {
  const out = new Map<string, RoomBrickVisitStatus>();
  if (homeIds.length === 0) return out;
  const visits = await prisma.brickVisit.findMany({
    where: { seenAt: { gte: await seenSince(now) }, bot: { visitOfBotId: { in: homeIds } } },
    select: { userId: true, roomId: true, user: { select: { name: true } }, bot: { select: { visitOfBotId: true, visitUniverseId: true, visitPermits: { where: { state: 'yes' }, select: { worldId: true } }, visitOf: { select: ROOM_BRICK_SELECT } } } },
  });
  for (const visit of visits) {
    const home = visit.bot.visitOf;
    if (!home || !(await mayTakeOut(visit.userId, home))) continue;
    const here = !!place && visit.bot.visitUniverseId === place.universeId && visit.bot.visitPermits.some((permit) => permit.worldId === place.room.world.id);
    out.set(home.id, { mine: visit.userId === userId, by: visit.user.name, place: await placeNameFor(visit.roomId, userId), here });
  }
  return out;
}

async function visiblePlace(roomUrl: string | null, userId: string): Promise<Place | null> {
  const place = roomUrl ? await placeOfRoomUrl(roomUrl) : null;
  return place && (await mayReadRoomBots(place.room, userId)) ? place : null;
}

/** The room bots this person may take out, for their Bricks list, with where each one is. */
export async function listRoomBricks(userId: string, roomUrl: string | null, now: Date = new Date()): Promise<{ place: { name: string; takesVisits: boolean } | null; bricks: RoomBrickCard[] }> {
  const place = await visiblePlace(roomUrl, userId);
  // Universes they own or belong to a world of: a super admin is not shown everyone's
  const bots = await prisma.bot.findMany({
    where: { roomId: { not: null }, enabled: true, room: { world: { OR: [{ universe: { ownerId: userId } }, { members: { some: { userId } } }, { universe: { members: { some: { userId } } } }] } } },
    select: { ...ROOM_BRICK_SELECT, name: true, characterTextureId: true, room: { select: { name: true, world: { select: { universeId: true, universe: { select: { name: true } } } } } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const memo = new Map<string, unknown>();
  const mine: typeof bots = [];
  for (const bot of bots) if (await mayTakeOut(userId, bot, memo)) mine.push(bot);
  const [out, records] = await Promise.all([
    visitsOut(mine.map((bot) => bot.id), userId, now, place),
    place
      ? prisma.bot.findMany({
          where: { visitOfBotId: { in: mine.map((bot) => bot.id) }, visitUniverseId: place.universeId },
          select: { visitOfBotId: true, chatInstructions: true, behaviorConfig: true, visitPermits: { where: { worldId: place.room.world.id }, select: { state: true } } },
        })
      : [],
  ]);
  const here = new Map(records.map((record) => [record.visitOfBotId, record]));
  return {
    place: place ? { name: place.name, takesVisits: place.takesVisits } : null,
    bricks: mine.map((bot) => ({
      id: bot.id,
      name: bot.name,
      look: bot.characterTextureId,
      home: { universe: bot.room!.world.universe.name, room: bot.room!.name },
      atHome: bot.room!.world.universeId === place?.universeId,
      knows: lineCount(here.get(bot.id)?.chatInstructions ?? null),
      settings: visitSettings(here.get(bot.id)?.behaviorConfig),
      permit: cardPermit(here.get(bot.id)?.visitPermits[0]?.state),
      visit: out.get(bot.id) ?? null,
    })),
  };
}

/** A withdrawn ask reads as nothing asked. */
const cardPermit = (state: string | undefined): RoomBrickCard['permit'] => (state === 'asked' || state === 'yes' || state === 'no' || state === 'home' ? state : null);

/** Whether this is the home bot's own universe: it visits other places only, so its own Private setting and rules are never stepped around. */
async function isHomeUniverse(roomId: string | null, universeId: string): Promise<boolean> {
  return !!roomId && (await prisma.room.count({ where: { id: roomId, world: { universeId } } })) > 0;
}

/** The home bot, for a person who may take it out; null otherwise, which every caller answers as "not found". */
async function takeable(homeId: string, userId: string) {
  const home = await prisma.bot.findUnique({ where: { id: homeId }, select: { ...ROOM_BRICK_SELECT, name: true, characterTextureId: true } });
  return home && (await mayTakeOut(userId, home)) ? home : null;
}

export type RoomBrickRefusal = { ok: false; reason: 'not_found' | 'off' | 'no_place' | 'not_taken' | 'at_home' | 'out' | 'wait' | 'too_many'; place?: string | null; by?: string | null; retryAt?: Date };

/** The place a room bot is being taken to, the text written for it, and the settings of its visit there. */
export async function readVisitText(homeId: string, userId: string, roomUrl: string): Promise<({ ok: true; place: string; text: string } & VisitSettings) | RoomBrickRefusal> {
  if (!(await takeable(homeId, userId))) return { ok: false, reason: 'not_found' };
  const place = await visiblePlace(roomUrl, userId);
  if (!place) return { ok: false, reason: 'no_place' };
  const record = await prisma.bot.findUnique({ where: { visitOfBotId_visitUniverseId: { visitOfBotId: homeId, visitUniverseId: place.universeId } }, select: { chatInstructions: true, behaviorConfig: true } });
  return { ok: true, place: place.name, text: record?.chatInstructions ?? '', ...visitSettings(record?.behaviorConfig) };
}

/**
 * What "Ask to draft" writes from: the home Brick's instructions and nothing else of home (no memory, files or chats),
 * for someone who may take it out. The visiting record is made here if there is none, so the draft is booked to the one
 * who asked on a Brick that has no owner rules; nothing is written into it. Only the bot server calls this.
 */
export async function visitDraftSource(homeId: string, userId: string, roomUrl: string): Promise<{ ok: true; recordId: string; name: string; place: string; instructions: string } | RoomBrickRefusal> {
  const home = await takeable(homeId, userId);
  if (!home) return { ok: false, reason: 'not_found' };
  const place = await visiblePlace(roomUrl, userId);
  if (!place) return { ok: false, reason: 'no_place' };
  if (!place.takesVisits) return { ok: false, reason: 'not_taken', place: place.name };
  if (await isHomeUniverse(home.roomId, place.universeId)) return { ok: false, reason: 'at_home' };
  const record = await prisma.$transaction(async (tx) => {
    if (!(await holdHome(tx, homeId))) return null;
    const existing = await tx.bot.findUnique({ where: { visitOfBotId_visitUniverseId: { visitOfBotId: homeId, visitUniverseId: place.universeId } }, select: { id: true } });
    return existing ?? writeRecord(tx, home, place, userId);
  });
  if (!record) return { ok: false, reason: 'not_found' };
  const own = await prisma.bot.findUnique({ where: { id: homeId }, select: { chatInstructions: true } });
  return { ok: true, recordId: record.id, name: home.name, place: place.name, instructions: own?.chatInstructions ?? '' };
}

/** Make or refresh the visiting record of this home bot for this universe. The home bot's name and look are copied; nothing else of it is. */
async function writeRecord(
  tx: Prisma.TransactionClient,
  home: { id: string; name: string; characterTextureId: string | null },
  place: Place,
  userId: string,
  written?: { text: string; settings: VisitSettings },
): Promise<{ id: string }> {
  const copied = {
    name: home.name,
    characterTextureId: home.characterTextureId,
    // The row needs a person: the visited universe's owner, whose account going takes the universe and this with it anyway.
    // Never a manager of the home Brick, whose account must not take the shared words and the world's answers with it
    ownerId: place.room.world.universe.ownerId,
    updatedById: userId,
    ...(written ? { chatInstructions: written.text || null, behaviorConfig: { visit: { ...written.settings } } } : {}),
  };
  return tx.bot.upsert({
    where: { visitOfBotId_visitUniverseId: { visitOfBotId: home.id, visitUniverseId: place.universeId } },
    create: { behaviorConfig: {}, ...copied, createdById: userId, visitOfBotId: home.id, visitUniverseId: place.universeId, behaviorType: 'idle', aiProviderRef: UNIVERSE_AI_REF },
    update: copied,
    select: { id: true },
  });
}

/**
 * What it may tell people in this place, and the settings of its visit there (those not named stay). Saving it never takes it
 * anywhere. A world that had said yes is asked again when this brings something that yes did not cover (`asked`), unless the
 * one saving speaks for that world: nothing a host has not seen is said there.
 */
export async function saveVisitText(
  homeId: string,
  userId: string,
  roomUrl: string,
  text: string,
  settings: Partial<VisitSettings> = {},
  now: Date = new Date(),
): Promise<({ ok: true; place: string; text: string; recordId: string; asked: boolean } & VisitSettings) | RoomBrickRefusal> {
  const home = await takeable(homeId, userId);
  if (!home) return { ok: false, reason: 'not_found' };
  const place = await visiblePlace(roomUrl, userId);
  if (!place) return { ok: false, reason: 'no_place' };
  if (!place.takesVisits) return { ok: false, reason: 'not_taken', place: place.name };
  if (await isHomeUniverse(home.roomId, place.universeId)) return { ok: false, reason: 'at_home' };
  const hosts = await canManageBots(userId, place.roomId);
  const words = text.trim();
  const kept = await prisma.$transaction(async (tx) => {
    if (!(await holdHome(tx, homeId))) return null;
    const before = await tx.bot.findUnique({ where: { visitOfBotId_visitUniverseId: { visitOfBotId: homeId, visitUniverseId: place.universeId } }, select: { chatInstructions: true, behaviorConfig: true } });
    const next = { ...visitSettings(before?.behaviorConfig), ...settings };
    const record = await writeRecord(tx, home, place, userId, { text: words, settings: next });
    let again: string[] = [];
    if (before && widensVisit({ text: before.chatInstructions ?? '', ...visitSettings(before.behaviorConfig) }, { text: words, ...next })) {
      const yes = await tx.roomVisitPermit.findMany({ where: { botId: record.id, state: 'yes', ...(hosts ? { worldId: { not: place.room.world.id } } : {}) }, select: { worldId: true } });
      again = yes.map((permit) => permit.worldId);
      if (again.length > 0) await tx.roomVisitPermit.updateMany({ where: { botId: record.id, worldId: { in: again } }, data: { state: 'asked', askedById: userId, askedAt: now, answeredById: null, answeredAt: null } });
    }
    return { next, recordId: record.id, again };
  });
  if (!kept) return { ok: false, reason: 'not_found' };
  for (const worldId of kept.again) {
    const room = await prisma.room.findFirst({ where: { worldId }, select: { id: true }, orderBy: { id: 'asc' } });
    if (room) await askToVisit({ recordId: kept.recordId, worldId, roomId: room.id, askedById: userId, name: home.name, askedAt: now });
  }
  return { ok: true, place: place.name, text: words, recordId: kept.recordId, asked: kept.again.length > 0, ...kept.next };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Take a room bot along, to the room the person is in. Refused when it is not theirs to take (said as not found), is off,
 * the place takes no visiting Bricks, this is its own universe, or someone else has it out ("by" names them): one visit at
 * a time. Whichever Brick walked with the person before goes home.
 *
 * Where the world has not said yes, this only asks it (`state: 'asked'`) and nothing moves. A person who manages Bricks
 * there is the one who would be asked, so for them it is a yes at once. Asking is held to two Limits: after a no, the same
 * Brick waits before it asks that world again (`wait`), and one person sends so many asks in a day (`too_many`).
 */
export async function startRoomBrickVisit(homeId: string, userId: string, roomUrl: string, now: Date = new Date()): Promise<{ ok: true; state: 'visiting' | 'asked'; place: string; recordId: string } | RoomBrickRefusal> {
  const home = await takeable(homeId, userId);
  if (!home) return { ok: false, reason: 'not_found' };
  if (!home.enabled) return { ok: false, reason: 'off' };
  const place = await visiblePlace(roomUrl, userId);
  if (!place) return { ok: false, reason: 'no_place' };
  if (!place.takesVisits) return { ok: false, reason: 'not_taken', place: place.name };
  if (await isHomeUniverse(home.roomId, place.universeId)) return { ok: false, reason: 'at_home' };
  const since = await seenSince(now);
  // Someone else who has it out keeps it. One who may no longer take it out does not count, and their visit is cleared below
  const others = await prisma.brickVisit.findMany({
    where: { userId: { not: userId }, seenAt: { gte: since }, bot: { visitOfBotId: homeId } },
    select: { userId: true, roomId: true, user: { select: { name: true } } },
  });
  const lost: string[] = [];
  for (const other of others) {
    if (await mayTakeOut(other.userId, home)) return { ok: false, reason: 'out', by: other.user.name, place: await placeNameFor(other.roomId, userId) };
    lost.push(other.userId);
  }
  const hosts = await canManageBots(userId, place.roomId);
  const worldId = place.room.world.id;
  const limits = await getBrickLimits();
  const waitMs = limits.visitAskWaitHours * HOUR_MS;
  type Done =
    | { kind: 'visiting'; recordId: string; answered: string | null }
    | { kind: 'asked'; recordId: string; tell: boolean }
    | { kind: 'out' | 'not_found' }
    | { kind: 'wait'; retryAt: Date }
    | { kind: 'too_many' };
  // The same person taking two Bricks at the same moment: one loses the race to add their one visit, and tries once more
  let done: Done;
  for (let attempt = 0; ; attempt++) {
    try {
      done = await prisma.$transaction(async (tx): Promise<Done> => {
        if (!(await holdHome(tx, homeId))) return { kind: 'not_found' };
        // Someone who took it between the look above and this lock keeps it
        const taken = await tx.brickVisit.findFirst({ where: { userId: { notIn: [userId, ...lost] }, seenAt: { gte: since }, bot: { visitOfBotId: homeId } }, select: { userId: true } });
        if (taken) return { kind: 'out' };
        const record = await writeRecord(tx, home, place, userId);
        const key = { botId_worldId: { botId: record.id, worldId } };
        const permit = await tx.roomVisitPermit.findUnique({ where: key, select: { state: true, askedById: true, askedAt: true, answeredAt: true } });
        let answered: string | null = null;
        if (permit?.state !== 'yes') {
          if (!hosts) {
            // One question at a time: asked again while it waits, the host is not told twice
            if (permit?.state === 'asked') return { kind: 'asked', recordId: record.id, tell: false };
            if ((permit?.state === 'no' || permit?.state === 'home') && permit.answeredAt && now.getTime() - permit.answeredAt.getTime() < waitMs) {
              return { kind: 'wait', retryAt: new Date(permit.answeredAt.getTime() + waitMs) };
            }
            // Asked, withdrawn and asked again within the wait: it waits again, quietly
            const quiet = permit?.state === 'gone' && now.getTime() - permit.askedAt.getTime() < waitMs;
            if (!quiet) {
              // The person's asks take turns, so the day's count holds however many are sent at once
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`visit-ask:${userId}`}))`;
              const today = await tx.roomVisitPermit.count({
                where: { askedById: userId, askedAt: { gt: new Date(now.getTime() - DAY_MS) }, OR: [{ answeredById: null }, { answeredById: { not: userId } }], NOT: { botId: record.id, worldId } },
              });
              if (today >= limits.visitAsksPerDay) return { kind: 'too_many' };
            }
            const asked = { state: 'asked', askedById: userId, askedAt: quiet ? permit!.askedAt : now, answeredById: null, answeredAt: null };
            await tx.roomVisitPermit.upsert({ where: key, create: { botId: record.id, worldId, ...asked }, update: asked });
            return { kind: 'asked', recordId: record.id, tell: !quiet };
          }
          answered = permit?.state === 'asked' && permit.askedById !== userId ? permit.askedById : null;
          const yes = { state: 'yes', askedById: userId, answeredById: userId, answeredAt: now };
          await tx.roomVisitPermit.upsert({ where: key, create: { botId: record.id, worldId, askedAt: now, ...yes }, update: yes });
        }
        await tx.brickVisit.deleteMany({ where: { OR: [{ userId }, { bot: { visitOfBotId: homeId } }] } });
        await tx.brickVisit.create({ data: { userId, botId: record.id, roomId: place.roomId, startedAt: now, seenAt: now } });
        return { kind: 'visiting', recordId: record.id, answered };
      });
      break;
    } catch (error) {
      if (attempt >= 2 || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    }
  }
  if (done.kind === 'asked') {
    if (done.tell) await askToVisit({ recordId: done.recordId, worldId, roomId: place.roomId, askedById: userId, name: home.name, askedAt: now });
    return { ok: true, state: 'asked', place: place.name, recordId: done.recordId };
  }
  if (done.kind === 'visiting') {
    // Brought by someone who speaks for the world: that answers any ask that was waiting
    if (hosts) await clearAsks(done.recordId, worldId);
    if (done.answered) await tellAsker(done.answered, done.recordId, worldId, now, `${home.name} can visit ${await worldLabel(worldId)}`, 'Open Bricks there to bring it.');
    return { ok: true, state: 'visiting', place: place.name, recordId: done.recordId };
  }
  if (done.kind === 'wait') return { ok: false, reason: 'wait', place: place.name, retryAt: done.retryAt };
  return { ok: false, reason: done.kind };
}

/** End this room bot's visit. Anyone who may take it out may bring it home, whoever took it. Asked twice, the same. */
export async function endRoomBrickVisit(homeId: string, userId: string): Promise<boolean> {
  if (!(await takeable(homeId, userId))) return false;
  await prisma.brickVisit.deleteMany({ where: { bot: { visitOfBotId: homeId } } });
  return true;
}

/** Take back the ask waiting at the world the person is in, for anyone who may take the Brick out. Asked twice, the same. */
export async function withdrawVisitAsk(homeId: string, userId: string, roomUrl: string, now: Date = new Date()): Promise<boolean> {
  if (!(await takeable(homeId, userId))) return false;
  const place = await visiblePlace(roomUrl, userId);
  if (!place) return false;
  const worldId = place.room.world.id;
  const record = await prisma.bot.findUnique({ where: { visitOfBotId_visitUniverseId: { visitOfBotId: homeId, visitUniverseId: place.universeId } }, select: { id: true } });
  if (!record) return true;
  await prisma.$transaction(async (tx) => {
    if (!(await holdHome(tx, homeId))) return;
    // It still counts as an ask sent (`answeredById` stays empty), so taking it back is no way round the day's Limit
    await tx.roomVisitPermit.updateMany({ where: { botId: record.id, worldId, state: 'asked' }, data: { state: 'gone', answeredById: null, answeredAt: now } });
  });
  await clearAsks(record.id, worldId);
  return true;
}
