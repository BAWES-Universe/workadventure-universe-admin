import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { paysOrDeletes } from '@/lib/app-actions/tap';
import { lockGrant } from '@/lib/app-actions/grant';
import { effectiveSetting } from '@/lib/app-actions/sort';
import { BotActionError, readRequest } from '@/lib/bot-actions';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { assertOwnShare } from '@/lib/map-share';
import { prisma } from '@/lib/db';
import type { Heading, Setting } from '@/lib/mcp-tool-policy';
import { findUserByIdentifier } from '@/lib/user-identifier';

/**
 * A confirmed action whose server changes it (design 28 Dec 2026). When only its wording changed (the same `does` fingerprint:
 * way of signing in and key, inputs, labels, address) and the new words put it under no stricter heading and no tap, what was
 * confirmed stays. Otherwise it goes back to waiting, as before, and where visitors of a room used it the person who opened it is
 * asked to open it again. The action is marked until that card is shown, so it is made at a later read when it can't be now.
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
export function changedLine(before: { description: string | null; inputNames: string[]; doesFingerprint: string | null }, now: ToolNow): string {
  const signIn = (does: string | null | undefined) => does?.split('.')[0];
  if (before.doesFingerprint && now.does && signIn(before.doesFingerprint) !== signIn(now.does)) return 'It uses another key now';
  const added = before.inputNames.length > 0 ? (now.inputs ?? []).filter((input) => !before.inputNames.includes(input.name)) : [];
  if (added.length > 0) return `Now also asks for: ${added.map((input) => input.label).join(', ')}`.slice(0, 300);
  const words = (now.description ?? '').replace(/\s+/g, ' ').trim();
  return words && words !== (before.description ?? '').replace(/\s+/g, ' ').trim() ? `Now says: ${words}`.slice(0, 300) : 'It now works differently';
}

/** The action that carries "Open it again". Never a tool of a server: only a request in a `reopen:` conversation is one. */
export const REOPEN_TOOL = 'universe.reopen';
export const REOPEN_KEY = 'reopen:';
/**
 * The most actions one card can name: the game shows 20 lines and the first says who can't use them. One tap opens only
 * what its card names, so no card carries more; the rest stay closed and marked, for the next card.
 */
export const REOPEN_CARD_MAX = 19;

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

type Db = Prisma.TransactionClient | typeof prisma;

/** Whether people who don't manage the room Brick use this App's confirmed actions. */
export async function visitorsUse(db: Db, botId: string, serverId: string): Promise<boolean> {
  const row = await db.botMcpServer.findUnique({ where: { id: serverId }, select: { audience: true, connection: { select: { mapBotId: true, authType: true, openToVisitors: true } } } });
  if (!row || row.audience === 'onlyMe') return false;
  // The Brick's own App under one person's sign-in is theirs alone, unless it was open before. A server, a lent App, a universe's: all
  if (!row.connection?.mapBotId) return true;
  return row.connection.mapBotId === botId && (row.connection.authType !== 'oauth' || row.connection.openToVisitors);
}

/** The closed actions a card is still owed for, and that opening could open: with something to say what they do now, and not off. */
async function owedRows(db: Db, serverId: string) {
  const marked = await db.botMcpTool.findMany({
    where: { serverId, confirmedAt: null, reopenHeading: { not: null }, suggestedHeading: { not: null }, OR: [{ setting: null }, { setting: { not: 'off' } }] },
    select: { id: true, name: true, title: true, fingerprint: true, setting: true, suggestedHeading: true, reopenHeading: true, reopenNote: true, reopenById: true },
    orderBy: { name: 'asc' },
  });
  if (marked.length === 0) return [];
  const server = await db.botMcpServer.findUniqueOrThrow({ where: { id: serverId }, select: { lookUpSetting: true, makeSetting: true, changeSetting: true, deleteSendSetting: true } });
  const settings = { looksUp: server.lookUpSetting, makesNew: server.makeSetting, changesThings: server.changeSetting, deletesOrSends: server.deleteSendSetting } as Record<Heading, Setting>;
  return marked
    .map((tool) => ({ ...tool, heading: stricterOf(tool.reopenHeading as Heading, tool.suggestedHeading as Heading) }))
    .filter((tool) => effectiveSetting(tool.setting as Setting | null, tool.heading, settings) !== 'off');
}

export const owesCard = async (db: Db, serverId: string): Promise<boolean> => (await owedRows(db, serverId)).length > 0;

/**
 * Who opens it again: whoever opened it last, while they still manage the Brick; else its maker, else the universe's owner. For an App
 * a person shared, only that person. Null when none of them can be reached in chat.
 */
