import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import type { Heading, Setting } from '@/lib/mcp-tool-policy';
import { ensureAppActions, noteUnknownAction } from '@/lib/app-actions/catalog';
import { asksFirstApp, effectiveSetting, movesMoneyOrPosts, nameRule, stricterHeading, withAskFirst } from '@/lib/app-actions/sort';
import { GITHUB_ACTIONS_KEY, ownActionList, startsOn } from '@/lib/github/actions';
import { paysOrDeletes, tapSetting, type PayDeleteSetting } from '@/lib/app-actions/tap';

/**
 * A Brick's grant of a ready-made App holds the App's actions as its tool rows (`BotMcpTool`), not the provider's four meta tools:
 * name = the action's slug, its title and words from the App's list, under the heading Universe sorted it under, confirmed by Universe
 * (no person confirms an App's actions: there is no review gate on Apps). Each row may carry its own choice (`setting`) over its
 * heading's.
 *
 * A grant is brought over only when a reader that knows App actions asks for it (the bot server's `?actions=1`, a person's choice for
 * one action): until then it keeps the rows it had, so a bot server that does not know App actions yet keeps working as it did. Once
 * brought over (`appActionsVersion` set), its heading settings stay, the meta tool rows go, and nothing a person chose for an action
 * is lost when the list is read again: a row with its own choice is kept even when the App's list no longer holds it.
 *
 * A grant holds the first 500 actions in the App's order (MAX_ACTION_ROWS); any other action is judged from the App's list and
 * its heading's setting, never refused for being missing.
 */

export const MAX_ACTION_ROWS = 500;
/** How long a grant's first read waits for an App's list that was never read. */
const FIRST_READ_WAIT_MS = 3_000;

/** An action row's fingerprint: its identity is the App and the slug (the list's version is Orbit's, never a reason to ask again). */
export const actionFingerprint = (toolkit: string, slug: string): string => createHash('sha256').update(`app-action:${toolkit.toLowerCase()}:${slug}`).digest('hex');

/** How a slug is matched: case, spaces and dashes never make one action two. */
export const slugKey = (slug: string): string => slug.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/**
 * Whether a grant's connection can hold an App's actions: a ready-made App's (its list from the provider), or Universe's own GitHub (its
 * list from Universe, lib/github/actions.ts).
 */
export const isAppActionsConnection = (connection: { source: string; providerToolkit: string | null } | null | undefined): boolean =>
  !!connection && ((connection.source === 'ready_made' && !!connection.providerToolkit) || connection.source === 'github');

/** The key a connection's list of actions is kept under (`app_actions.toolkit`): the provider's App name, or Universe's own GitHub's key. */
export const actionsKeyOf = (connection: { source: string; providerToolkit: string | null }): string =>
  connection.source === 'github' ? GITHUB_ACTIONS_KEY : (connection.providerToolkit ?? '').toLowerCase();

/** Whether a grant's rows are an App's actions now: a ready-made App's grant that was brought over. */
export const holdsAppActions = (server: { appActionsVersion: number | null; connection: { source: string; providerToolkit: string | null } | null }): boolean =>
  server.appActionsVersion !== null && isAppActionsConnection(server.connection);

/** A row changed between the read and the write of the same call: the whole call is read again. */
class StaleRows extends Error {}

const TOOL_SELECT = { id: true, name: true, title: true, description: true, fingerprint: true, heading: true, suggestedHeading: true, suggestionSource: true, confirmedAt: true, movedById: true, confirmedById: true, setting: true, settingByPerson: true } as const;
type ToolRow = Prisma.BotMcpToolGetPayload<{ select: typeof TOOL_SELECT }>;

const SETTING_ORDER: readonly Setting[] = ['rightAway', 'asksFirst', 'off'];
/** The stricter of two choices for one action (Off over Asks first over Right away); none is no choice. */
export function stricterSetting(a: Setting | null, b: Setting | null): Setting | null {
  if (a === null) return b;
  if (b === null) return a;
  return SETTING_ORDER.indexOf(b) > SETTING_ORDER.indexOf(a) ? b : a;
}

