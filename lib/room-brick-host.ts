import { prisma } from '@/lib/db';
import { canManageBots } from '@/lib/bot-permissions';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { placeOfRoomUrl, visitEndsAfterMs, type Place } from '@/lib/brick-visit';
import { addNotice, clearNotices } from '@/lib/notices';
import { visitSettings, type VisitSettings } from '@/lib/room-brick-stands';

/**
 * The visited side of a room's Brick visiting another place (lib/room-brick-visit.ts). A world says yes before such a
 * Brick stands in it, and can send it home at any time. Who speaks for a world: whoever manages Bricks in the room
 * (`MANAGE_BOTS`, set by the roles there, the universe's owner included): they already decide which Bricks stand in it.
 */

const NOTICE_KIND = 'room-visit';
/** Members with a role in one world who are looked at when telling its hosts: far more than a world's managers. */
const HOST_CANDIDATES = 200;

async function hostsOf(roomId: string): Promise<{ worldId: string; ids: string[] } | null> {
  const room = await prisma.room.findUnique({ where: { id: roomId }, select: { worldId: true, world: { select: { universe: { select: { ownerId: true } } } } } });
  if (!room) return null;
  const members = await prisma.worldMember.findMany({ where: { worldId: room.worldId, NOT: { tags: { isEmpty: true } } }, select: { userId: true }, take: HOST_CANDIDATES });
  const ids = [...new Set([room.world.universe.ownerId, ...members.map((member) => member.userId)])];
  const hosts = await Promise.all(ids.map((id) => canManageBots(id, roomId)));
  return { worldId: room.worldId, ids: ids.filter((_, at) => hosts[at]) };
}

/** Tell the hosts that a Brick asks to visit. Best effort: the question is also in their Bricks list. */
export async function askToVisit(ask: { recordId: string; roomId: string; askedById: string; name: string; askedAt: Date }): Promise<void> {
  const [asker, room] = await Promise.all([prisma.user.findUnique({ where: { id: ask.askedById }, select: { name: true } }), hostsOf(ask.roomId)]);
  if (!room) return;
  await Promise.all(
    room.ids.map((userId) =>
      addNotice({
        userId,
        kind: NOTICE_KIND,
        dedupeKey: `ask:${ask.recordId}:${room.worldId}:${ask.askedAt.getTime()}`,
        title: `${ask.name} asks to visit`,
        body: `${asker?.name?.trim() || 'Someone'} would like to bring ${ask.name}. Open Bricks in that room to say yes or no.`,
      }).catch(() => false),
    ),
  );
}

async function hostedPlace(userId: string, roomUrl: string | null): Promise<Place | null> {
  const place = roomUrl ? await placeOfRoomUrl(roomUrl) : null;
  if (!place || !(await mayReadRoomBots(place.room, userId))) return null;
  return (await canManageBots(userId, place.roomId)) ? place : null;
}

export interface HostedBrick {
  /** The visiting record's id: what the answer route takes. */
  id: string;
  name: string;
  look: string | null;
  /** The universe it comes from. */
  from: string;
  /** Who asked, or whom it walks with. */
  by: string | null;
  /** What it was given to tell people here, and what else its manager let it bring. */
  text: string;
  settings: VisitSettings;
}

export interface Hosting {
  asks: HostedBrick[];
  /** Room Bricks of other places that are here now. */
  visitors: HostedBrick[];
}

const HOSTED_SELECT = {
  id: true,
  name: true,
  characterTextureId: true,
  chatInstructions: true,
  behaviorConfig: true,
  visitOf: { select: { room: { select: { world: { select: { universe: { select: { name: true } } } } } } } },
} as const;

type HostedRow = { id: string; name: string; characterTextureId: string | null; chatInstructions: string | null; behaviorConfig: unknown; visitOf: { room: { world: { universe: { name: string } } } | null } | null };

const hosted = (bot: HostedRow, by: string | null): HostedBrick => ({
  id: bot.id,
  name: bot.name,
  look: bot.characterTextureId,
  from: bot.visitOf?.room?.world.universe.name ?? '',
  by,
  text: bot.chatInstructions ?? '',
  settings: visitSettings(bot.behaviorConfig),
});

/** What waits for this person's answer in the world they are in, and who is visiting it. Null for anyone who is not a host there. */
export async function listHosting(userId: string, roomUrl: string | null, now: Date = new Date()): Promise<Hosting | null> {
  const place = await hostedPlace(userId, roomUrl);
  if (!place) return null;
  const worldId = place.room.world.id;
  const since = new Date(now.getTime() - (await visitEndsAfterMs()));
  const [asks, visits] = await Promise.all([
    prisma.roomVisitPermit.findMany({ where: { worldId, state: 'asked' }, orderBy: { askedAt: 'asc' }, select: { askedBy: { select: { name: true } }, bot: { select: HOSTED_SELECT } } }),
    prisma.brickVisit.findMany({
      where: { seenAt: { gte: since }, roomId: { not: null }, room: { worldId }, bot: { visitOfBotId: { not: null }, visitPermits: { some: { worldId, state: 'yes' } } } },
      select: { user: { select: { name: true } }, bot: { select: HOSTED_SELECT } },
    }),
  ]);
  return { asks: asks.map((ask) => hosted(ask.bot, ask.askedBy?.name ?? null)), visitors: visits.map((visit) => hosted(visit.bot, visit.user.name)) };
}

/**
 * A host's answer for the world they are in: yes lets it in; no turns an ask down, or sends a visitor home and takes the
 * yes back, so it has to ask again. False when the person is not a host there or nothing was asked of that world (the
 * route says "not found" for both). Asked twice, the same.
 */
export async function answerVisit(userId: string, recordId: string, roomUrl: string, yes: boolean, now: Date = new Date()): Promise<boolean> {
  const place = await hostedPlace(userId, roomUrl);
  if (!place) return false;
  const worldId = place.room.world.id;
  const permit = await prisma.roomVisitPermit.findUnique({ where: { botId_worldId: { botId: recordId, worldId } }, select: { state: true, askedById: true, bot: { select: { name: true } } } });
  if (!permit) return false;
  if (yes ? permit.state === 'yes' : permit.state === 'no' || permit.state === 'home') return true;
  // Turned down, or sent home after a yes: the one who asked is told which
  const sentHome = !yes && permit.state === 'yes';
  const state = yes ? 'yes' : sentHome ? 'home' : 'no';
  await prisma.$transaction([
    prisma.roomVisitPermit.update({ where: { botId_worldId: { botId: recordId, worldId } }, data: { state, answeredById: userId, answeredAt: now } }),
    ...(yes ? [] : [prisma.brickVisit.deleteMany({ where: { botId: recordId, room: { worldId } } })]),
  ]);
  if (permit.askedById && permit.askedById !== userId) {
    const title = yes ? `${permit.bot.name} can visit ${place.name}` : sentHome ? `${permit.bot.name} was sent home from ${place.name}` : `${place.name} said no to ${permit.bot.name}`;
    await addNotice({
      userId: permit.askedById,
      kind: NOTICE_KIND,
      dedupeKey: `answer:${recordId}:${worldId}:${now.getTime()}`,
      title,
      body: yes ? 'Open Bricks there to bring it.' : 'You can ask again from there.',
    }).catch(() => false);
  }
  // The question is answered: it stops waiting for every other host
  await Promise.all(((await hostsOf(place.roomId))?.ids ?? []).map((id) => clearNotices(id, NOTICE_KIND, `ask:${recordId}:${worldId}:`).catch(() => undefined)));
  return true;
}
