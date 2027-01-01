import { randomBytes } from 'crypto';
import { Prisma, type AppCatalogEntry } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { isAllowedServerUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';
import { headerProblem } from '@/lib/mcp/header-text';
import { signInOf } from '@/lib/mcp/sign-in-of';
import { forgetCodesEndedBefore, forgetCodesEndedOf, type UsedClient } from '@/lib/app-codes-ended';
import { connectWords } from '@/lib/app-demand-words';
import { addedWords } from '@/lib/added-apps/words';
import { sameSite } from '@/lib/mcp/sites';
import { prepareSignIn, type PreparedSignIn } from '@/lib/app-own-sign-in';
import { removeCatalogEntry } from '@/lib/app-catalog';
import { endApprovalsForServers } from '@/lib/bot-actions';
import { looseName } from '@/lib/app-same';
import { listAppTools, McpCallError, type ListedTool, type ServerAuth } from '@/lib/added-apps/mcp';
import { ADDED_ACCESS, MAX_ACTIONS, MAX_PRICE_MICROS, distinctOffers, readActions, type AddedAccess, type AddedAction } from '@/lib/added-apps/values';

/**
 * Apps a super admin adds on the Apps page, with no code change: an address, who makes it, what it is best for, how people use it and,
 * when Universe's key is used, what each use costs. Each is an entry of the list a super admin keeps (`app_catalog_entries`), so people
 * connect it like any other App and every Brick can offer it.
 */

const CHECK_MS = 20_000;

const address = z.string().trim().min(1).max(2_000);
const key = z.string().trim().max(2_000);
const prices = z.record(z.string().max(255), z.number().int().min(0).max(MAX_PRICE_MICROS));
const words = {
  name: z.string().trim().min(1).max(60),
  company: z.string().trim().max(120),
  blurb: z.string().trim().min(1).max(200),
};

export const checkSchema = z.object({ serverUrl: address, access: z.enum([...ADDED_ACCESS, 'none'] as const), key: key.optional(), id: z.string().max(64).optional() }).strict()
  .refine((input) => input.access !== 'none' || (!!input.id && !input.key));

export const addSchema = z
  .object({
    ...words,
    company: words.company.optional(),
    serverUrl: address,
    access: z.enum(ADDED_ACCESS),
    key: key.optional(),
    prices: prices.optional(),
    clientId: z.string().trim().max(500).optional(),
    clientSecret: z.string().trim().max(2_000).optional(),
    /** Where the super admin was shown that sign-ins finish: nothing is saved when the address now says another host. */
    tokenHost: z.string().max(260).optional(),
    /** This Add's own id, made when the sheet opens: sent again, it is answered with the App it made and nothing more is made. */
    requestId: z.string().trim().min(8).max(64),
  })
  .strict()
  .refine((input) => !input.clientSecret || !!input.clientId, { path: ['clientId'] });

/** How people use an App is chosen when it is added: people's connections are made that way, so changing it is removing and adding. */
export const changeSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    company: words.company.optional(),
    blurb: words.blurb.optional(),
    serverUrl: address.optional(),
    key: key.optional(),
    prices: prices.optional(),
    clientId: z.string().trim().max(500).optional(),
    clientSecret: z.string().trim().max(2_000).optional(),
    tokenHost: z.string().max(260).optional(),
    /** Read what the App can do again (it gained or changed an action). */
    recheck: z.boolean().optional(),
    /** The App as the super admin was shown it: a change to an App that has changed since is refused, never written over it. */
    revision: z.string().max(40),
  })
  .strict()
  .refine((input) => !input.clientSecret || !!input.clientId, { path: ['clientId'] });

export interface CheckedAction {
  name: string;
  title: string;
  description: string | null;
}

export type CheckOutcome =
  /** `tokenHost` gets each sign-in's code and the client secret; `tokenElsewhere` when that is another site than the sign-in page. */
  | { status: 'reached'; actions: CheckedAction[]; signIn: boolean; needsKey: boolean; tokenHost?: string; tokenElsewhere?: boolean }
  | { status: 'refused'; message: string };

