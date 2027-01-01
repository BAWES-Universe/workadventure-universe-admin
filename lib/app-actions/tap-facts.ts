import type { Prisma } from '@prisma/client';
import type { prisma } from '@/lib/db';
import { definitionSchema } from '@/lib/app-direct/definition';
import { toolNameOf } from '@/lib/app-direct/policy';
import { actionsKeyOf, holdsAppActions, slugKey } from '@/lib/app-actions/grant';
import { paysOrDeletes, showsAsChange, tapSetting, type PayDeleteSetting, type Row, type ToolFacts } from '@/lib/app-actions/tap';
import type { Heading, Setting } from '@/lib/mcp-tool-policy';

/** What a grant's tools are read from to tell which of them pay or delete for good (lib/app-actions/tap.ts). */
export const TAP_CONNECTION_SELECT = { id: true, source: true, providerToolkit: true, kind: true, definition: true } as const;

type Db = Prisma.TransactionClient | typeof prisma;

export interface TapServer {
  appActionsVersion: number | null;
  connection: { id: string; source: string; providerToolkit: string | null; kind: string | null; definition: Prisma.JsonValue | null } | null;
}

export interface TapTool {
  name: string;
  description?: string | null;
  heading: string | null;
  suggestedHeading: string | null;
  suggestionSource: string | null;
  setting: string | null;
  settingByPerson: boolean;
}

export type AppSays = Pick<ToolFacts, 'destructive' | 'deleteRequest' | 'readOnly' | 'app'>;

/** What a grant's App itself says of each tool: its server's labels, the App list's own tags, or a key App's request methods. */
export async function appSaysOf(db: Db, server: TapServer): Promise<(tool: TapTool) => AppSays> {
  const connection = server.connection;
  if (connection && holdsAppActions(server)) {
    const tagged = await db.appAction.findMany({ where: { toolkit: actionsKeyOf(connection), source: 'tag', heading: { in: ['deletesOrSends', 'looksUp'] } }, select: { slug: true, heading: true } });
    const destructive = new Set(tagged.filter((row) => row.heading === 'deletesOrSends').map((row) => slugKey(row.slug)));
    const readOnly = new Set(tagged.filter((row) => row.heading === 'looksUp').map((row) => slugKey(row.slug)));
    return (tool) => ({ destructive: destructive.has(slugKey(tool.name)), readOnly: readOnly.has(slugKey(tool.name)), app: connection.providerToolkit });
  }
  if (connection?.kind === 'direct' && connection.definition) {
    const parsed = definitionSchema.safeParse(connection.definition);
    if (parsed.success) {
      const byName = new Map(parsed.data.operations.map((operation) => [toolNameOf(parsed.data, operation.id, connection.id), operation.method]));
      return (tool) => ({ deleteRequest: byName.get(tool.name) === 'DELETE', readOnly: byName.get(tool.name) === 'GET' });
    }
  }
  return (tool) => ({ destructive: tool.suggestionSource === 'server' && tool.suggestedHeading === 'deletesOrSends', readOnly: tool.suggestionSource === 'server' && tool.suggestedHeading === 'looksUp' });
}

export interface ToolView {
  /** It pays or deletes for good: Tap or Never. */
  tap: boolean;
  /** Which of the five rows of the App page it shows under. */
  row: Row;
  heading: Heading | null;
  suggestedHeading: Heading | null;
  /** The choice a bot server must go by when it differs from the heading's (null follows the heading). Always set for a tap tool. */
  setting: Setting | null;
}

/**
 * One tool as every reader is told it. A tap tool is told as Deletes or sends out with its own effective choice, so a bot server that
 * knows nothing of Tap still asks on a card every time, never runs it right away, and never runs one that was Off.
 */
