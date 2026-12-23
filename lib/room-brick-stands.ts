import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { canManageThisBot, type ManageMemo } from '@/lib/bot-permissions';

/**
 * Who may take a room's Brick out, and where its visiting record may stand (lib/room-brick-visit.ts). Kept apart from
 * both visit files so that lib/brick-visit.ts can ask it without the two importing each other.
 */

/** A room bot as these questions need it. */
export const ROOM_BRICK_SELECT = { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true, visitOfBotId: true, enabled: true } as const;

export interface RoomBrick {
  id: string;
  createdById: string | null;
  roomId: string | null;
  ownerId: string | null;
  deletedAt: Date | null;
  visitOfBotId: string | null;
  enabled: boolean;
}

/**
 * Whether this person may take this room Brick out: they manage it now, as for its tools (its own Manage rules included,
 * and having made it is not enough). Asked on every read, so losing that ends what they took out. A guest never does.
 */
export async function mayTakeOut(userId: string, brick: RoomBrick, memo?: ManageMemo): Promise<boolean> {
  if (brick.roomId === null || brick.deletedAt !== null) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, isGuest: true } });
  if (!user || user.isGuest) return false;
  return canManageThisBot(userId, user.email, brick, { creatorPasses: false, memo });
}

/** What a room's Brick takes on a visit and whom it listens to there: its manager's settings (kept on the visiting record). */
export interface VisitSettings {
  /** Its home instructions go too. Off to start: only the text written for the place. */
  homeInstructions: boolean;
  /** `walker`: it follows what the person it walks with tells it. Nobody to start. */
  orders: 'nobody' | 'walker';
}

export function visitSettings(behaviorConfig: unknown): VisitSettings {
  const stored = (behaviorConfig as { visit?: { homeInstructions?: unknown; orders?: unknown } } | null)?.visit;
  return { homeInstructions: stored?.homeInstructions === true, orders: stored?.orders === 'walker' ? 'walker' : 'nobody' };
}

/** What a host is shown and says yes to: the name and look it walks in with, the words written for the place and the two settings. */
export interface VisitContent extends VisitSettings {
  name: string;
  look: string | null;
  text: string;
}

/** A short name for one version of that content, sent with a host's yes so it is never given to words they have not read. */
export function visitVersion(content: VisitContent): string {
  return createHash('sha256').update(JSON.stringify([content.name, content.look, content.text, content.homeInstructions, content.orders])).digest('base64url').slice(0, 16);
}

/** Whether a change brings something a yes did not cover: another name or look, new words, home instructions too, or someone to take orders from. */
export function widensVisit(before: VisitContent, after: VisitContent): boolean {
  return (
    after.name !== before.name ||
    after.look !== before.look ||
    (after.text !== '' && after.text !== before.text) ||
    (after.homeInstructions && !before.homeInstructions) ||
    (after.orders === 'walker' && before.orders !== 'walker')
  );
}

/** Holds the home bot's row, so two things about its visits (a start, a save, a host's answer) take turns. False when it is gone. */
export async function holdHome(tx: Prisma.TransactionClient, homeId: string): Promise<boolean> {
  const held = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "bots" WHERE "id" = ${homeId} FOR UPDATE`);
  return held.length > 0;
}

/** The place as this question needs it (lib/brick-visit.ts `Place`). */
export interface StandingPlace {
  universeId: string;
  room: { world: { id: string } };
}

/**
 * Whether a visiting record may stand in this room, taken out by this person: only in the universe its text was written
 * for, never in its home Brick's own universe (it is at home there, under its own rules), only in a world that said yes,
 * only while the home Brick is on, and only while the person may still take it out.
 */
export async function visitRecordStands(
  record: { id: string; visitOfBotId: string | null; visitUniverseId: string | null },
  userId: string,
  place: StandingPlace,
): Promise<boolean> {
  if (record.visitOfBotId === null || record.visitUniverseId !== place.universeId) return false;
  if ((await prisma.roomVisitPermit.count({ where: { botId: record.id, worldId: place.room.world.id, state: 'yes' } })) === 0) return false;
  const home = await prisma.bot.findUnique({ where: { id: record.visitOfBotId }, select: { ...ROOM_BRICK_SELECT, room: { select: { world: { select: { universeId: true } } } } } });
  if (!home || !home.enabled || home.room?.world.universeId === place.universeId) return false;
  return mayTakeOut(userId, home);
}