export interface AddedAppView {
  id: string;
  key: string;
  name: string;
  company: string;
  blurb: string;
  serverUrl: string;
  /** `none`: an entry made through the older list that needs no sign-in. */
  access: AddedAccess | 'none';
  hasKey: boolean;
  actions: { name: string; title: string; description: string | null; priceMicros: number }[];
  /** Goes with a change, so it is only ever made to the App as it was shown. */
  revision: string;
}

export type SaveOutcome = { status: 'saved'; app: AddedAppView } | { status: 'refused' | 'conflict'; message: string } | { status: 'gone' };

const refused = (message: string) => ({ status: 'refused' as const, message });

function accessOf(entry: Pick<AppCatalogEntry, 'access' | 'authType'>): AddedAppView['access'] {
  if (entry.access === 'signin' || entry.access === 'own_key' || entry.access === 'universe') return entry.access;
  return entry.authType === 'oauth' ? 'signin' : 'none';
}

const view = (entry: AppCatalogEntry): AddedAppView => ({
  id: entry.id,
  key: entry.key,
  name: entry.name,
  company: entry.company ?? '',
  blurb: entry.blurb,
  serverUrl: entry.serverUrl,
  access: accessOf(entry),
  hasKey: !!entry.universeKey,
  actions: readActions(entry.actions).map((action) => ({ name: action.name, title: action.title, description: action.description, priceMicros: action.priceMicros })),
  revision: entry.updatedAt.toISOString(),
});

const changed = { status: 'conflict' as const, message: addedWords.changed };

/** What an Add that was already made is answered with: the App it made, when it asks for that same App; anything else is not saved, and says so. */
function addedBefore(entry: AppCatalogEntry, input: z.infer<typeof addSchema>): SaveOutcome {
  const codes = entry.authConfig ? (JSON.parse(decryptApiKey(entry.authConfig)) as { clientId?: unknown; clientSecret?: unknown }) : null;
  const same =
    entry.name === input.name &&
    (entry.company ?? '') === (input.company ?? '') &&
    entry.blurb === input.blurb &&
    entry.serverUrl === input.serverUrl &&
    entry.access === input.access &&
    (input.access !== 'universe' || (readActions(entry.actions).every((action) => (input.prices ?? {})[action.name] === action.priceMicros) && (entry.universeKey ? decryptApiKey(entry.universeKey) : '') === (input.key ?? ''))) &&
    (!input.clientId || (codes?.clientId === input.clientId && (codes.clientSecret ?? '') === (input.clientSecret ?? '')));
  return same ? { status: 'saved', app: view(entry) } : { status: 'conflict', message: addedWords.addedAlready };
}

/** The Apps added from Orbit (an App's own sign-in, chosen from the directory, is not one: it has its own place on the page). */
export async function listAddedApps(): Promise<AddedAppView[]> {
  return (await prisma.appCatalogEntry.findMany({ where: { ownSignIn: false }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })).map(view);
}

/** Only a public https address: a key or a sign-in is sent there. */
function addressProblem(serverUrl: string): string | null {
  try {
    if (new URL(serverUrl).protocol !== 'https:') return 'Use an https address.';
  } catch {
    return 'That isn’t a web address. Check it and try again.';
  }
  return isAllowedServerUrl(serverUrl) ? null : 'That isn’t a public web address. Check it and try again.';
}

/** A name in an address that says its value is a key: `?apiKey=…`, `#token=…`. */
const KEY_NAME = /(^|[-_.])(key|sig|auth|pass)$|key$|token|secret|password|passwd|credential|signature|authorization/i;

/** True when an address carries a way in: a name and password before the host, or a key among its parameters. */
function carriesKey(serverUrl: string): boolean {
  const url = new URL(serverUrl);
  const names = [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()];
  return !!url.username || !!url.password || names.some((name) => KEY_NAME.test(name));
}

/** With Universe's key, the key goes in its own box, where it is encrypted and never shown; never inside the address. */
function universeAddressProblem(serverUrl: string): string | null {
  return carriesKey(serverUrl) ? 'Take the key out of the address and put it in Universe’s key.' : null;
}

const UNREACHED = 'We couldn’t reach it. Check the address is complete.';
const NOT_MCP = 'This address answered, but it isn’t an MCP server.';

