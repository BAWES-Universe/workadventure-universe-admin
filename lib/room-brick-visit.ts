import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { placeOfRoomId, placeOfRoomUrl, visitEndsAfterMs, type Place } from '@/lib/brick-visit';
import { mayTakeOut, ROOM_BRICK_SELECT } from '@/lib/room-brick-stands';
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
 */

const lineCount = (text: string | null) => (text ? text.split('\n').filter((line) => line.trim()).length : 0);

export interface RoomBrickVisitStatus {
  /** The person asking took it out. */
  mine: boolean;
  by: string | null;
  /** Null when the person asking may not see where it is. */
  place: string | null;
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
async function visitsOut(homeIds: string[], userId: string, now: Date): Promise<Map<string, RoomBrickVisitStatus>> {
  const out = new Map<string, RoomBrickVisitStatus>();
  if (homeIds.length === 0) return out;
  const visits = await prisma.brickVisit.findMany({
    where: { seenAt: { gte: await seenSince(now) }, bot: { visitOfBotId: { in: homeIds } } },
    select: { userId: true, roomId: true, user: { select: { name: true } }, bot: { select: { visitOfBotId: true, visitOf: { select: ROOM_BRICK_SELECT } } } },
  });
  for (const visit of visits) {
    const home = visit.bot.visitOf;
    if (!home || !(await mayTakeOut(visit.userId, home))) continue;
    out.set(home.id, { mine: visit.userId === userId, by: visit.user.name, place: await placeNameFor(visit.roomId, userId) });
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
    where: { roomId: { not: null }, enabled: true, room: { world: { OR: [{ universe: { ownerId: userId } }, { members: { some: { userId } } }] } } },
    select: { ...ROOM_BRICK_SELECT, name: true, characterTextureId: true, room: { select: { name: true, world: { select: { universeId: true, universe: { select: { name: true } } } } } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const memo = new Map<string, unknown>();
  const mine: typeof bots = [];
  for (const bot of bots) if (await mayTakeOut(userId, bot, memo)) mine.push(bot);
  const [out, records] = await Promise.all([
    visitsOut(mine.map((bot) => bot.id), userId, now),
    place ? prisma.bot.findMany({ where: { visitOfBotId: { in: mine.map((bot) => bot.id) }, visitUniverseId: place.universeId }, select: { visitOfBotId: true, chatInstructions: true } }) : [],
  ]);
  const lines = new Map(records.map((record) => [record.visitOfBotId, lineCount(record.chatInstructions)]));
  return {
    place: place ? { name: place.name, takesVisits: place.takesVisits } : null,
    bricks: mine.map((bot) => ({
      id: bot.id,
      name: bot.name,
      look: bot.characterTextureId,
      home: { universe: bot.room!.world.universe.name, room: bot.room!.name },
      atHome: bot.room!.world.universeId === place?.universeId,
      knows: lines.get(bot.id) ?? 0,
      visit: out.get(bot.id) ?? null,
    })),
  };
}

/** Whether this is the home bot's own universe: it visits other places only, so its own Private setting and rules are never stepped around. */
async function isHomeUniverse(roomId: string | null, universeId: string): Promise<boolean> {
  return !!roomId && (await prisma.room.count({ where: { id: roomId, world: { universeId } } })) > 0;
}

/** The home bot, for a person who may take it out; null otherwise, which every caller answers as "not found". */
async function takeable(homeId: string, userId: string) {
  const home = await prisma.bot.findUnique({ where: { id: homeId }, select: { ...ROOM_BRICK_SELECT, name: true, characterTextureId: true } });
  return home && (await mayTakeOut(userId, home)) ? home : null;
}

export type RoomBrickRefusal = { ok: false; reason: 'not_found' | 'off' | 'no_place' | 'not_taken' | 'at_home' | 'out'; place?: string | null; by?: string | null };

/** The place a room bot is being taken to, and the text written for it. */
export async function readVisitText(homeId: string, userId: string, roomUrl: string): Promise<{ ok: true; place: string; text: string } | RoomBrickRefusal> {
  if (!(await takeable(homeId, userId))) return { ok: false, reason: 'not_found' };
  const place = await visiblePlace(roomUrl, userId);
  if (!place) return { ok: false, reason: 'no_place' };
  const record = await prisma.bot.findUnique({ where: { visitOfBotId_visitUniverseId: { visitOfBotId: homeId, visitUniverseId: place.universeId } }, select: { chatInstructions: true } });
  return { ok: true, place: place.name, text: record?.chatInstructions ?? '' };
}

/** Make or refresh the visiting record of this home bot for this universe. The home bot's name and look are copied; nothing else of it is. */
async function writeRecord(
  tx: Prisma.TransactionClient,
  home: { id: string; name: string; characterTextureId: string | null },
  universeId: string,
  userId: string,
  text?: string,
): Promise<{ id: string }> {
  const copied = { name: home.name, characterTextureId: home.characterTextureId, ownerId: userId, updatedById: userId, ...(text === undefined ? {} : { chatInstructions: text || null }) };
  return tx.bot.upsert({
    where: { visitOfBotId_visitUniverseId: { visitOfBotId: home.id, visitUniverseId: universeId } },
    create: { ...copied, createdById: userId, visitOfBotId: home.id, visitUniverseId: universeId, behaviorType: 'idle', behaviorConfig: {}, aiProviderRef: UNIVERSE_AI_REF },
    update: copied,
    select: { id: true },
  });
}

/** Holds the home bot's row, so two requests about its visits take turns. False when it is gone. */
async function holdHome(tx: Prisma.TransactionClient, homeId: string): Promise<boolean> {
  const held = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "bots" WHERE "id" = ${homeId} FOR UPDATE`);
  return held.length > 0;
}

/** What it may tell people in this place. Saving it never takes it anywhere. */
export async function saveVisitText(homeId: string, userId: string, roomUrl: string, text: string): Promise<{ ok: true; place: string; text: string } | RoomBrickRefusal> {
  const home = await takeable(homeId, userId);
  if (!home) return { ok: false, reason: 'not_found' };
  const place = await visiblePlace(roomUrl, userId);
  if (!place) return { ok: false, reason: 'no_place' };
  if (await isHomeUniverse(home.roomId, place.universeId)) return { ok: false, reason: 'at_home' };
  const written = await prisma.$transaction(async (tx) => {
    if (!(await holdHome(tx, homeId))) return false;
    await writeRecord(tx, home, place.universeId, userId, text.trim());
    return true;
  });
  return written ? { ok: true, place: place.name, text: text.trim() } : { ok: false, reason: 'not_found' };
}

/**
 * Take a room bot along, to the room the person is in. Refused when it is not theirs to take (said as not found), is off,
 * the place takes no visiting Bricks, this is its own room, or someone else has it out ("by" names them): one visit at a
 * time. Whichever Brick walked with the person before goes home.
 */
export async function startRoomBrickVisit(homeId: string, userId: string, roomUrl: string, now: Date = new Date()): Promise<{ ok: true; place: string } | RoomBrickRefusal> {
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
  // The same person taking two Bricks at the same moment: one loses the race to add their one visit, and tries once more
  let done: 'ok' | 'out' | 'not_found';
  for (let attempt = 0; ; attempt++) {
    try {
      done = await prisma.$transaction(async (tx) => {
        if (!(await holdHome(tx, homeId))) return 'not_found' as const;
        // Someone who took it between the look above and this lock keeps it
        const taken = await tx.brickVisit.findFirst({ where: { userId: { notIn: [userId, ...lost] }, seenAt: { gte: since }, bot: { visitOfBotId: homeId } }, select: { userId: true } });
        if (taken) return 'out' as const;
        const record = await writeRecord(tx, home, place.universeId, userId);
        await tx.brickVisit.deleteMany({ where: { OR: [{ userId }, { bot: { visitOfBotId: homeId } }] } });
        await tx.brickVisit.create({ data: { userId, botId: record.id, roomId: place.roomId, startedAt: now, seenAt: now } });
        return 'ok' as const;
      });
      break;
    } catch (error) {
      if (attempt >= 2 || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    }
  }
  return done === 'ok' ? { ok: true, place: place.name } : { ok: false, reason: done };
}

/** End this room bot's visit. Anyone who may take it out may bring it home, whoever took it. Asked twice, the same. */
export async function endRoomBrickVisit(homeId: string, userId: string): Promise<boolean> {
  if (!(await takeable(homeId, userId))) return false;
  await prisma.brickVisit.deleteMany({ where: { bot: { visitOfBotId: homeId } } });
  return true;
}
