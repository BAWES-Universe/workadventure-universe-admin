import { prisma } from '@/lib/db';
import { canManageBots } from '@/lib/bot-permissions';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { placeOfRoomUrl, visitEndsAfterMs, type Place } from '@/lib/brick-visit';
import { addNotice, clearNoticesEverywhere, reopenNotices } from '@/lib/notices';
import { holdHome, mayTakeOut, ROOM_BRICK_SELECT, visitSettings, visitVersion, type VisitContent, type VisitSettings } from '@/lib/room-brick-stands';

/**
 * The visited side of a room's Brick visiting another place (lib/room-brick-visit.ts). A world says yes before such a
 * Brick stands in it, and can send it home at any time. Who speaks for a world: whoever manages Bricks in the room
 * (`MANAGE_BOTS`, set by the roles there, the universe's owner included): they already decide which Bricks stand in it.
 */

const NOTICE_KIND = 'room-visit';
/** Members with a role who are looked at when telling a world's hosts: far more than a world's managers. */
const HOST_CANDIDATES = 200;

/** Where one Brick's asks to one world are kept among a person's notices. */
const asksOf = (recordId: string, worldId: string) => `ask:${recordId}:${worldId}:`;

/** The people who may be told: the universe's owner and those with a role there, who manage Bricks in this room. */
async function hostsOf(roomId: string): Promise<string[]> {
  const room = await prisma.room.findUnique({ where: { id: roomId }, select: { worldId: true, world: { select: { universeId: true, universe: { select: { ownerId: true } } } } } });
  if (!room) return [];
  const [tagged, roled] = await Promise.all([
    prisma.worldMember.findMany({ where: { worldId: room.worldId, NOT: { tags: { isEmpty: true } } }, select: { userId: true }, orderBy: { userId: 'asc' }, take: HOST_CANDIDATES }),
    prisma.universeMember.findMany({ where: { universeId: room.world.universeId, roles: { some: {} } }, select: { userId: true }, orderBy: { userId: 'asc' }, take: HOST_CANDIDATES }),
  ]);
  const ids = [...new Set([room.world.universe.ownerId, ...tagged.map((member) => member.userId), ...roled.map((member) => member.userId)])];
  const hosts = await Promise.all(ids.map((id) => canManageBots(id, roomId)));
  return ids.filter((_, at) => hosts[at]);
}

/** How a place is named in asks and notices: the world, since the yes is the world's, with its universe. */
export async function worldLabel(worldId: string): Promise<string> {
  const world = await prisma.world.findUnique({ where: { id: worldId }, select: { name: true, universe: { select: { name: true } } } });
  if (!world) return '';
  return world.name === world.universe.name ? world.name : `${world.name} (${world.universe.name})`;
}

/**
 * Tell the hosts that a Brick asks to visit. Best effort: the question is also in their Bricks list. `askedAt` names the
 * ask: given again (taken back, then asked again the same day), the notice each host already has waits once more and no
 * second one is sent.
 */
export async function askToVisit(ask: { recordId: string; worldId: string; roomId: string; askedById: string; name: string; askedAt: Date }): Promise<void> {
  const [asker, ids, label] = await Promise.all([prisma.user.findUnique({ where: { id: ask.askedById }, select: { name: true } }), hostsOf(ask.roomId), worldLabel(ask.worldId)]);
  const dedupeKey = `${asksOf(ask.recordId, ask.worldId)}${ask.askedAt.getTime()}`;
  const title = `${ask.name} asks to visit ${label}`;
  const body = `${asker?.name?.trim() || 'Someone'} would like to bring ${ask.name}. Open Bricks in that world to say yes or no.`;
  await reopenNotices(NOTICE_KIND, dedupeKey, ids, { title, body }).catch(() => undefined);
  await Promise.all(ids.map((userId) => addNotice({ userId, kind: NOTICE_KIND, dedupeKey, title, body }).catch(() => false)));
}

/** The ask to this world is settled: it stops waiting for everyone who was told, hosts who have since left included. */
export async function clearAsks(recordId: string, worldId: string): Promise<void> {
  await clearNoticesEverywhere(NOTICE_KIND, asksOf(recordId, worldId)).catch(() => undefined);
}

/** Tell the one who asked how it ended. Best effort: their Bricks list says it too. */
export async function tellAsker(to: string, recordId: string, worldId: string, at: Date, title: string, body: string): Promise<void> {
  await addNotice({ userId: to, kind: NOTICE_KIND, dedupeKey: `answer:${recordId}:${worldId}:${at.getTime()}`, title, body }).catch(() => false);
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
  /** Which version of the two this is: sent back with a yes. */
  version: string;
}

export interface Hosting {
  asks: HostedBrick[];
  /** Room Bricks of other places that are here now. */
  visitors: HostedBrick[];
  /** Those this world said yes to that are not here now: they can come again until the yes is taken back. */
  allowed: HostedBrick[];
}

const HOSTED_SELECT = {
  id: true,
  name: true,
  characterTextureId: true,
  chatInstructions: true,
  behaviorConfig: true,
  visitOf: { select: { ...ROOM_BRICK_SELECT, room: { select: { world: { select: { universe: { select: { name: true } } } } } } } },
} as const;

type HostedRow = { id: string; name: string; characterTextureId: string | null; chatInstructions: string | null; behaviorConfig: unknown; visitOf: { room: { world: { universe: { name: string } } } | null } | null };

/** What a host is shown of a visiting record, as the content a yes is given to. */
export const contentOf = (bot: { name: string; characterTextureId: string | null; chatInstructions: string | null; behaviorConfig: unknown }): VisitContent => ({
  name: bot.name,
  look: bot.characterTextureId,
  text: bot.chatInstructions ?? '',
  ...visitSettings(bot.behaviorConfig),
});