/** Reads what the App can do with Universe's key, trying the two usual ways a key is sent. */
async function readWithKey(serverUrl: string, secret: string | null): Promise<{ tools: ListedTool[]; authType: ServerAuth } | { message: string }> {
  if (secret) {
    const problem = headerProblem({ authType: 'bearer', authValue: secret });
    if (problem) return { message: 'That key has a character that can’t be sent. Paste it again.' };
  }
  const ways: ServerAuth[] = secret ? ['bearer', 'api-key'] : ['none'];
  for (const authType of ways) {
    try {
      return { tools: await listAppTools({ url: serverUrl, authType, key: secret }, { timeoutMs: CHECK_MS }), authType };
    } catch (error) {
      if (!(error instanceof McpCallError)) throw error;
      if (error.kind === 'unauthorized') continue;
      return { message: error.kind === 'unreached' ? UNREACHED : NOT_MCP };
    }
  }
  return { message: secret ? 'It didn’t take this key.' : 'It asks for a key. Add Universe’s key.' };
}

const shown = (tool: ListedTool): CheckedAction => ({ name: tool.name, title: tool.title ?? tool.name, description: tool.description });

/** Why the sign-in of an App added here could not be set up. */
function whyNot(prepared: Exclude<PreparedSignIn, { status: 'ok' }>, name: string, cannot: 'added' | 'used'): string {
  if (prepared.status === 'refused' || prepared.status === 'changed') return prepared.message;
  if (prepared.status === 'register') return `${name} needs a Client ID. Add it under Advanced.`;
  return `Its sign-in page isn’t secure (https), so it can’t be ${cannot}.`;
}

/** "Reached": what is at the address, before anything is saved. */
export async function checkApp(input: z.infer<typeof checkSchema>): Promise<CheckOutcome> {
  const problem = addressProblem(input.serverUrl) ?? (input.access === 'universe' ? universeAddressProblem(input.serverUrl) : null);
  if (problem) return refused(problem);
  // Only existing entries from the older list may be checked without credentials.
  if (input.access === 'none') {
    const entry = await prisma.appCatalogEntry.findUnique({ where: { id: input.id }, select: { access: true, authType: true } });
    if (!entry || accessOf(entry) !== 'none') return refused(addedWords.changed);
  }
  if (input.access === 'signin') {
    let found = null;
    // An address that cannot be asked just now is not said to have no sign-in
    let unreachable = false;
    try {
      // The same look saving takes, so what is checked is what can be saved
      found = await signInOf(input.serverUrl, (url, init) => pinnedFetch(url, init), { onUnreachable: () => (unreachable = true) });
    } catch {
      found = null;
      unreachable = true;
    }
    if (!found) return refused(unreachable ? connectWords.refusals.unchecked() : 'We couldn’t find a sign-in at this address.');
    return { status: 'reached', actions: [], signIn: true, needsKey: false, tokenHost: new URL(found.tokenUrl).host, tokenElsewhere: !sameSite(found.authorizeUrl, found.tokenUrl) };
  }
  // Editing an App: the key it already has stands when none is typed, but only for the address it was saved with
  let secret = input.access === 'universe' ? input.key?.trim() || null : null;
  if (!secret && input.access === 'universe' && input.id) {
    const entry = await prisma.appCatalogEntry.findUnique({ where: { id: input.id }, select: { serverUrl: true, universeKey: true } });
    if (entry?.universeKey && entry.serverUrl === input.serverUrl) secret = decryptApiKey(entry.universeKey);
  }
  if (input.access === 'own_key') {
    // People's own keys come later: without one, an App may only say that it wants one
    try {
      const tools = await listAppTools({ url: input.serverUrl, authType: 'none', key: null }, { timeoutMs: CHECK_MS });
      return { status: 'reached', actions: tools.map(shown), signIn: false, needsKey: false };
    } catch (error) {
      if (!(error instanceof McpCallError)) throw error;
      if (error.kind === 'unauthorized') return { status: 'reached', actions: [], signIn: false, needsKey: true };
      return refused(error.kind === 'unreached' ? UNREACHED : NOT_MCP);
    }
  }
  const read = await readWithKey(input.serverUrl, secret);
  if ('message' in read) return refused(read.message);
  return { status: 'reached', actions: read.tools.map(shown), signIn: false, needsKey: false };
}

