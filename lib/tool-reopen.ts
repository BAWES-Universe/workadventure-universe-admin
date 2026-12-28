import { z } from 'zod';
import { paysOrDeletes } from '@/lib/app-actions/tap';
import { lockGrant } from '@/lib/app-actions/grant';
import { BotActionError, readRequest } from '@/lib/bot-actions';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { prisma } from '@/lib/db';
import type { Heading } from '@/lib/mcp-tool-policy';
import { findUserByIdentifier } from '@/lib/user-identifier';

/**
 * A confirmed action whose server changes it (design 28 Dec 2026). When only its wording changed (the same `does` fingerprint:
 * inputs, labels, address) and the new words put it under no stricter heading and no tap, what was confirmed stays. Otherwise it goes
 * back to waiting, as before, and where visitors of a room used it the person who opened it is asked to open it again.
 */

export interface ToolBefore {
  name: string;
  description: string | null;
  heading: string | null;
  suggestedHeading: string | null;
  suggestionSource: string | null;
  confirmedAt: Date | null;
  confirmedById: string | null;
  doesFingerprint: string | null;
}

export interface ToolNow {
  name: string;
  description?: string | null;
  does?: string;
  inputs?: { name: string; label: string }[];
  suggestedHeading?: Heading | null;
  suggestionSource?: string | null;
}

/** From the least to the most that can go wrong. */
const ORDER: readonly Heading[] = ['looksUp', 'makesNew', 'changesThings', 'deletesOrSends'];
const rank = (heading: string): number => ORDER.indexOf(heading as Heading);
export const stricterOf = (a: Heading, b: Heading): Heading => (rank(a) >= rank(b) ? a : b);

const paysBy = (name: string, description: string | null | undefined, suggested: string | null | undefined, source: string | null | undefined): boolean =>
  paysOrDeletes({ name, description, destructive: source === 'server' && suggested === 'deletesOrSends', readOnly: source === 'server' && suggested === 'looksUp' });

export function onlyReworded(before: ToolBefore, now: ToolNow): boolean {
  if (!before.confirmedById || !before.confirmedAt || !before.heading) return false;
  if (!now.does || before.doesFingerprint !== now.does) return false;
  // The heading is worked out again from the new words; with nothing to go by it is not taken to be the same
  if (!now.suggestedHeading) return false;
  if (rank(now.suggestedHeading) > rank(before.heading) && rank(now.suggestedHeading) > rank(before.suggestedHeading ?? before.heading)) return false;
  return !paysBy(now.name, now.description, now.suggestedHeading, now.suggestionSource) || paysBy(before.name, before.description, before.suggestedHeading, before.suggestionSource);
}

/** One line saying what is different now, for the card. */
export function changedLine(before: { description: string | null; inputNames: string[] }, now: ToolNow): string {
  const added = before.inputNames.length > 0 ? (now.inputs ?? []).filter((input) => !before.inputNames.includes(input.name)) : [];
  if (added.length > 0) return `Now also asks for: ${added.map((input) => input.label).join(', ')}`.slice(0, 300);
  const words = (now.description ?? '').replace(/\s+/g, ' ').trim();
  return words && words !== (before.description ?? '').replace(/\s+/g, ' ').trim() ? `Now says: ${words}`.slice(0, 300) : 'It now works differently';
}

/** The action that carries "Open it again". Never a tool of a server: only a request in a `reopen:` conversation is one. */
export const REOPEN_TOOL = 'universe.reopen';
export const REOPEN_KEY = 'reopen:';

/** One closed action as the card shows it: opening confirms exactly this version, under this heading. */
export interface ReopenAction {
  id: string;
  fingerprint: string;
  heading: Heading;
  title: string;
  line: string;
}

export interface Reopen {
  /** Who is asked, as the chat knows them. */
  personKey: string;
  matrixUserId: string;
  appName: string;
  place: string;
  actions: ReopenAction[];
}

/**
 * Who opens it again: whoever opened it last, while they still manage the Brick; else its maker, else the universe's owner.
 * Null when none of them can be reached in chat.
 */
export async function openerOf(botId: string, confirmers: readonly string[]): Promise<{ personKey: string; matrixUserId: string; place: string } | null> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { id: true, roomId: true, ownerId: true, createdById: true, deletedAt: true, room: { select: { name: true, world: { select: { universe: { select: { ownerId: true } } } } } } },
  });
  if (!bot?.room || bot.deletedAt) return null;
  for (const id of [...confirmers, bot.createdById, bot.room.world.universe.ownerId]) {
    if (!id) continue;
    const user = await prisma.user.findUnique({ where: { id }, select: { uuid: true, email: true, matrixChatId: true } });
    if (user?.matrixChatId && (await canManageBotMcpServers(id, user.email, bot))) return { personKey: user.uuid, matrixUserId: user.matrixChatId, place: bot.room.name };
  }
  return null;
}

const reopenArguments = z.object({
  actions: z.array(z.object({ id: z.string().min(1).max(100), fingerprint: z.string().min(1).max(128), heading: z.enum(['looksUp', 'makesNew', 'changesThings', 'deletesOrSends']) })).min(1).max(500),
});

/**
 * "Open it again" was tapped and the request claimed: confirm each action it showed, as the version it showed. One that changed
 * since stays closed. The person must still manage the Brick.
 */
export async function reopenTools(botId: string, requestId: string): Promise<{ opened: number; stayed: number }> {
  const request = await readRequest(botId, requestId);
  const serverId = request.connectionRef;
  if (request.toolName !== REOPEN_TOOL || !serverId || request.conversationKey !== `${REOPEN_KEY}${serverId}` || request.status !== 'running') {
    throw new BotActionError(409, 'not_a_reopen', 'There is nothing to open for that');
  }
  const asked = reopenArguments.safeParse(request.arguments);
  if (!asked.success) throw new BotActionError(409, 'not_a_reopen', 'There is nothing to open for that');
  const person = await findUserByIdentifier(request.requesterKey);
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true, roomId: true, ownerId: true, createdById: true, deletedAt: true } });
  if (!person || person.isGuest || !bot || !(await canManageBotMcpServers(person.id, person.email, bot))) {
    throw new BotActionError(403, 'not_manager', 'You no longer manage this Brick');
  }
  return prisma.$transaction(async (tx) => {
    await lockGrant(tx, serverId);
    if (!(await tx.botMcpServer.findFirst({ where: { id: serverId, botId }, select: { id: true } }))) return { opened: 0, stayed: asked.data.actions.length };
    let opened = 0;
    for (const action of asked.data.actions) {
      const done = await tx.botMcpTool.updateMany({
        where: { id: action.id, serverId, fingerprint: action.fingerprint, confirmedAt: null },
        data: { heading: action.heading, confirmedById: person.id, confirmedAt: new Date() },
      });
      opened += done.count;
    }
    if (opened > 0) await tx.botMcpServer.update({ where: { id: serverId }, data: { policyRevision: { increment: 1 } } });
    // One opened on the App's page meanwhile is open: only one that is still closed stayed
    const stayed = await tx.botMcpTool.count({ where: { id: { in: asked.data.actions.map((action) => action.id) }, serverId, confirmedAt: null } });
    return { opened, stayed };
  });
}