export function viewOf(tool: TapTool, settings: Record<Heading, Setting>, payDelete: PayDeleteSetting | null, says: AppSays): ToolView {
  const stored = (tool.heading ?? tool.suggestedHeading) as Heading | null;
  const tap = paysOrDeletes({ name: tool.name, description: stored === 'looksUp' ? null : tool.description, ...says });
  const under = (heading: string | null): Heading | null => (heading === null ? null : tap ? 'deletesOrSends' : (heading as Heading));
  const heading = under(tool.heading);
  const suggestedHeading = under(tool.suggestedHeading);
  if (tap) {
    const before = tool.setting ?? settings[stored ?? 'deletesOrSends'];
    const setting = tapSetting(tool.settingByPerson ? tool.setting : null, payDelete, before);
    return { tap, row: 'payOrDelete', heading, suggestedHeading, setting };
  }
  const shown = stored ?? 'deletesOrSends';
  const row: Row = shown !== 'deletesOrSends' ? shown : showsAsChange(tool.name, says.app) ? 'changesThings' : 'sendOrPost';
  return { tap, row, heading, suggestedHeading, setting: (tool.setting as Setting | null) ?? null };
}

export interface RowChoices {
  settings: Record<Heading, Setting>;
  payDelete: PayDeleteSetting | null;
}

/**
 * The App page shows one heading's tools in two or three rows, so a choice on one row must not move another's. Run before the new choices
 * are saved: what the other rows' tools did, they keep. A tool with a choice of its own is never moved. Returns the Pay or delete for good
 * row's value to save.
 *
 *  - a tap tool follows only its own row. Where another row's choice would move one, the row is saved as it stands (what its tools under
 *    Deletes or sends do), and only a tool that does something else keeps that as its own choice;
 *  - a tool that moves to the trash or changes a label follows the Change things row, when it did what that row did.
 */
export async function keepOtherRows(
  tx: Prisma.TransactionClient,
  serverId: string,
  before: RowChoices,
  after: RowChoices,
  named: { payDelete: boolean; changesThings: boolean },
): Promise<PayDeleteSetting | null> {
  const server = await tx.botMcpServer.findUniqueOrThrow({
    where: { id: serverId },
    select: {
      appActionsVersion: true,
      connection: { select: TAP_CONNECTION_SELECT },
      tools: { select: { id: true, name: true, description: true, heading: true, suggestedHeading: true, suggestionSource: true, setting: true, settingByPerson: true } },
    },
  });
  const says = await appSaysOf(tx, server);
  const pin = (id: string, setting: string, settingByPerson: boolean) => tx.botMcpTool.update({ where: { id }, data: { setting, settingByPerson } });
  const tools = server.tools.map((tool) => ({ tool, was: viewOf(tool, before.settings, before.payDelete, says(tool)) }));
  // Tap tools that follow the row: no choice of their own
  const following = tools.filter(({ tool, was }) => was.tap && !(tool.settingByPerson && tool.setting !== null));
  let row = after.payDelete;
  if (!named.payDelete && following.some(({ tool, was }) => viewOf(tool, after.settings, row, says(tool)).setting !== was.setting)) {
    const own = following.find(({ tool }) => (tool.heading ?? tool.suggestedHeading) === 'deletesOrSends');
    row ??= (own?.was.setting as PayDeleteSetting | undefined) ?? tapSetting(null, null, before.settings.deletesOrSends);
    for (const { tool, was } of following) if (was.setting !== row) await pin(tool.id, was.setting!, true);
  }
  for (const { tool, was } of tools) {
    if (was.tap || was.row !== 'changesThings' || (tool.heading ?? tool.suggestedHeading) !== 'deletesOrSends') continue;
    // A tool may match the row by coincidence. Only row saves, never a person's own choice, follow the next change.
    if (tool.settingByPerson && tool.setting !== null) continue;
    const effective = tool.setting ?? before.settings.deletesOrSends;
    const next = named.changesThings && effective === before.settings.changesThings ? after.settings.changesThings : effective;
    if (next !== (tool.setting ?? after.settings.deletesOrSends)) await pin(tool.id, next, false);
  }
  return row;
}