const hosted = (bot: HostedRow, by: string | null): HostedBrick => {
  const text = bot.chatInstructions ?? '';
  const settings = visitSettings(bot.behaviorConfig);
  return {
    id: bot.id,
    name: bot.name,
    look: bot.characterTextureId,
    from: bot.visitOf?.room?.world.universe.name ?? '',
    by,
    text,
    settings,
    version: visitVersion(contentOf(bot)),
  };
};

/** What waits for this person's answer in the world they are in, and who may visit it or is. Null for anyone who is not a host there. */
export async function listHosting(userId: string, roomUrl: string | null, now: Date = new Date()): Promise<Hosting | null> {
  const place = await hostedPlace(userId, roomUrl);
  if (!place) return null;
  const worldId = place.room.world.id;
  const since = new Date(now.getTime() - (await visitEndsAfterMs()));
  const [permits, visits] = await Promise.all([
    prisma.roomVisitPermit.findMany({ where: { worldId, state: { in: ['asked', 'yes'] } }, orderBy: [{ askedAt: 'asc' }, { botId: 'asc' }], select: { state: true, askedById: true, askedBy: { select: { name: true } }, bot: { select: HOSTED_SELECT } } }),
    prisma.brickVisit.findMany({
      where: { seenAt: { gte: since }, roomId: { not: null }, room: { worldId }, bot: { visitOfBotId: { not: null }, visitPermits: { some: { worldId, state: 'yes' } } } },
      select: { user: { select: { name: true } }, bot: { select: HOSTED_SELECT } },
    }),
  ]);
  // An ask does not outlive the asker's say over the Brick, or the Brick being on
  const asks: typeof permits = [];
  for (const permit of permits) {
    const home = permit.bot.visitOf;
    if (permit.state === 'asked' && permit.askedById && home?.enabled && (await mayTakeOut(permit.askedById, home))) asks.push(permit);
  }
  const here = new Set(visits.map((visit) => visit.bot.id));
  return {
    asks: asks.map((ask) => hosted(ask.bot, ask.askedBy?.name ?? null)),
    visitors: visits.map((visit) => hosted(visit.bot, visit.user.name)),
    allowed: permits.filter((permit) => permit.state === 'yes' && !here.has(permit.bot.id)).map((permit) => hosted(permit.bot, permit.askedBy?.name ?? null)),
  };
}

/** `changed`: what is being answered is not what the host was shown (new words or settings, withdrawn, or already answered the other way). */
export type AnswerOutcome = 'ok' | 'not_found' | 'changed';

/**
 * A host's answer for the world they are in: yes lets it in, and only for the version they were shown; no turns an ask down,
 * or sends a visitor home and takes the yes back, so it has to ask again. A yes answers only a waiting ask: it never undoes
 * another host's no. `not_found` when the person is not a host there or nothing was asked of that world. Asked twice, the same.
 */
export async function answerVisit(userId: string, recordId: string, roomUrl: string, yes: boolean, version: string | null = null, now: Date = new Date()): Promise<AnswerOutcome> {
  const place = await hostedPlace(userId, roomUrl);
  if (!place) return 'not_found';
  const worldId = place.room.world.id;
  const key = { botId_worldId: { botId: recordId, worldId } };
  const before = await prisma.roomVisitPermit.findUnique({ where: key, select: { state: true, askedById: true, bot: { select: { visitOfBotId: true, visitOf: { select: ROOM_BRICK_SELECT } } } } });
  const home = before?.bot.visitOf;
  if (!before || !home) return 'not_found';
  // Asked by someone who has since lost their say over it: there is no ask any more
  if (yes && before.state === 'asked' && !(before.askedById && home.enabled && (await mayTakeOut(before.askedById, home)))) return 'changed';
  const done = await prisma.$transaction(async (tx) => {
    if (!(await holdHome(tx, home.id))) return 'not_found' as const;
    const permit = await tx.roomVisitPermit.findUnique({ where: key, select: { state: true, askedById: true, bot: { select: { name: true, characterTextureId: true, chatInstructions: true, behaviorConfig: true } } } });
    if (!permit) return 'not_found' as const;
    if (yes) {
      if (permit.state === 'yes') return 'ok' as const;
      if (permit.state !== 'asked' || version !== visitVersion(contentOf(permit.bot))) return 'changed' as const;
      await tx.roomVisitPermit.update({ where: key, data: { state: 'yes', answeredById: userId, answeredAt: now } });
      return { was: 'asked', gone: false, askedById: permit.askedById, name: permit.bot.name };
    }
    if (permit.state === 'no' || permit.state === 'home') return 'ok' as const;
    if (permit.state === 'gone') return 'changed' as const;
    await tx.roomVisitPermit.update({ where: key, data: { state: permit.state === 'yes' ? 'home' : 'no', answeredById: userId, answeredAt: now } });
    const removed = await tx.brickVisit.deleteMany({ where: { botId: recordId, room: { worldId } } });
    return { was: permit.state, gone: removed.count > 0, askedById: permit.askedById, name: permit.bot.name };
  });
  if (typeof done === 'string') return done;
  // The question is answered: it stops waiting for every other host
  await clearAsks(recordId, worldId);
  if (done.askedById && done.askedById !== userId) {
    const label = await worldLabel(worldId);
    const title = yes
      ? `${done.name} can visit ${label}`
      : done.was !== 'yes'
        ? `${label} said no to ${done.name}`
        : done.gone
          ? `${done.name} was sent home from ${label}`
          : `${done.name} can no longer visit ${label}`;
    await tellAsker(done.askedById, recordId, worldId, now, title, yes ? 'Open Bricks there to bring it.' : 'You can ask again later, from there.');
  }
  return 'ok';
}