/**
 * The choice an action of Universe's own list holds when the person made none for it (lib/github/actions.ts: Run a workflow asks first):
 * its starting choice where that is stricter than its heading's setting, else none (it follows its heading). So it never makes the action
 * looser than its heading (a heading set Off keeps it Off), and never looser than its starting choice either, unless the person picks a
 * looser choice for that one action themselves.
 */
export function startingChoice(toolkit: string, slug: string, headingSetting: Setting): Setting | null {
  const start = startsOn(toolkit, slug);
  return start && start !== headingSetting && stricterSetting(start, headingSetting) === start ? start : null;
}

/** A money or posting action of a money or social App (decision D2): it asks first at least, whatever its heading. */
export const isAskFirstAction = (slug: string, groups: readonly string[] | undefined): boolean => asksFirstApp(groups) && movesMoneyOrPosts(slug);

/**
 * The choice Universe holds for an action the person made none for (`settingByPerson: false`), worked out again on every sync and every
 * judge from the heading settings, so it never depends on when a sync ran: an action of Universe's own list holds its starting choice
 * (startingChoice), and a money or posting action of a money or social App (D2) holds Changes things' setting where that is stricter than
 * its own heading's (a list that moves it under Deletes or sends, set Right away, still asks first). An Off it inherited from its heading
 * before the ask-first rule raised it (`inherited`, a row not synced since) stays Off: the sync saves that Off as the person's own, the
 * way a stricter choice from before a grant was brought over is theirs. Null where it simply follows its heading. A choice of the
 * person's own is never this.
 */
export function heldChoice(
  toolkit: string,
  slug: string,
  heading: Heading,
  settings: Record<Heading, Setting>,
  groups: readonly string[] | undefined,
  inherited: Setting | null = null,
): Setting | null {
  let choice = startingChoice(toolkit, slug, settings[heading]);
  if (isAskFirstAction(slug, groups)) {
    choice = stricterSetting(choice, settings.changesThings);
    if (inherited === 'off') choice = 'off';
  }
  return choice !== null && choice !== settings[heading] && stricterSetting(choice, settings[heading]) === choice ? choice : null;
}

/**
 * Whether an action with a starting choice (Universe's own list) holds anything but what it should: the person made no choice for it
 * (its row is empty or holds the starting choice) and its heading moved since. Read outside a write, on every read of a grant brought over,
 * so a heading a person changes is followed at once.
 */
async function startingChoicesOff(serverId: string, toolkit: string): Promise<boolean> {
  const own = ownActionList(toolkit)?.filter((action) => action.startsOn);
  if (!own?.length) return false;
  const server = await prisma.botMcpServer.findUnique({ where: { id: serverId }, select: { ...SETTINGS_SELECT, tools: { where: { name: { in: own.map((action) => action.slug) }, settingByPerson: false }, select: { name: true, heading: true, setting: true } } } });
  if (!server) return false;
  const settings = settingsOfGrant(server);
  return server.tools.some((tool) => !!tool.heading && (tool.setting ?? null) !== startingChoice(toolkit, tool.name, settings[tool.heading as Heading]));
}

/**
 * Whether a row of this grant sits under a heading looser than the ask-first rule (D2) gives it under the App's groups now: the App became
 * a money or social App after the rows were saved, and its list was not saved again since (a failed read retries later). The bot server
 * decides Asks first from these rows, so such a grant is synced at once, not when the list is next saved. Also whether a row holds a choice of
 * Universe's that it no longer holds (the App left those groups).
 */
async function askFirstRowsOff(serverId: string, toolkit: string): Promise<boolean> {
  const groups = (await prisma.providerApp.findUnique({ where: { key: toolkit }, select: { groups: true } }))?.groups;
  // A choice Universe held for an action it holds none for now (the App left the money and social groups): dropped at once, so the action
  // follows its heading again (the bot server reads these rows)
  const held = await prisma.botMcpTool.findMany({ where: { serverId, settingByPerson: false, setting: { not: null } }, select: { name: true } });
  if (held.some((tool) => !startsOn(toolkit, tool.name) && !isAskFirstAction(tool.name, groups))) return true;
  if (!asksFirstApp(groups)) return false;
  const server = await prisma.botMcpServer.findUnique({
    where: { id: serverId },
    select: { ...SETTINGS_SELECT, tools: { where: { OR: [{ heading: { in: ['looksUp', 'makesNew'] } }, { settingByPerson: false }] }, select: { name: true, heading: true, setting: true, settingByPerson: true } } },
  });
  if (!server) return false;
  const settings = settingsOfGrant(server);
  // Raised by the rule since the rows were saved, or holding other than what Universe holds for it now (a heading setting moved)
  return server.tools.some((tool) => {
    if (!tool.heading) return false;
    const heading = tool.heading as Heading;
    if (withAskFirst(heading, tool.name, groups) !== heading) return true;
    if (tool.settingByPerson || !isAskFirstAction(tool.name, groups)) return false;
    return (tool.setting ?? null) !== heldChoice(toolkit, tool.name, heading, settings, groups);
  });
}