async function openerOf(botId: string, serverId: string, confirmers: readonly (string | null)[]): Promise<{ personKey: string; matrixUserId: string; place: string } | null> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { id: true, roomId: true, ownerId: true, createdById: true, deletedAt: true, room: { select: { name: true, world: { select: { universe: { select: { ownerId: true } } } } } } },
  });
  if (!bot?.room || bot.deletedAt) return null;
  const share = await prisma.botMcpServer.findFirst({ where: { id: serverId, audience: { not: null } }, select: { connection: { select: { ownerId: true } } } });
  const candidates = share ? [share.connection?.ownerId] : [...confirmers, bot.createdById, bot.room.world.universe.ownerId];
  for (const id of candidates) {
    if (!id) continue;
    const user = await prisma.user.findUnique({ where: { id }, select: { uuid: true, email: true, matrixChatId: true } });
    if (user?.matrixChatId && (await canManageBotMcpServers(id, user.email, bot))) return { personKey: user.uuid, matrixUserId: user.matrixChatId, place: bot.room.name };
  }
  return null;
}

/** The card to make now about an App's closed actions, or nothing when none is owed or nobody can be asked yet. */
export async function owedCard(botId: string, serverId: string): Promise<Reopen | undefined> {
  const owed = (await owedRows(prisma, serverId)).slice(0, REOPEN_CARD_MAX);
  if (owed.length === 0) return undefined;
  const opener = await openerOf(botId, serverId, owed.map((tool) => tool.reopenById));
  if (!opener) return undefined;
  const named = await prisma.botMcpServer.findUnique({ where: { id: serverId }, select: { name: true, connection: { select: { name: true } } } });
  return {
    ...opener,
    appName: named?.connection?.name ?? named?.name ?? 'This App',
    actions: owed.map((tool) => ({ id: tool.id, fingerprint: tool.fingerprint, heading: tool.heading, title: (tool.title ?? tool.name).slice(0, 200), line: tool.reopenNote ?? 'It now works differently' })),
  };
}

const NOT_OWED = { reopenHeading: null, reopenNote: null, reopenById: null };

const reopenArguments = z.object({
  actions: z.array(z.object({ id: z.string().min(1).max(100), fingerprint: z.string().min(1).max(128), heading: z.enum(['looksUp', 'makesNew', 'changesThings', 'deletesOrSends']) })).min(1).max(REOPEN_CARD_MAX),
});

/** The card's own request, and the actions it shows. */
async function reopenRequest(botId: string, requestId: string) {
  const request = await readRequest(botId, requestId);
  const serverId = request.connectionRef;
  const asked = reopenArguments.safeParse(request.arguments);
  if (request.toolName !== REOPEN_TOOL || !serverId || request.conversationKey !== `${REOPEN_KEY}${serverId}` || !asked.success) {
    throw new BotActionError(409, 'not_a_reopen', 'There is nothing to open for that');
  }
  return { request, serverId, actions: asked.data.actions };
}

/** The card reached the chat: it is no longer owed. One that changed again since keeps its mark, for its own card. */
export async function reopenShown(botId: string, requestId: string): Promise<void> {
  const { request, serverId, actions } = await reopenRequest(botId, requestId);
  await prisma.$transaction(async (tx) => {
    await lockGrant(tx, serverId);
    await tx.botMcpTool.updateMany({
      where: { serverId, server: { botId, policyRevision: request.policyRevision }, OR: actions.map(({ id, fingerprint }) => ({ id, fingerprint })) },
      data: NOT_OWED,
    });
  });
}

/**
 * "Open it again" was tapped and the request claimed: confirm each action it showed, as the version it showed. One that changed
 * since stays closed. The person must still manage the Brick.
 */
export async function reopenTools(botId: string, requestId: string): Promise<{ opened: number; stayed: number }> {
  const { request, serverId, actions } = await reopenRequest(botId, requestId);
  if (request.status !== 'running') throw new BotActionError(409, 'not_a_reopen', 'There is nothing to open for that');
  const person = await findUserByIdentifier(request.requesterKey);
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true, roomId: true, ownerId: true, createdById: true, deletedAt: true } });
  if (!person || person.isGuest || !bot || !(await canManageBotMcpServers(person.id, person.email, bot))) {
    throw new BotActionError(403, 'not_manager', 'You no longer manage this Brick');
  }
  await assertOwnShare(botId, serverId, person.id);
  return prisma.$transaction(async (tx) => {
    await lockGrant(tx, serverId);
    const server = await tx.botMcpServer.findFirst({ where: { id: serverId, botId }, select: { policyRevision: true } });
    if (!server) return { opened: 0, stayed: actions.length };
    const stillClosed = () => tx.botMcpTool.count({ where: { id: { in: actions.map((action) => action.id) }, serverId, confirmedAt: null } });
    if (server.policyRevision !== request.policyRevision) return { opened: 0, stayed: await stillClosed() };
    let opened = 0;
    for (const action of actions) {
      const done = await tx.botMcpTool.updateMany({
        where: { id: action.id, serverId, fingerprint: action.fingerprint, confirmedAt: null, heading: null },
        data: { heading: action.heading, confirmedById: person.id, confirmedAt: new Date(), ...NOT_OWED },
      });
      opened += done.count;
    }
    if (opened > 0) await tx.botMcpServer.update({ where: { id: serverId }, data: { policyRevision: { increment: 1 } } });
    // One opened on the App's page meanwhile is open: only one that is still closed stayed
    return { opened, stayed: await stillClosed() };
  });
}