/** What the App can do now, with the price set for each. Every action needs one: a new one is never offered as free without being seen. */
function priced(tools: ListedTool[], set: Record<string, number>, previous: AddedAction[] = []): AddedAction[] | string {
  if (tools.length === 0) return 'It doesn’t say it can do anything yet.';
  if (tools.length > MAX_ACTIONS) return `It can do more than ${MAX_ACTIONS} things, which is more than can be priced here.`;
  if (tools.some((tool) => !Object.prototype.hasOwnProperty.call(set, tool.name))) return 'What it can do has changed. Check it again and set each price.';
  const versions = new Map(previous.map((action) => [action.name, action.nameVersion]));
  return tools.map((tool) => ({
    name: tool.name,
    nameVersion: versions.get(tool.name) ?? 2,
    title: tool.title ?? tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    priceMicros: set[tool.name],
  }));
}

const json = (actions: AddedAction[]) => actions as unknown as Prisma.InputJsonValue;

/** A key of its own, apart from the directory's Apps: `ours-` and the name, with a number when that is taken. */
const keyFor = (name: string, attempt: number): string => {
  const base = `ours-${looseName(name).slice(0, 40) || randomBytes(4).toString('hex')}`;
  return attempt === 0 ? base : `${base}-${attempt + 1}`;
};

export async function addApp(input: z.infer<typeof addSchema>): Promise<SaveOutcome> {
  const before = await prisma.appCatalogEntry.findUnique({ where: { requestId: input.requestId } });
  if (before) return addedBefore(before, input);
  const problem = addressProblem(input.serverUrl) ?? (input.access === 'universe' ? universeAddressProblem(input.serverUrl) : null);
  if (problem) return refused(problem);
  const data: Omit<Prisma.AppCatalogEntryCreateInput, 'key'> = {
    requestId: input.requestId,
    name: input.name,
    company: input.company || null,
    blurb: input.blurb,
    serverUrl: input.serverUrl,
    access: input.access,
    authType: 'bearer',
  };
  if (input.access === 'signin') {
    const prepared = await prepareSignIn(input.name, input.serverUrl, { clientId: input.clientId ?? '', clientSecret: input.clientSecret ?? '', acceptInsecure: false, tokenHost: input.tokenHost });
    if (prepared.status !== 'ok') return refused(whyNot(prepared, input.name, 'added'));
    data.authType = 'oauth';
    data.authConfig = encryptApiKey(prepared.authConfig);
  }
  if (input.access === 'universe') {
    const secret = input.key?.trim() || null;
    const read = await readWithKey(input.serverUrl, secret);
    if ('message' in read) return refused(read.message);
    const actions = priced(read.tools, input.prices ?? {});
    if (typeof actions === 'string') return refused(actions);
    data.authType = read.authType;
    data.universeKey = secret ? encryptApiKey(secret) : null;
    data.actions = json(actions);
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const catalogKey = keyFor(input.name, attempt);
      if (!distinctOffers(catalogKey, readActions(data.actions))) return refused(addedWords.saveFailed);
      const entry = await prisma.appCatalogEntry.create({ data: { ...data, key: catalogKey } });
      return { status: 'saved', app: view(entry) };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      // The same Add, sent twice at once: the other one made it
      const made = await prisma.appCatalogEntry.findUnique({ where: { requestId: input.requestId } });
      if (made) return addedBefore(made, input);
    }
  }
  return refused('There are too many Apps with this name. Give it another name.');
}