const settingsOfGrant = (server: { lookUpSetting: string; makeSetting: string; changeSetting: string; deleteSendSetting: string }): Record<Heading, Setting> => ({
  looksUp: server.lookUpSetting as Setting,
  makesNew: server.makeSetting as Setting,
  changesThings: server.changeSetting as Setting,
  deletesOrSends: server.deleteSendSetting as Setting,
});

/**
 * Holds one grant (its row in `bot_mcp_servers`) until the transaction ends. Bringing a grant over to App actions, the bot server's
 * list of tools and a person's change to a tool all take it first, so each sees the grant wholly before or wholly after another.
 */
export async function lockGrant(tx: Prisma.TransactionClient, serverId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS one FROM "bot_mcp_servers" WHERE "id" = ${serverId} FOR UPDATE`;
}

interface ListedAction {
  slug: string;
  title: string;
  description: string | null;
  heading: Heading;
}

/**
 * Brings a ready-made App's grant over to the App's actions, and keeps its rows matching the App's list. Cheap when the list did not
 * change since the last call (one small read). True when something changed. Does nothing (false) for a grant that is not a ready-made
 * App's, or while the App's list was never read (the grant keeps the rows it had).
 *
 * One action is one row: names that differ only in case, dashes or spaces (`slugKey`) are the same action, in the App's list and on
 * the grant. The row takes the name the App's list uses now, and when two rows were one action the strictest choice a person made
 * for it stays (Off is never lost to a new spelling).
 *
 * `force` runs the sync even when the grant already follows the App's list: for a grant found holding two rows for one action.
 *
 * The grant is held for the whole write (`lockGrant`), and the App's list too (read under a share lock, so a read of the provider
 * can't save between the rows, their count and the version stamped on the grant).
 */
export async function ensureAppActionTools(serverId: string, attempt = 0, force = false): Promise<boolean> {
  const head = await prisma.botMcpServer.findUnique({ where: { id: serverId }, select: { appActionsVersion: true, connection: { select: { source: true, providerToolkit: true } } } });
  if (!head?.connection || !isAppActionsConnection(head.connection)) return false;
  const toolkit = actionsKeyOf(head.connection);
  const catalog = await ensureAppActions(toolkit, attempt === 0 && head.appActionsVersion === null ? FIRST_READ_WAIT_MS : 0);
  // Never read (or Orbit could not check): the grant stays as it is, and the next read tries again
  if (!catalog?.refreshedAt) return false;
  // Up to date with the list: only an action whose starting choice no longer matches its heading (the person moved the heading), or one the
  // ask-first rule now raises (the App became a money or social App), is synced
  if (!force && head.appActionsVersion === catalog.version && !(await startingChoicesOff(serverId, toolkit)) && !(await askFirstRowsOff(serverId, toolkit))) return false;
  if (head.appActionsVersion === catalog.version) force = true;

  try {
    return await prisma.$transaction(
      async (tx) => {
        await lockGrant(tx, serverId);
        const listLock = await tx.$queryRaw<{ version: number; refreshed: boolean }[]>`
          SELECT "version", "refreshed_at" IS NOT NULL AS refreshed FROM "app_action_catalogs" WHERE "toolkit" = ${toolkit} FOR SHARE`;
        const version = listLock[0]?.version;
        if (version === undefined || !listLock[0].refreshed) return false;
        const server = await tx.botMcpServer.findUnique({
          where: { id: serverId },
          select: { appActionsVersion: true, lookUpSetting: true, makeSetting: true, changeSetting: true, deleteSendSetting: true, tools: { select: TOOL_SELECT } },
        });
        // Gone, or brought up to this list by another call while this one waited for the grant
        if (!server || (!force && server.appActionsVersion === version)) return false;

        // The App's list, one entry per action: the first spelling in the App's order names it, and it goes under the strictest heading any spelling has
        const order = await tx.appAction.findMany({ where: { toolkit }, select: { slug: true, heading: true }, orderBy: [{ position: 'asc' }, { slug: 'asc' }] });
        const firstSlug = new Map<string, string>();
        const headingOf = new Map<string, Heading>();
        for (const row of order) {
          const key = slugKey(row.slug);
          if (!firstSlug.has(key)) firstSlug.set(key, row.slug);
          const before = headingOf.get(key);
          headingOf.set(key, before ? stricterHeading(before, row.heading as Heading) : (row.heading as Heading));
        }
        const keys = [...firstSlug.keys()];
        // The App's groups as they are now (decision D2): a money or posting action of a money or social App is saved under at least
        // "Changes things" even while its list has not been sorted again since the App became one (the judge reads it the same way)
        const appGroups = (await tx.providerApp.findUnique({ where: { key: toolkit }, select: { groups: true } }))?.groups;
        for (const key of keys) headingOf.set(key, withAskFirst(headingOf.get(key)!, firstSlug.get(key)!, appGroups));
        const groups = new Map<string, ToolRow[]>();
        for (const tool of server.tools) {
          const key = slugKey(tool.name);
          groups.set(key, [...(groups.get(key) ?? []), tool]);
        }
        // The first 500, and past them any action a person chose for (its choice stays a row)
        const held = keys.slice(0, MAX_ACTION_ROWS);
        const chosenPast = keys.slice(MAX_ACTION_ROWS).filter((key) => groups.get(key)?.some((tool) => tool.setting !== null && tool.settingByPerson));
        const wantedKeys = [...held, ...chosenPast];
        const details = await tx.appAction.findMany({ where: { toolkit, slug: { in: wantedKeys.map((key) => firstSlug.get(key)!) } }, select: { slug: true, title: true, description: true } });
        const detailOf = new Map(details.map((row) => [row.slug, row]));
        const wanted: (ListedAction & { key: string; fingerprint: string })[] = wantedKeys.map((key) => {
          const slug = firstSlug.get(key)!;
          const detail = detailOf.get(slug);
          return { key, slug, title: detail?.title ?? slug, description: detail?.description ?? null, heading: headingOf.get(key)!, fingerprint: actionFingerprint(toolkit, slug) };
        });

        // Brought over for the first time: the rows were the tools a bot server read, judged by the headings a person or the bot server
        // put them under. Where that judged one stricter than its new heading does, the stricter choice stays as the action's own choice,
        // so nothing a person set gets looser by moving (a tool they had under a heading set Off stays Off)
        const firstTime = server.appActionsVersion === null;
        const settings: Record<Heading, Setting> = {
          looksUp: server.lookUpSetting as Setting,
          makesNew: server.makeSetting as Setting,
          changesThings: server.changeSetting as Setting,
          deletesOrSends: server.deleteSendSetting as Setting,
        };
        const carried = (rows: readonly ToolRow[], heading: Heading, own: Setting | null): Setting | null => {
          if (!firstTime) return own;
          const current = effectiveSetting(own, heading, settings);
          const before = rows.reduce<Setting | null>((acc, tool) => {
            const old = (tool.heading ?? tool.suggestedHeading) as Heading | null;
            return old ? stricterSetting(acc, settings[old]) : acc;
          }, null);
          return before !== null && stricterSetting(current, before) !== current ? before : own;
        };

        const now = new Date();
        const fresh: Prisma.BotMcpToolCreateManyInput[] = [];
        const drop: string[] = [];
        let rowsUpToDate = true;
        const wantedSet = new Set(wantedKeys);
        for (const entry of wanted) {
          const rows = groups.get(entry.key) ?? [];
          // The row that stays: the one already named as the App names it now, else the one with the strictest choice
          const keeper = rows.find((tool) => tool.name === entry.slug) ?? rows.reduce<ToolRow | undefined>((best, tool) => (!best || stricterSetting(best.setting as Setting | null, tool.setting as Setting | null) !== best.setting ? tool : best), undefined);
          // The person's strictest choice for it. An action Universe holds a choice for (its starting choice on Universe's own lists, Run a
          // workflow asks first; the ask-first hold of a money or posting action of a money or social App, D2) counts only what a person
          // chose: Universe's choice is worked out again here (heldChoice), so it follows the heading settings and never depends on when a
          // sync ran. Then never looser than what it was judged by before it was brought over.
          const start = startsOn(toolkit, entry.slug);
          const askFirst = isAskFirstAction(entry.slug, appGroups);
          // Only a person's choice counts, for every action (every choice a person made is marked theirs: setToolSetting, and the 26 Nov
          // migration for those before): a choice Universe held for it (the ask-first hold, once the App leaves the money and social groups)
          // is dropped, and it follows its heading again
          const persons = rows.filter((tool) => tool.settingByPerson);
          const chosen = persons.reduce<Setting | null>((acc, tool) => stricterSetting(acc, tool.setting as Setting | null), null);
          const byPerson = chosen !== null && rows.some((tool) => tool.settingByPerson && tool.setting !== null);
          // An Off it had from its heading before the ask-first rule raised it stays Off (fail closed), saved as the person's own Off: what
          // their older heading said, as a stricter choice carried from before a grant was brought over is theirs
          const inherited = rows.reduce<Setting | null>((acc, tool) => (tool.heading && tool.setting === null && withAskFirst(tool.heading as Heading, tool.name, appGroups) !== tool.heading ? stricterSetting(acc, settings[tool.heading as Heading]) : acc), null);
          const inheritedOff = chosen === null && askFirst && inherited === 'off';
          // An inherited Off is saved as it is, even where the raised heading is Off too: it must stay Off when that heading is loosened later
          const own = inheritedOff ? 'off' : chosen === null && (start || askFirst) ? heldChoice(toolkit, entry.slug, entry.heading, settings, appGroups, inherited) : chosen;
          const kept = carried(rows, entry.heading, own);
          // The ask-first rule (D2) on a row saved before it held for the action (the App became a money or social App): the judge already
          // reads such a row at least as strictly as the raised heading's setting, and this sync never makes it looser than that. A choice
          // made before the rule that is looser is not carried over: the action follows its heading where that is at least as strict, else
          // Universe holds that floor for it (not the person's: worked out again on every sync). A stricter choice (Off) stays. A choice made
          // after this sync is made under the raised heading, so it is the person's and is kept from then on.
          const floor = rows.reduce<Setting | null>((acc, tool) => {
            if (!tool.heading) return acc;
            const raised = withAskFirst(tool.heading as Heading, tool.name, appGroups);
            return raised !== tool.heading ? stricterSetting(acc, settings[raised]) : acc;
          }, null);
          const after = effectiveSetting(kept, entry.heading, settings);
          const loosened = floor !== null && stricterSetting(after, floor) !== after;
          const held = loosened && stricterSetting(settings[entry.heading], floor) !== settings[entry.heading];
          const setting = held ? floor : loosened ? null : kept;
          // A stricter choice carried from before the grant was brought over is the person's too (it is what their older headings said)
          const settingByPerson = setting !== null && !held && ((byPerson && setting === chosen) || (firstTime && setting !== own) || (inheritedOff && setting === 'off'));
          for (const tool of rows) if (tool !== keeper) drop.push(tool.id);
          const data = {
            name: entry.slug,
            fingerprint: entry.fingerprint,
            title: entry.title,
            description: entry.description,
            suggestedHeading: entry.heading,
            suggestionSource: 'builtIn',
            heading: entry.heading,
            movedById: null,
            confirmedById: null,
          };
          if (!keeper) {
            fresh.push({ serverId, ...data, setting, settingByPerson, confirmedAt: now });
            rowsUpToDate = false;
            continue;
          }
          const same =
            rows.length === 1 &&
            keeper.name === data.name &&
            keeper.fingerprint === data.fingerprint &&
            keeper.title === data.title &&
            keeper.description === data.description &&
            keeper.heading === data.heading &&
            keeper.suggestedHeading === data.suggestedHeading &&
            keeper.suggestionSource === data.suggestionSource &&
            !!keeper.confirmedAt &&
            keeper.confirmedById === null &&
            keeper.movedById === null &&
            (keeper.setting ?? null) === setting &&
            keeper.settingByPerson === settingByPerson;
          if (same) continue;
          rowsUpToDate = false;
          // Only what Universe says the action is, its name as the App spells it now, and the person's strictest choice for it
          const written = await tx.botMcpTool.updateMany({
            where: { id: keeper.id, fingerprint: keeper.fingerprint, heading: keeper.heading, confirmedAt: keeper.confirmedAt },
            data: { ...data, setting, settingByPerson, confirmedAt: keeper.confirmedAt ?? now },
          });
          if (written.count !== 1) throw new StaleRows();
        }
        // An action the App's list no longer holds goes, unless a person chose for it: that choice stays (the action may come back), one row for it.
        // A choice Universe holds (a starting choice, or the ask-first hold of D2) is not one: the judge works it out again for an action
        // with no row (heldChoice)
        for (const [key, rows] of groups) {
          if (wantedSet.has(key)) continue;
          const chosen = rows.filter((tool) => tool.setting !== null && tool.settingByPerson);
          if (chosen.length === 0) {
            drop.push(...rows.map((tool) => tool.id));
            continue;
          }
          const setting = chosen.reduce<Setting | null>((acc, tool) => stricterSetting(acc, tool.setting as Setting | null), null);
          // The ask-first rule (D2) on the row kept: its heading is raised like a listed action's. A choice made before the rule that is
          // looser than the raised heading of any spelling kept for it (the row that stays or one that goes) is not kept, as a listed
          // action's is not: its rows go, and the judge holds the action at the ask-first floor (heldChoice), so it never comes back looser
          // (listed again under Deletes or sends set Right away). A choice at least as strict (Off) stays
          const floor = rows.reduce<Setting | null>((acc, tool) => {
            if (!tool.heading) return acc;
            const up = withAskFirst(tool.heading as Heading, tool.name, appGroups);
            return up !== tool.heading ? stricterSetting(acc, settings[up]) : acc;
          }, null);
          if (stricterSetting(setting, floor) !== setting) {
            drop.push(...rows.map((tool) => tool.id));
            continue;
          }
          const keeper = chosen.find((tool) => tool.setting === setting)!;
          drop.push(...rows.filter((tool) => tool !== keeper).map((tool) => tool.id));
          const raised = keeper.heading ? withAskFirst(keeper.heading as Heading, keeper.name, appGroups) : null;
          if (raised && raised !== keeper.heading) {
            const moved = await tx.botMcpTool.updateMany({ where: { id: keeper.id, heading: keeper.heading }, data: { heading: raised } });
            if (moved.count !== 1) throw new StaleRows();
            rowsUpToDate = false;
          }
        }
        if (drop.length > 0) {
          rowsUpToDate = false;
          await tx.botMcpTool.deleteMany({ where: { id: { in: drop } } });
        }
        // One statement for every new row (a first read makes up to 500)
        if (fresh.length > 0) await tx.botMcpTool.createMany({ data: fresh });
        const cut = keys.length > MAX_ACTION_ROWS;
        const marked = await tx.botMcpServer.updateMany({
          where: { id: serverId, appActionsVersion: server.appActionsVersion },
          data: { legacyText: false, toolsCut: cut, toolsSeen: cut ? keys.length : null, appActionsVersion: version, ...(rowsUpToDate ? {} : { policyRevision: { increment: 1 } }) },
        });
        if (marked.count !== 1) throw new StaleRows();
        return !rowsUpToDate || server.appActionsVersion === null;
      },
      // Up to 500 rows written in one go, on a busy database: more time than the default five seconds
      { maxWait: 15_000, timeout: 60_000 },
    );
  } catch (error) {
    if (attempt < 3 && (error instanceof StaleRows || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'))) return ensureAppActionTools(serverId, attempt + 1, force);
    throw error;
  }
}

/** Whether a grant holds two rows for one action (names that differ only in case, dashes or spaces). */
export const hasDuplicateActions = (tools: readonly { name: string }[]): boolean => new Set(tools.map((tool) => slugKey(tool.name))).size !== tools.length;

/* ------------------------------ judging an action ------------------------------ */

export interface ActionVerdict {
  slug: string;
  /** Plain words for the action ("Fetch emails"), or the slug when the App's list does not have it. */
  title: string;
  heading: Heading;
  setting: Setting;
  /** It pays or deletes for good (lib/app-actions/tap.ts): Tap or Never. */
  tap?: true;
}

export interface ActionJudge {
  toolkit: string;
  judge(slug: string): ActionVerdict;
  /** Whether the App's list (or the grant) holds this action. */
  knows(slug: string): boolean;
}

const SETTINGS_SELECT = { lookUpSetting: true, makeSetting: true, changeSetting: true, deleteSendSetting: true } as const;

/**
 * How a grant judges each action of its App: the action's own choice, else its heading's setting. An action past the first 500 is
 * judged from the App's list; one the list does not have at all by its name, else as Deletes or sends out (and the list is read again
 * soon). Null when the Brick has no such grant, the grant is not a ready-made App's, or it was not brought over to App actions yet
 * (it then works as it did before).
 */
export async function actionJudgeFor(botId: string, connectionId: string): Promise<ActionJudge | null> {
  const grant = await prisma.botMcpServer.findFirst({ where: { botId, connectionId }, select: { id: true, appActionsVersion: true, connection: { select: { source: true, providerToolkit: true } } } });
  if (!grant || !holdsAppActions(grant)) return null;
  await ensureAppActionTools(grant.id);
  const load = () =>
    prisma.botMcpServer.findUnique({
      where: { id: grant.id },
      select: { ...SETTINGS_SELECT, payDeleteSetting: true, toolsCut: true, tools: { select: { name: true, title: true, description: true, heading: true, setting: true, settingByPerson: true } } },
    });
  let server = await load();
  if (!server) return null;
  // Two rows for one action (never made by the sync; only data from before it): they are made one now, even with nothing new in the App's list
  if (hasDuplicateActions(server.tools)) {
    await ensureAppActionTools(grant.id, 0, true);
    server = await load();
    if (!server) return null;
  }
  const toolkit = actionsKeyOf(grant.connection!);
  // The App's groups as they are now: a stored heading from before the App became a money or social App (its list is sorted again in the
  // background, and a read can fail) is judged by the ask-first rule at once, so a money or posting action is never looser for a moment
  const groups = (await prisma.providerApp.findUnique({ where: { key: toolkit }, select: { groups: true } }))?.groups;
  const settings: Record<Heading, Setting> = {
    looksUp: server.lookUpSetting as Setting,
    makesNew: server.makeSetting as Setting,
    changesThings: server.changeSetting as Setting,
    deletesOrSends: server.deleteSendSetting as Setting,
  };
  const payDelete = server.payDeleteSetting as PayDeleteSetting | null;
  const tags = await prisma.appAction.findMany({ where: { toolkit, source: 'tag', heading: { in: ['deletesOrSends', 'looksUp'] } }, select: { slug: true, heading: true } });
  const tagged = (heading: Heading) => new Set(tags.filter((row) => row.heading === heading).map((row) => slugKey(row.slug)));
  const destructive = tagged('deletesOrSends');
  const readOnly = tagged('looksUp');
  /** An action that pays or deletes for good: under Deletes or sends, on a tap or never, whatever it was judged so far. */
  const judged = <T extends { heading: Heading; setting: Setting }>(name: string, description: string | null, verdict: T, own: Setting | null = null): T & { tap?: true } =>
    paysOrDeletes({ name, description: verdict.heading === 'looksUp' ? null : description, destructive: destructive.has(slugKey(name)), readOnly: readOnly.has(slugKey(name)), app: grant.connection!.providerToolkit })
      ? { ...verdict, heading: 'deletesOrSends', setting: tapSetting(own, payDelete, verdict.setting), tap: true }
      : verdict;
  // One action per name however it is spelled (case, dashes, spaces): when two rows or two entries of the list are the same action
  // (a sync that has not run yet), the strictest of them judges it, so a person's Off is never lost to another spelling
  const rows = new Map<string, { title: string; heading: Heading; setting: Setting; tap?: true }>();
  for (const tool of server.tools) {
    if (!tool.heading) continue;
    const stored = tool.heading as Heading;
    const heading = withAskFirst(stored, tool.name, groups);
    // A row with no choice of its own: an action Universe starts on its own choice (Run a workflow asks first) is judged by it here too,
    // so a heading moved since the rows were last brought up to date never makes it looser for a moment
    // Universe's choice (a starting choice, or the ask-first hold of D2, heldChoice) is worked out from the heading read with it (never the one
    // saved before the heading last moved); a person's choice is theirs as saved. An Off the action had from its stored heading before the
    // rule raised it, with no choice of its own, stays Off, as the sync keeps it (as the person's own Off)
    const universe = !tool.settingByPerson && (!!startsOn(toolkit, tool.name) || isAskFirstAction(tool.name, groups));
    const inherited = heading !== stored && tool.setting === null ? settings[stored] : null;
    // A choice Universe held that it holds no longer (the App left the money and social groups, the rows not synced yet) is not one
    const own = universe ? heldChoice(toolkit, tool.name, heading, settings, groups, inherited) : tool.settingByPerson ? (tool.setting as Setting | null) : null;
    // A heading the rule made stricter than the stored one: never looser than that heading's setting, whatever was chosen under the old one
    const setting = heading === stored ? effectiveSetting(own, heading, settings) : stricterSetting(effectiveSetting(own, heading, settings), settings[heading])!;
    const verdict = judged(tool.name, tool.description, { title: tool.title ?? tool.name, heading, setting }, tool.settingByPerson ? (tool.setting as Setting | null) : null);
    const key = slugKey(tool.name);
    const before = rows.get(key);
    rows.set(key, before ? { ...verdict, ...before, heading: stricterHeading(before.heading, verdict.heading), setting: stricterSetting(before.setting, verdict.setting)! } : verdict);
  }
  // Past the rows: the App's own list, read only when the grant holds part of it
  const listed = new Map<string, { title: string; description: string | null; heading: Heading }>();
  if (server.toolsCut) {
    for (const row of await prisma.appAction.findMany({ where: { toolkit }, select: { slug: true, title: true, description: true, heading: true }, orderBy: [{ position: 'asc' }, { slug: 'asc' }] })) {
      const key = slugKey(row.slug);
      const before = listed.get(key);
      const heading = withAskFirst(row.heading as Heading, row.slug, groups);
      listed.set(key, before ? { ...before, heading: stricterHeading(before.heading, heading) } : { title: row.title, description: row.description, heading });
    }
  }
  let noted = false;
  return {
    toolkit,
    knows(slug: string): boolean {
      const key = slugKey(slug);
      return rows.has(key) || listed.has(key) || !!ownActionList(toolkit)?.some((action) => slugKey(action.slug) === key);
    },
    judge(slug: string): ActionVerdict {
      const key = slugKey(slug);
      const row = rows.get(key);
      if (row) return { slug, ...row };
      const known = listed.get(key);
      if (known) return judged(slug, known.description, { slug, title: known.title, heading: known.heading, setting: heldChoice(toolkit, slug, known.heading, settings, groups) ?? settings[known.heading] });
      // Universe's own list knows it even when the saved list does not have it yet (a release's new action, before its list is saved)
      const ownAction = ownActionList(toolkit)?.find((action) => slugKey(action.slug) === key);
      if (ownAction) {
        const heading = withAskFirst(ownAction.heading, ownAction.slug, groups);
        return judged(slug, null, { slug, title: ownAction.title, heading, setting: heldChoice(toolkit, ownAction.slug, heading, settings, groups) ?? settings[heading] });
      }
      if (!noted) {
        noted = true;
        void noteUnknownAction(toolkit);
      }
      // Sorted by its name, and held by the ask-first rule (D2) like any action of the App, so an action with no row is never looser
      const heading = withAskFirst(nameRule(slug) ?? 'deletesOrSends', slug, groups);
      return judged(slug, null, { slug, title: slug, heading, setting: heldChoice(toolkit, slug, heading, settings, groups) ?? settings[heading] });
    },
  };
}