export async function changeApp(id: string, input: z.infer<typeof changeSchema>): Promise<SaveOutcome> {
  const entry = await prisma.appCatalogEntry.findFirst({ where: { id, ownSignIn: false } });
  if (!entry) return { status: 'gone' };
  if (entry.updatedAt.toISOString() !== input.revision) return changed;
  // How people use it, as the page shows it: an entry from the older list says nothing and is read from how it signs in
  const way = accessOf(entry);
  if (input.clientId && way !== 'signin') return refused(addedWords.noSignIn);
  const data: Prisma.AppCatalogEntryUpdateInput = {
    ...(input.name ? { name: input.name } : {}),
    ...(input.company !== undefined ? { company: input.company || null } : {}),
    ...(input.blurb ? { blurb: input.blurb } : {}),
  };
  const serverUrl = input.serverUrl ?? entry.serverUrl;
  const moved = serverUrl !== entry.serverUrl;
  if (moved) {
    const problem = addressProblem(serverUrl) ?? (entry.access === 'universe' ? universeAddressProblem(serverUrl) : null);
    if (problem) return refused(problem);
    data.serverUrl = serverUrl;
  }

  /** Codes a super admin typed in: what was said about older ones ends with this save */
  let typedCodes: UsedClient | null = null;
  if (way === 'signin' && (moved || input.clientId)) {
    const prepared = await prepareSignIn(input.name ?? entry.name, serverUrl, { clientId: input.clientId ?? '', clientSecret: input.clientSecret ?? '', acceptInsecure: false, tokenHost: input.tokenHost });
    if (prepared.status !== 'ok') return refused(whyNot(prepared, input.name ?? entry.name, 'used'));
    data.authConfig = encryptApiKey(prepared.authConfig);
    data.authType = 'oauth';
    data.access = 'signin';
    if (input.clientId) typedCodes = JSON.parse(prepared.authConfig) as UsedClient;
  }

  if (entry.access === 'universe') {
    const before = readActions(entry.actions);
    const set = input.prices ?? Object.fromEntries(before.map((action) => [action.name, action.priceMicros]));
    const typed = input.key?.trim() || null;
    let actions: AddedAction[] | string;
    if (moved || typed || input.recheck) {
      // The saved key is only ever sent to the address it was saved for: a new address needs it typed again
      if (moved && entry.universeKey && !typed) return refused('Add the key again for the new address.');
      const secret = typed ?? (entry.universeKey ? decryptApiKey(entry.universeKey) : null);
      const read = await readWithKey(serverUrl, secret);
      if ('message' in read) return refused(read.message);
      actions = priced(read.tools, set, before);
      data.authType = read.authType;
      if (typed) data.universeKey = encryptApiKey(typed);
    } else {
      // Only the words or the prices changed: what it can do stays as it was saved, whether or not the App answers right now
      actions = before.map((action) => ({ ...action, priceMicros: set[action.name] ?? action.priceMicros }));
    }
    if (typeof actions === 'string') return refused(actions);
    if (!distinctOffers(entry.key, actions)) return refused(addedWords.saveFailed);
    data.actions = json(actions);
  }

  const saved = await prisma.$transaction(async (tx) => {
    // Asking the App took its time: the row is held and read again, so another save made meanwhile is never written over
    await tx.$queryRaw`SELECT "id" FROM "app_catalog_entries" WHERE "id" = ${id} FOR UPDATE`;
    const current = await tx.appCatalogEntry.findUnique({ where: { id } });
    if (!current || current.updatedAt.getTime() !== entry.updatedAt.getTime()) return current ? ('changed' as const) : ('gone' as const);
    const updated = await tx.appCatalogEntry.update({ where: { id }, data });
    // A higher price, or a new paid action, is something nobody said yes to yet
    const was = new Map(readActions(current.actions).map((action) => [action.name, action.priceMicros]));
    if (updated.access === 'universe' && readActions(updated.actions).some((action) => action.priceMicros > (was.get(action.name) ?? 0))) await askAgain(tx, updated.key);
    if (typedCodes) {
      await forgetCodesEndedOf(updated.key, typedCodes, tx);
      await forgetCodesEndedBefore(updated.key, typedCodes, tx);
    }
    return updated;
  });
  if (saved === 'gone') return { status: 'gone' };
  if (saved === 'changed') return changed;
  return { status: 'saved', app: view(saved) };
}

/** A price went up: every remembered approval and every waiting card for this App ends, on every Brick that uses it, so it asks again. */
async function askAgain(tx: Prisma.TransactionClient, entryKey: string): Promise<void> {
  const grants = await tx.botMcpServer.findMany({ where: { connection: { catalogKey: entryKey, source: 'universe' } }, select: { id: true } });
  if (grants.length === 0) return;
  const ids = grants.map((grant) => grant.id);
  await tx.botMcpServer.updateMany({ where: { id: { in: ids } }, data: { policyRevision: { increment: 1 } } });
  await endApprovalsForServers(tx, ids);
}

/**
 * Takes an added App away. A `universe` App stops for everyone who connected it (there is nothing of theirs in it). An App people signed
 * in to with their own account or key stays theirs, as a removed entry of the list always did.
 */
export async function removeApp(id: string): Promise<boolean> {
  return removeCatalogEntry(id);
}
