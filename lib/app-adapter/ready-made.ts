import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { isSharedOnMapBot } from '@/lib/map-share';
import { getAdapter, AdapterError, type LinkAnswer } from '@/lib/app-adapter';
import { resolveApp, resolveAppNow, resolveOnApp, pricedOwn, capExemptConnection } from '@/lib/provider-apps/resolve';
import { connectKindFor } from '@/lib/provider-apps/connect-kind';
import { connectableForPerson } from '@/lib/provider-apps/directory';
import { providerDetail } from '@/lib/provider-apps/detail';
import { createConnection } from '@/lib/app-connections';
import { confirmReadyMade } from '@/lib/app-adapter/confirm';
import { getMeterSettings } from '@/lib/meter';
import { recordAppUseWithinCap } from '@/lib/app-use-cap';
import { personKeyOf } from '@/lib/meter-values';
import { priceCall } from '@/lib/composio-rates';
import { readComposioBilling } from '@/lib/composio-billing';
import { truncateDetail, MAX_TOOL_PAGES } from '@/lib/mcp/test-result';
import { linkJson } from '@/lib/app-adapter/link-json';
import { answerCodeJobCall, boundAppAnswer, isCodeJobTool, sandboxRefusal, withCodeJobTools } from '@/lib/workbench/link';
import { touchesSandbox } from '@/lib/workbench/values';
import { getGitHubApp } from '@/lib/github/app';
import { appCallIsPaused } from '@/lib/capability-pause';
import { routeForRun, type RunRoute } from '@/lib/app-routes';
import type { OwnAppVersion } from '@/lib/app-routes/own-versions';
import { actionJudgeFor, slugKey } from '@/lib/app-actions/grant';
import { askedFirst, askedFirstWords, sharedJudgeFor } from '@/lib/app-actions/share-guard';
import { ensureAppActions, noteUnknownAction } from '@/lib/app-actions/catalog';
import { setupNowIn } from '@/lib/app-adapter/settings';
import { effectiveConnect } from '@/lib/provider-apps/values';
import { ownActionList } from '@/lib/github/actions';
import { actionsOfCall, asMapBrickReads, linkToolInBatch, neverOnMapBrick, NOT_ON_MAP_BRICK_WORDS, offActions, offWords, refusalAnswer, toolsOfCall, withoutOffActions } from '@/lib/app-actions/link-guard';

/**
 * Ready-made apps through the adapter (game #2001, step 8). Everything here answers "not there" while the adapter is off (no
 * COMPOSIO_API_KEY), so nothing of it shows anywhere until the key is set. Connecting an app never makes a computer.
 *
 * Which apps, and the adapter's sign-in setup for each, are a super admin setting (settings.ts), never in code.
 */

/**
 * What a person may know of the ready-made apps, for game clients that ask for the short list: the Apps that connect with one tap or
 * with nothing (a key or a setup needs the directory's page), and the person's own connection when they have one, whatever the App is.
 * Empty while the adapter is off.
 */
export async function listReadyMadeForPerson(ownerId: string): Promise<{ key: string; name: string; connectionId: string | null }[]> {
  if (!getAdapter()) return [];
  const apps = await connectableForPerson(ownerId);
  // Once Universe's own GitHub App is made, GitHub is connected through it (game #2041), not offered here any more
  const ownGitHub = !!(await getGitHubApp());
  return apps.filter((app) => !(ownGitHub && app.key === 'github'));
}

/**
 * "Connect" on a ready-made app: starts the person's sign-in on the provider's own page and makes the connection (theirs alone,
 * source `ready_made`), whose link is the person's own at the provider. Null when the adapter is off or the app is not listed or
 * is off: the same answer as an app that does not exist. Asked again, the person's existing connection is returned if they finished signing in; if they did not (they closed the page, or it expired), the
 * sign-in starts again and a fresh `redirectUrl` comes back for the same connection.
 */
export async function connectReadyMade(ownerId: string, key: string, returnUrl: string): Promise<{ id: string; redirectUrl: string | null; created: boolean } | { needsSetup: true } | null> {
  const adapter = getAdapter();
  if (!adapter) return null;
  const app = await resolveOnApp(key);
  if (!app) return null;
  // Once Universe's own GitHub App is made, no NEW ready-made GitHub connection is started (game #2041); an older one is still
  // looked up below, so a person whose sign-in was lost can still recover it
  const ownGitHub = key === 'github' && !!(await getGitHubApp());
  // One person's connect of one app at a time: the lock is taken before looking for an existing connection and held until the
  // connection is saved, so a second tap at the same moment waits, then finds the first one's connection, instead of opening a
  // second account at the provider that nothing would ever use
  let createFailed = false;
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ready-made:${ownerId}:${key}`}, 0))`;
        // How the App connects, read again here with its row of the list of Apps held: a read of that list that changes it waits for this
        // connect to be saved (and then clears what it must, lib/provider-apps/refresh.ts), and one that changed it first is seen here.
        // So a connection is never confirmed with no account once the App needs a sign-in. (An App a super admin added by hand has no row.)
        const listed = await tx.$queryRaw<{ connect: string }[]>`SELECT "connect" FROM "provider_apps" WHERE "key" = ${key} FOR SHARE`;
        const base = listed[0]?.connect ?? app.baseConnect;
        // The setup as saved now, with its row held too (never the one read with the App before the lock, nor one this process kept): a setup
        // taken away in between means the App needs it again, and no sign-in is started with the removed one
        const authConfigId = base === 'none' ? null : await setupNowIn(tx, key);
        const connect = effectiveConnect(base, authConfigId !== null);
        // How the connection is made, kept on it so that its price follows that and not a setup a super admin puts in place (or takes away) later:
        // a sign-in through a super admin's own setup is 'setup'. This is never the key path (connectReadyMadeWithKey is): an App that reads as a key
        // App here (its kind changed after the route checked) is still connected by a sign-in, and is never saved as 'key' (which is never capped)
        const madeKind = connect === 'none' ? ('none' as const) : authConfigId !== null ? ('setup' as const) : ('signIn' as const);
        const existing = await tx.appConnection.findFirst({ where: { ownerId, providerToolkit: key } });
        // An App that needs a one-time setup that is not done (it came to need one after the route checked): no sign-in is started for it. A
        // connection that is signed in already stays as it is.
        if (connect === 'setup') {
          if (existing?.providerAccountId && !existing.signInLostAt && (await confirmReadyMade(existing, tx))) return { id: existing.id, redirectUrl: null, created: false };
          return { needsSetup: true as const };
        }
        if (existing) return await restartIfNotSignedIn(ownerId, existing, key, returnUrl, adapter, tx, authConfigId, madeKind);
        if (ownGitHub) return null;

        // An App that needs no sign-in has no sign-in setup at the provider (asking for one is refused for it) and no account: its link is made
        // with no account named, and the connection is confirmed at once, with nothing to send the person to
        if (connect === 'none') {
          const link = await adapter.appLink({ person: ownerId, toolkits: [key] });
          try {
            const connection = await createConnection(ownerId, { name: app.name, serverUrl: link.url, authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: key, providerAccountId: null, connectKind: 'none' }, tx);
            await tx.appConnection.update({ where: { id: connection.id }, data: { providerConfirmedAt: new Date() } });
            return { id: connection.id, redirectUrl: null, created: true as boolean };
          } catch (error) {
            createFailed = true;
            throw error;
          }
        }

        const start = await adapter.startConnect({ person: ownerId, toolkit: key, returnUrl, authConfigId });
        const link = await adapter.appLink({ person: ownerId, toolkits: [key], accounts: { [key]: start.providerAccountId } });
        try {
          const connection = await createConnection(ownerId, {
            name: app.name,
            serverUrl: link.url,
            // No sign-in method and no headers stored, ever: the link needs the provider key, which only Orbit holds and sends itself
            // (callLink), so it is never written to a row, a screen or the bot server
            authType: 'none',
            authConfig: undefined,
            source: 'ready_made',
            providerToolkit: key,
            providerAccountId: start.providerAccountId,
            // How it was made: later pricing and the monthly ceiling follow this, whatever the App's kind becomes
            connectKind: madeKind,
          }, tx);
          return { id: connection.id, redirectUrl: start.redirectUrl, created: true as boolean };
        } catch (error) {
          // A failed statement has already ended the transaction, so nothing more is read inside it: the error leaves, and the
          // lookup below runs after the rollback
          createFailed = true;
          throw error;
        }
      },
      { maxWait: 15_000, timeout: 90_000 },
    );
  } catch (error) {
    if (!createFailed) throw error;
    // Anything else that made it first (read outside the transaction, after it rolled back)
    const again = await prisma.appConnection.findFirst({ where: { ownerId, providerToolkit: key } });
    if (again) return { id: again.id, redirectUrl: null, created: false as boolean };
    throw error;
  }
}

/** How the App connects for a person now (`null`: not listed, turned off, or the adapter is off). One row read by its key. */
export async function connectKindOf(key: string): Promise<'none' | 'signIn' | 'key' | 'setup' | null> {
  if (!getAdapter()) return null;
  return (await resolveOnApp(key))?.connect ?? null;
}

export type KeyConnectOutcome =
  | { status: 'done'; id: string; created: boolean }
  /** Not listed or turned off, or not an App that takes a person's own key. */
  | { status: 'gone' | 'wrong_kind' | 'unavailable' | 'refused' }
  /** The fields do not fit what the App asks for: only the fields' NAMES come back, never a value. */
  | { status: 'invalid'; fields: string[] };

const FIELD_VALUE_MAX = 4_000;
const FIELDS_MAX = 10;

/**
 * "Connect" on an App the person uses with their OWN key (or token, or login). The typed fields go straight to the provider as they are:
 * they are never written to a row, a log, an error or an answer, here or anywhere (the route's body is also kept out of error reports,
 * lib/sentry-private.ts). The connection that is made is theirs alone, like any ready-made one; its link is the person's own at the provider.
 * Asked again for an App already connected and working, the connection is returned and the fields are not sent anywhere; one that was lost
 * (the key was refused) is made again with the new fields.
 */
export async function connectReadyMadeWithKey(ownerId: string, key: string, fields: unknown): Promise<KeyConnectOutcome> {
  const adapter = getAdapter();
  if (!adapter?.connectWithKey) return { status: 'gone' };
  const app = await resolveOnApp(key);
  if (!app) return { status: 'gone' };
  if (app.connect !== 'key') return { status: 'wrong_kind' };
  // Working already: nothing is asked of the person or sent to the provider. A connection that names no account (made while the App needed
  // no sign-in) never is, whatever it says it is confirmed for: the key is asked for and saved.
  const had = await prisma.appConnection.findFirst({ where: { ownerId, providerToolkit: key } });
  if (had?.providerAccountId && !had.signInLostAt && (await confirmReadyMade(had))) return { status: 'done', id: had.id, created: false };
  const detail = await providerDetail(key);
  if (!detail || !detail.keyScheme) return { status: 'unavailable' };
  // Only the fields the App asks for, each text, the required ones filled in
  const given = fields && typeof fields === 'object' && !Array.isArray(fields) ? (fields as Record<string, unknown>) : null;
  if (!given || Object.keys(given).length > FIELDS_MAX) return { status: 'invalid', fields: detail.keyFields.filter((field) => field.required).map((field) => field.name) };
  const known = new Set(detail.keyFields.map((field) => field.name));
  const problems = new Set<string>();
  let unknownGiven = false;
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(given)) {
    // A name the App does not ask for is refused too, but never echoed (it is typed text)
    if (!known.has(name)) unknownGiven = true;
    else if (typeof value !== 'string' || value.length > FIELD_VALUE_MAX) problems.add(name);
    else if (value.trim()) clean[name] = value.trim();
  }
  for (const field of detail.keyFields) if (field.required && !clean[field.name]) problems.add(field.name);
  if (problems.size > 0 || unknownGiven) return { status: 'invalid', fields: [...problems] };

  const scheme = detail.keyScheme;
  let createFailed = false;
  // The account made at the provider with these fields, until it is saved: one that is not saved holds the person's key and nothing uses it,
  // so it is removed again. And the account a new key replaced, removed once the new one is saved.
  let madeAccount: string | null = null;
  let replacedAccount: string | null = null;
  try {
    const outcome = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ready-made:${ownerId}:${key}`}, 0))`;
        // How the App connects, read again now with its row of the list of Apps held (as connectReadyMade does): the App read above, before
        // this connect waited for its turn, may be older than a read of the list saved since. One that no longer takes a person's own key is
        // answered so before any field is sent anywhere. (An App a super admin added by hand has no row; a setup never makes an App a key App
        // or stops it being one, effectiveConnect, so only the row's own kind decides.)
        const listed = await tx.$queryRaw<{ connect: string }[]>`SELECT "connect" FROM "provider_apps" WHERE "key" = ${key} FOR SHARE`;
        if ((listed[0]?.connect ?? app.baseConnect) !== 'key') return { status: 'wrong_kind' as const };
        const existing = await tx.appConnection.findFirst({ where: { ownerId, providerToolkit: key } });
        // Working already: nothing is sent to the provider
        if (existing?.providerAccountId && !existing.signInLostAt && (await confirmReadyMade(existing, tx))) return { status: 'done' as const, id: existing.id, created: false };
        let made: { providerAccountId: string; active: boolean };
        try {
          made = await adapter.connectWithKey!({ person: ownerId, toolkit: key, scheme, fields: clean });
        } catch (error) {
          // The provider answered no to these fields (a 4xx other than "too many", "payment required" and a refused key of Orbit's own): said to the person; anything else is the provider being unavailable. Only the status is read, never a body.
          const status = error instanceof AdapterError ? error.status : undefined;
          if (status !== undefined && status >= 400 && status < 500 && status !== 429 && status !== 402 && status !== 401 && status !== 403) return { status: 'refused' as const };
          console.error('[ReadyMade] Could not connect with a key:', error instanceof AdapterError ? `provider answered ${status ?? 'nothing'}` : 'failed');
          return { status: 'unavailable' as const };
        }
        madeAccount = made.providerAccountId;
        const link = await adapter.appLink({ person: ownerId, toolkits: [key], accounts: { [key]: made.providerAccountId } });
        const confirmedAt = made.active ? new Date() : null;
        if (existing) {
          if (existing.providerAccountId && existing.providerAccountId !== made.providerAccountId) replacedAccount = existing.providerAccountId;
          await tx.appConnection.update({
            where: { id: existing.id },
            data: { serverUrl: link.url, providerAccountId: made.providerAccountId, providerConfirmedAt: confirmedAt, signInLostAt: null, signInLostStatus: null, noAnswerAt: null, reconnectedAt: new Date(), connectKind: 'key' },
          });
          return { status: 'done' as const, id: existing.id, created: false };
        }
        try {
          const connection = await createConnection(ownerId, { name: app.name, serverUrl: link.url, authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: key, providerAccountId: made.providerAccountId, connectKind: 'key' }, tx);
          if (confirmedAt) await tx.appConnection.update({ where: { id: connection.id }, data: { providerConfirmedAt: confirmedAt } });
          return { status: 'done' as const, id: connection.id, created: true };
        } catch (error) {
          createFailed = true;
          throw error;
        }
      },
      { maxWait: 15_000, timeout: 90_000 },
    );
    if (replacedAccount) await adapter.dropConnectedAccount?.(replacedAccount);
    return outcome;
  } catch (error) {
    // Nothing was saved, so the account just made is removed, unless the row names it after all (a commit can fail after it went
    // through); a row that cannot be read back is not proof either way, and the account is kept rather than removed on a guess
    const again = await prisma.appConnection.findFirst({ where: { ownerId, providerToolkit: key } }).then((row) => row, () => undefined);
    if (madeAccount && again !== undefined && again?.providerAccountId !== madeAccount) await adapter.dropConnectedAccount?.(madeAccount);
    if (createFailed && again) return { status: 'done', id: again.id, created: false };
    throw error;
  }
}

async function restartIfNotSignedIn(
  ownerId: string,
  existing: { id: string; source: string; providerAccountId: string | null; providerConfirmedAt: Date | null; signInLostAt: Date | null },
  key: string,
  returnUrl: string,
  adapter: NonNullable<ReturnType<typeof getAdapter>>,
  db: Prisma.TransactionClient | typeof prisma = prisma,
  authConfigId?: string | null,
  connectKind: 'none' | 'signIn' | 'key' | 'setup' = 'signIn',
): Promise<{ id: string; redirectUrl: string | null; created: false }> {
  // An App that needs no sign-in: nothing to sign in to. It reads connected; one that was marked lost is made again with a new link and confirmed.
  if (connectKind === 'none') {
    if (existing.providerConfirmedAt && !existing.signInLostAt) return { id: existing.id, redirectUrl: null, created: false };
    const link = await adapter.appLink({ person: ownerId, toolkits: [key] });
    await db.appConnection.update({
      where: { id: existing.id },
      data: { serverUrl: link.url, providerAccountId: null, providerConfirmedAt: new Date(), signInLostAt: null, signInLostStatus: null, noAnswerAt: null, reconnectedAt: new Date(), connectKind },
    });
    return { id: existing.id, redirectUrl: null, created: false };
  }
  // Signed in and not lost: nothing to do. A sign-in the bot server saw lost (`signInLostAt`) is asked for again even though it was
  // once confirmed, otherwise it could never be recovered. A connection with no account is never signed in to an App that needs a
  // sign-in, whatever it says it is confirmed for: it was made while the App needed none, and the sign-in starts now.
  if (existing.providerAccountId && !existing.signInLostAt && (await confirmReadyMade(existing, db))) return { id: existing.id, redirectUrl: null, created: false };
  // Not signed in yet, or lost: a new sign-in replaces the old one, so a repeat tap always gets a page that works. What was seen
  // lost is cleared with it, and the app reads connected again only when the provider confirms the new sign-in. The app link is
  // made again for the new account, so it never reaches an older one the person still has at the provider, and a failure seen
  // before this moment cannot mark the new sign-in lost.
  const start = await adapter.startConnect({ person: ownerId, toolkit: key, returnUrl, authConfigId });
  const link = await adapter.appLink({ person: ownerId, toolkits: [key], accounts: { [key]: start.providerAccountId } });
  await db.appConnection.update({
    where: { id: existing.id },
    data: { serverUrl: link.url, providerAccountId: start.providerAccountId, providerConfirmedAt: null, signInLostAt: null, signInLostStatus: null, noAnswerAt: null, reconnectedAt: new Date(), connectKind },
  });
  return { id: existing.id, redirectUrl: start.redirectUrl, created: false };
}

/**
 * The use is written to the meter, first, under an event id taken from the call's own id (a retry never counts twice). Paid by the
 * universe, at the provider's own list price for what the call is (lib/composio-rates.ts): a search or lookup is free (written
 * with 0 and no tool run), a sandbox run and a tool run are priced by app, a batch is the sum of the tools inside it, and the
 * zero data retention add-on is counted where it covers, and a single run sent outside a session (`runReadyMade`) carries the direct execution add-on. The figure is always `estimated` (the provider sends no cost back); the
 * month's free calls and the plan's credit are taken off at the account level (lib/composio-billing.ts), not here. A price a super
 * admin saved (`appUseMicros`) replaces the list price of each paid step.
 */
async function meterUse(input: { botId: string; ownerId: string; toolkit: string; tool: string; arguments?: unknown; callId: string; direct?: boolean; route?: RunRoute; connectKind?: string | null }) {
  const [settings, app, billing] = await Promise.all([getMeterSettings(), resolveApp(input.toolkit), readComposioBilling()]);
  const priced = priceCall({ toolkit: input.toolkit, tool: input.tool, arguments: input.arguments, ownAuth: pricedOwn(app, input.connectKind ?? null), zdrOn: billing.zdrOn, direct: input.direct === true });
  // How the connection was made decides this, not what the App's kind is now (it can change at the provider); an older connection that recorded none follows the App
  const exempt = capExemptConnection(input.connectKind ?? null);
  const steps = priced.executions + priced.sandboxRuns;
  // Which route this run takes (spec section 21), written on its line. What a PERSON is priced is never read from here: `listMicros`
  // is the same figure on either route, so a move changes only what the run costs us.
  const provider = input.route?.provider === 'universe' ? 'universe' : 'composio';
  const ownTop = input.route?.provider === 'universe' ? input.route.own?.topPriceMicros ?? null : null;
  const cost = provider === 'universe' ? (ownTop === null ? null : steps * ownTop) : settings.appUseMicros === null ? priced.listMicros : steps * settings.appUseMicros;
  const eventId = `app:${input.botId}:${input.callId}`;
  // An App on the person's own key is never stopped by the month's spending stop (decision D4); it is still metered, at the own-sign-in rate
  const recorded = await recordAppUseWithinCap({
    // Per Brick: a call id is only known to be unique for the one that made it, so two Bricks never count as one call
    eventId,
    kind: 'app_use',
    pool: 'chat',
    occurredAt: new Date(),
    personKey: personKeyOf({ personId: input.ownerId }),
    personId: input.ownerId,
    botId: input.botId,
    brick: true,
    payerKind: 'universe',
    payerPersonId: null,
    route: 'app',
    jobId: null,
    // A free lookup is not an app step: it is written (so a repeated call id is still refused) with quantity 0 and cost 0
    quantity: steps,
    unit: 'use',
    costMicros: cost,
    basis: 'estimated',
    sourceRef: null,
    // What was asked is the person's: which app and which tool, and how it was priced; never the arguments. The monthly bill reads these.
    detail: {
      toolkit: input.toolkit,
      tool: input.tool,
      kind: priced.kind,
      provider,
      listMicros: priced.listMicros,
      tier: priced.tier,
      tierVerified: priced.tierVerified,
      ownAuth: pricedOwn(app, input.connectKind ?? null),
      ...(exempt ? { capExempt: true } : {}),
      executions: priced.executions,
      sandboxRuns: priced.sandboxRuns,
      zdrCalls: priced.zdrCalls,
      directCalls: priced.directCalls,
      ...(Object.keys(priced.inner).length > 0 ? { inner: priced.inner } : {}),
    },
  }, new Date(), { exempt });
  return { ...recorded, eventId, provider: provider as 'composio' | 'universe', steps };
}

/**
 * How a run ended, written once beside its meter line (the books are never edited). Never a reason a run fails: if it cannot be
 * written the run's answer still goes back, and the demand page simply has no outcome for it.
 */
async function recordOutcome(eventId: string, appKey: string, provider: 'composio' | 'universe', ok: boolean): Promise<void> {
  try {
    await prisma.appUseOutcome.createMany({ data: [{ eventId, appKey, provider, outcome: ok ? 'ok' : 'failed' }], skipDuplicates: true });
  } catch (error) {
    console.error('[ReadyMade] Could not write how a run ended:', error instanceof Error ? error.message : 'unknown');
  }
}

/** Whether the app is listed and not turned off: a super admin turning one off stops every use of it at once, connections included. One row read by its key, never the whole list. */
async function appIsOn(toolkit: string): Promise<boolean> {
  return (await resolveOnApp(toolkit)) !== null;
}

/** What a person is told when the month's spending stop holds a use back: plain words, and nothing was asked of the App. */
export const APP_STOPPED_WORDS = 'Apps are resting right now: the month’s limit for using them has been reached. Nothing was done. Try again later.';

/** What a person is told when the check of the limits could not be made (the books did not answer): not the limit's words, since no limit was reached. Nothing was done; asking again works. */
export const APP_BUSY_WORDS = 'Apps are busy right now. Nothing was done. Try again in a moment.';

/** The words for a use that was held back, by why: the limit's own, or "busy" when the check itself failed. */
const heldWords = (stopped: string): string => (stopped === 'busy' ? APP_BUSY_WORDS : APP_STOPPED_WORDS);

export type ReadyMadeLinkOutcome =
  | { status: 'done'; answer: LinkAnswer }
  | { status: 'off' | 'gone' | 'not_owner' | 'already_asked' | 'unavailable' | 'refused' | 'paused' };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What may be sent to an app link through Orbit: opening a session, listing tools, and running one (which is counted like a use). */
const LINK_METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);

/**
 * One message to the person's own app link, sent by Orbit with the provider key (never given to anyone else). Same rules as a use:
 * their own signed-in connection and Brick only. A `tools/call` is a use: it needs a call id and is written to the meter first, once
 * for each call id (this is also how the provider's code sandbox runs, as an action of the link). Nothing else is passed on.
 */
export async function linkReadyMade(input: { botId: string; connectionId: string; ownerId: string; message: Record<string, unknown>; sessionId: string | null; callId: string | null; /** Someone other than the owner is asking (a map Brick's share). */ others?: boolean; /** On a map Brick: asked again right before the call leaves. */ stillAllowed?: () => Promise<boolean> }): Promise<ReadyMadeLinkOutcome> {
  const adapter = getAdapter();
  if (!adapter) return { status: 'off' };
  const method = typeof input.message.method === 'string' ? input.message.method : '';
  if (!LINK_METHODS.has(method)) return { status: 'refused' };
  // The team paused Apps: a call (a use) is refused before it is counted or sent. Opening a session and listing what an App can do are not uses.
  if (method === 'tools/call' && (await appCallIsPaused(input.botId, input.callId))) return { status: 'paused' };
  const connection = await prisma.appConnection.findFirst({ where: { id: input.connectionId, ownerId: input.ownerId, source: 'ready_made' } });
  if (!connection || !connection.providerToolkit) return { status: 'gone' };
  if (!(await appIsOn(connection.providerToolkit))) return { status: 'off' };
  // A connection that names no account, whose whole call is one of the link's two look-ups (they reach no account, see LINK_LOOKUPS): answered
  // even while it does not read connected (a refusal below cleared that once its App came to need a sign-in), so a Brick can still find the
  // App's actions. Everything else on it, a run of any action included, still needs it connected, and is refused below as before.
  const lookupOnly = method === 'tools/call' && !connection.providerAccountId && isObject(input.message.params) && typeof input.message.params.name === 'string' && LINK_LOOKUPS.has(input.message.params.name);
  if (!lookupOnly && !(await confirmReadyMade(connection))) return { status: 'unavailable' };
  const bot = await prisma.bot.findUnique({ where: { id: input.botId }, select: { roomId: true, ownerId: true, name: true } });
  // A person's own Brick, or a map Brick they let use this App (lib/map-share.ts; the use check before this decided who is asking)
  if (!bot || (bot.roomId === null ? bot.ownerId !== input.ownerId : !(await isSharedOnMapBot(input.botId, input.connectionId)))) return { status: 'not_owner' };
  // What this Brick may do with each of the App's actions (lib/app-actions): read for a run and for what the App lists or looks up, so an
  // action that is Off never runs and is never shown. Opening a session needs none of it.
  const judge = method === 'tools/call' || method === 'tools/list' ? await (bot.roomId !== null ? sharedJudgeFor : actionJudgeFor)(input.botId, input.connectionId) : null;
  // On a map Brick no judge means the share was taken off since it was looked up: without the owner's choices nothing is listed or run
  if (!judge && bot.roomId !== null && (method === 'tools/call' || method === 'tools/list')) return { status: 'not_owner' };
  // One route for the whole message, read once (see runReadyMade); our own version answers the link itself, never a mix of the two
  const toolkit = connection.providerToolkit;
  const route = await routeForRun(toolkit);
  if (route.provider === 'universe' && !route.own) return { status: 'unavailable' };
  let written: Awaited<ReturnType<typeof meterUse>> | null = null;
  let callParams: { name: string; arguments: Record<string, unknown> } | null = null;
  if (method === 'tools/call') {
    const params = input.message.params && typeof input.message.params === 'object' ? (input.message.params as Record<string, unknown>) : {};
    if (typeof params.name !== 'string' || !params.name || !input.callId) return { status: 'refused' };
    // On a map Brick, where other people talk to it: nothing that changes the owner's sign-in or runs code over their account
    if (bot.roomId !== null && (toolsOfCall(params.name, params.arguments).some(neverOnMapBrick) || linkToolInBatch(params.name, params.arguments))) return { status: 'done', answer: refusalAnswer(input.message.id, NOT_ON_MAP_BRICK_WORDS) };
    // Code runs only as a code job (lib/workbench): Orbit's own three tools are answered here, and the provider's own sandbox tools, alone or
    // inside a batch, are refused on every link (a run sent that way has no deadline, no Limits and no cancel, and could reach the person's accounts).
    // Neither is counted here: a job is counted once, when it ends, and a refusal runs nothing.
    if (isCodeJobTool(params.name)) {
      const answer = await answerCodeJobCall({
        botId: input.botId,
        personId: input.ownerId,
        connectionId: input.connectionId,
        toolkit,
        name: params.name,
        args: params.arguments,
        callId: input.callId,
        messageId: input.message.id,
        read: async ({ tool, arguments: args, callId }) => {
          const used = await runReadyMade({ botId: input.botId, connectionId: input.connectionId, ownerId: input.ownerId, tool, arguments: args, callId });
          return used.status === 'done' ? { ok: used.ok, data: used.data } : null;
        },
      });
      return { status: 'done', answer };
    }
    if (touchesSandbox(params.name, params.arguments)) return { status: 'done', answer: sandboxRefusal(input.message.id) };
    // An action that is Off for this Brick, alone or anywhere in a batch: nothing of the call runs and nothing is counted
    if (judge) {
      const off = offActions(judge, actionsOfCall(params.name, params.arguments));
      if (off.length > 0) return { status: 'done', answer: refusalAnswer(input.message.id, offWords(off, bot.name, connection.name)) };
      const asks = input.others ? askedFirst(judge, actionsOfCall(params.name, params.arguments)) : [];
      if (asks.length > 0) return { status: 'done', answer: refusalAnswer(input.message.id, askedFirstWords(asks, bot.name, connection.name)) };
    }
    // A connection that names no account (an App that needs no sign-in, or one made while it needed none): its link runs only the App's
    // own actions, as a use does (see runReadyMade), alone or in a batch, before anything is counted or sent. The link's two look-ups
    // (finding the App's actions and reading what one takes) reach no account and are what a Brick asks first, so each runs when it is the
    // whole call; inside a batch, or any other link tool, it does not
    if (!LINK_LOOKUPS.has(params.name) && route.provider !== 'universe' && !connection.providerAccountId) {
      const named = toolsOfCall(params.name, params.arguments);
      const refused = await notActionsOfApp(toolkit, named.length > 0 ? named : [params.name]);
      if (refused) return { status: 'done', answer: refusalAnswer(input.message.id, refused) };
      // Made while the App needed no sign-in, and the App needs one now: never run with no account (see runReadyMade), the person connects again.
      // Read from the database now, never what this process kept (up to 30 seconds old): a kept "no sign-in" would run it with no account
      if ((await resolveAppNow(toolkit))?.connect !== 'none') {
        await signInNowNeeded(connection);
        return { status: 'done', answer: refusalAnswer(input.message.id, SIGN_IN_NEEDED_WORDS) };
      }
    }
    callParams = { name: params.name, arguments: params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {} };
    const connectKind = await connectKindFor(connection);
    // On a map Brick the owner's choices can have changed while this call was on its way: an action now Off, or one that now asks first
    // for someone else, does not leave
    if (bot.roomId !== null) {
      const now = await sharedJudgeFor(input.botId, input.connectionId);
      if (!now) return { status: 'not_owner' };
      const off = offActions(now, actionsOfCall(params.name, params.arguments));
      if (off.length > 0) return { status: 'done', answer: refusalAnswer(input.message.id, offWords(off, bot.name, connection.name)) };
      const asks = input.others ? askedFirst(now, actionsOfCall(params.name, params.arguments)) : [];
      if (asks.length > 0) return { status: 'done', answer: refusalAnswer(input.message.id, askedFirstWords(asks, bot.name, connection.name)) };
    }
    // Who may use it can have been narrowed since this call was let in
    if (bot.roomId !== null && input.stillAllowed && !(await input.stillAllowed())) return { status: 'not_owner' };
    written = await meterUse({ botId: input.botId, ownerId: input.ownerId, toolkit, tool: params.name, arguments: params.arguments, callId: input.callId, route, connectKind });
    if (written.stopped) return { status: 'done', answer: stoppedAnswer(input.message.id, written.stopped) };
    if (!written.recorded) return { status: 'already_asked' };
  }
  try {
    const sent =
      route.provider === 'universe' && route.own
        ? await answerFromOwnVersion(route.own, input.message, callParams, { person: input.ownerId, providerAccountId: connection.providerAccountId, callId: input.callId ?? '' })
        : await adapter.callLink({ url: connection.serverUrl, message: input.message, sessionId: input.sessionId });
    // The list of tools: the provider's sandbox tools come out (a link made before code jobs may still list them) and the code job tools go in
    const listed = method === 'tools/list' ? await withCodeJobTools(sent, input.message.id, !(isObject(input.message.params) && typeof (input.message.params as { cursor?: unknown }).cursor === 'string')) : sent;
    // What the App lists and looks up never names an action that is Off for this Brick (a batch's own answer is left as it came)
    const shown = judge && !(callParams && actionsOfCall(callParams.name, callParams.arguments).length > 0) ? withoutOffActions(listed, input.message.id, judge) : listed;
    const answer = bot.roomId !== null && !(callParams && actionsOfCall(callParams.name, callParams.arguments).length > 0) ? asMapBrickReads(shown, input.message.id) : shown;
    if (written) await recordOutcome(written.eventId, toolkit, written.provider, answer.status < 400 && !rpcError(answer.body, typeof input.message.id === 'number' || typeof input.message.id === 'string' ? input.message.id : undefined) && !/"isError"\s*:\s*true/.test(answer.body));
    // A big answer is never cut and never passed on half: the Brick is told it ran, how big it was, and what to do (already counted above)
    return { status: 'done', answer: callParams ? await boundAppAnswer(answer, input.message.id, callParams.name, callParams.arguments) : answer };
  } catch (error) {
    console.error('[ReadyMade] Link failed:', error instanceof AdapterError ? error.message : error instanceof Error ? error.message : 'unknown');
    if (written) await recordOutcome(written.eventId, toolkit, written.provider, false);
    return { status: 'unavailable' };
  }
}

/** The answer of a link to a call that was held back: a tool result that says so (an error the Brick reads and tells the person), as the link itself would send one. */
function stoppedAnswer(id: unknown, why: string): LinkAnswer {
  const body = { jsonrpc: '2.0', id: typeof id === 'number' || typeof id === 'string' ? id : null, result: { content: [{ type: 'text', text: heldWords(why) }], isError: true } };
  return { status: 200, contentType: 'application/json', sessionId: null, body: JSON.stringify(body) };
}

/**
 * The link's own protocol, answered by Universe's own version of the App: the same four messages the Composio link takes, and nothing more.
 * Our own version keeps no session, so it never gives a session id: one made up here could be sent back later to Composio's link, which
 * would refuse it.
 */
async function answerFromOwnVersion(
  own: OwnAppVersion,
  message: Record<string, unknown>,
  call: { name: string; arguments: Record<string, unknown> } | null,
  who: { person: string; providerAccountId: string | null; callId: string },
): Promise<LinkAnswer> {
  const reply = (body: Record<string, unknown> | null): LinkAnswer => ({ status: body ? 200 : 202, contentType: body ? 'application/json' : null, sessionId: null, body: body ? JSON.stringify({ jsonrpc: '2.0', id: message.id ?? null, ...body }) : '' });
  switch (message.method) {
    case 'initialize':
      return reply({ result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: `universe-${own.key}`, version: '1' } } });
    case 'tools/list':
      return reply({ result: { tools: own.tools().map((tool) => ({ name: tool.name, description: tool.description ?? '', inputSchema: { type: 'object' } })) } });
    case 'tools/call': {
      if (!call) return reply({ error: { code: -32602, message: 'No tool named' } });
      const result = await own.use({ person: who.person, tool: call.name, arguments: call.arguments, providerAccountId: who.providerAccountId, callId: who.callId });
      return reply({ result: { content: [{ type: 'text', text: JSON.stringify(result.data ?? null) }], isError: !result.ok } });
    }
    default:
      return reply(null);
  }
}

export type ReadyMadeUseOutcome =
  | { status: 'done'; ok: boolean; data: unknown }
  | { status: 'off' | 'gone' | 'not_owner' | 'already_asked' | 'unavailable' | 'paused' };

/** The link's own look-ups: they search the provider's list of actions and read an action's inputs, and reach no one's account. */
const LINK_LOOKUPS = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS']);

const SIGN_IN_NEEDED_WORDS = 'This App now needs a sign-in. Connect it again in Apps, then try once more.';

/**
 * A connection made with no account, refused because its App needs a sign-in now: it no longer reads connected, so Apps offers Connect
 * (which starts the sign-in, see restartIfNotSignedIn) as the refusal says. Only while it still names no account: a sign-in started in
 * the meantime is left as it is.
 */
async function signInNowNeeded(connection: { id: string; providerConfirmedAt: Date | null }): Promise<void> {
  // Only the confirmation this call saw: one made since (the App needed no sign-in again and the person connected it again) is not cleared
  if (!connection.providerConfirmedAt) return;
  await prisma.appConnection.updateMany({ where: { id: connection.id, source: 'ready_made', providerAccountId: null, providerConfirmedAt: connection.providerConfirmedAt }, data: { providerConfirmedAt: null } });
}

const NOT_ON_LIST_WORDS = 'That action isn’t on this App’s list yet, so it wasn’t run.';
const LIST_NOT_READ_WORDS = 'That action isn’t on this App’s list yet, so it wasn’t run. Try again in a moment.';

/** How long a run with no account waits for an App's list of actions that was never read (as a grant's first read does). */
const LIST_FIRST_READ_WAIT_MS = 3_000;

/**
 * Whether an action is one of this App's: on Universe's own list of it, or on the App's saved list (the name as the App spells it, in any
 * case). Never by its name alone: a prefix proves nothing while another App that shares it may not be on the list of Apps yet, and the
 * provider would run that App's action from the person's own account. An App whose list was never read has it read now (waited for a short
 * while); a name the saved list does not hold has the list read again in the background, and is refused until it holds it.
 * Anything else (another App's action, or a tool of the provider's own) is not. Checked only for a connection with no account named.
 */
async function isActionOfApp(toolkit: string, tool: string): Promise<'yes' | 'notListed' | 'listNotRead'> {
  const key = slugKey(tool);
  if (ownActionList(toolkit)?.some((action) => slugKey(action.slug) === key)) return 'yes';
  const listed = async () => (await prisma.appAction.findMany({ where: { toolkit, slug: { equals: tool.trim(), mode: 'insensitive' } }, select: { slug: true }, take: 1 })).some((row) => slugKey(row.slug) === key);
  if (await listed()) return 'yes';
  const state = await ensureAppActions(toolkit, LIST_FIRST_READ_WAIT_MS);
  if (!state?.refreshedAt) return 'listNotRead';
  if (await listed()) return 'yes';
  void noteUnknownAction(toolkit);
  return 'notListed';
}

/**
 * Every action a call names (the call itself, and each one inside a batch) is one of this App's: null, else the words of the refusal (a list
 * never read yet says to try again in a moment).
 */
async function notActionsOfApp(toolkit: string, tools: readonly string[]): Promise<string | null> {
  for (const tool of new Set(tools)) {
    const found = await isActionOfApp(toolkit, tool);
    if (found === 'listNotRead') return LIST_NOT_READ_WORDS;
    if (found === 'notListed') return NOT_ON_LIST_WORDS;
  }
  return null;
}

/**
 * One use of a ready-made app for the person who owns it. The meter is written FIRST, under an event id taken from the call's
 * own id, so a retry never counts twice and never runs twice: a call id seen before answers `already_asked` and the provider is
 * not called again (an unclear outcome is looked up by the caller, never repeated). Paid by the universe: the cost is the super
 * admin's setting while it has one, else the built-in estimate (always `estimated`). Nothing is refused for the price.
 */
export async function runReadyMade(input: { botId: string; connectionId: string; ownerId: string; tool: string; arguments: Record<string, unknown>; callId: string; others?: boolean; /** On a map Brick: asked again right before the call leaves. */ stillAllowed?: () => Promise<boolean> }): Promise<ReadyMadeUseOutcome> {
  const adapter = getAdapter();
  if (!adapter) return { status: 'off' };
  // The team paused Apps: nothing is counted or sent
  if (await appCallIsPaused(input.botId, input.callId)) return { status: 'paused' };
  const connection = await prisma.appConnection.findFirst({ where: { id: input.connectionId, ownerId: input.ownerId, source: 'ready_made' } });
  if (!connection || !connection.providerToolkit) return { status: 'gone' };
  if (!(await appIsOn(connection.providerToolkit))) return { status: 'off' };
  // Not signed in at the provider yet: nothing to use, and nothing is counted
  if (!(await confirmReadyMade(connection))) return { status: 'unavailable' };
  const bot = await prisma.bot.findUnique({ where: { id: input.botId }, select: { roomId: true, ownerId: true, name: true } });
  // A person's own Brick, or a map Brick they let use this App (lib/map-share.ts; the use check before this decided who is asking)
  if (!bot || (bot.roomId === null ? bot.ownerId !== input.ownerId : !(await isSharedOnMapBot(input.botId, input.connectionId)))) return { status: 'not_owner' };
  // The provider's own sandbox is never reached, here as on the link (alone or inside a batch): nothing is counted
  if (touchesSandbox(input.tool, input.arguments)) return { status: 'done', ok: false, data: { error: 'This App does not run code itself.' } };
  if (bot.roomId !== null && (toolsOfCall(input.tool, input.arguments).some(neverOnMapBrick) || linkToolInBatch(input.tool, input.arguments))) return { status: 'done', ok: false, data: { error: NOT_ON_MAP_BRICK_WORDS } };
  // An action that is Off for this Brick never runs, and nothing is counted
  const judge = await (bot.roomId !== null ? sharedJudgeFor : actionJudgeFor)(input.botId, input.connectionId);
  if (!judge && bot.roomId !== null) return { status: 'not_owner' };
  if (judge) {
    const off = offActions(judge, actionsOfCall(input.tool, input.arguments));
    if (off.length > 0) return { status: 'done', ok: false, data: { error: offWords(off, bot.name, connection.name), off: off.map((verdict) => verdict.slug) } };
    const asks = input.others ? askedFirst(judge, actionsOfCall(input.tool, input.arguments)) : [];
    if (asks.length > 0) return { status: 'done', ok: false, data: { error: askedFirstWords(asks, bot.name, connection.name) } };
  }

  // The route is read once, here, and this run keeps it to the end (a move made meanwhile applies to the next run). Our own version
  // that is not there or not ready is a refusal, never a quiet run on Composio, which could bill a second time.
  const toolkit = connection.providerToolkit;
  const route = await routeForRun(toolkit);
  if (route.provider === 'universe' && !route.own) return { status: 'unavailable' };

  // An App that needs no sign-in runs with no account named, so the provider would answer any tool from the person's own accounts there (a
  // Gmail tool through it would read their mail): only an action of this App runs, and one its list does not hold yet waits for the list
  // The check is kept to the connection itself (it names no account), not to what the App's list says now: a connection made while the App
  // needed no sign-in keeps no account after the App comes to need one, and must still run only the App's own actions
  const accountless = route.provider !== 'universe' && !connection.providerAccountId;
  // How the App connects read from the database now, never what this process kept (up to 30 seconds old): a kept "no sign-in" would run it with no account
  const noAccount = accountless && (await resolveAppNow(toolkit))?.connect === 'none';
  // Each tool the call names is checked (a batch is its tools, not its own wrapper), the link's own tools too (they are not this App's, so a
  // batch holding one is refused); an empty batch is checked by its own name
  const named = toolsOfCall(input.tool, input.arguments);
  const refused = accountless ? await notActionsOfApp(toolkit, named.length > 0 ? named : [input.tool]) : null;
  if (refused) return { status: 'done', ok: false, data: { error: refused, notThisApp: true } };
  // A connection made while the App needed no sign-in, after the App comes to need one: it is never run with no account (the provider would
  // pick an account of its own), so the person is told to connect it again, before anything is counted
  if (accountless && !noAccount) {
    await signInNowNeeded(connection);
    return { status: 'done', ok: false, data: { error: SIGN_IN_NEEDED_WORDS, signInNeeded: true } };
  }

  const connectKind = await connectKindFor(connection);
  // On a map Brick the owner's choices can have changed while this call was on its way (see linkReadyMade)
  if (bot.roomId !== null) {
    const now = await sharedJudgeFor(input.botId, input.connectionId);
    if (!now) return { status: 'not_owner' };
    const off = offActions(now, actionsOfCall(input.tool, input.arguments));
    if (off.length > 0) return { status: 'done', ok: false, data: { error: offWords(off, bot.name, connection.name), off: off.map((verdict) => verdict.slug) } };
    const asks = input.others ? askedFirst(now, actionsOfCall(input.tool, input.arguments)) : [];
    if (asks.length > 0) return { status: 'done', ok: false, data: { error: askedFirstWords(asks, bot.name, connection.name) } };
  }
  // Who may use it can have been narrowed since this call was let in
  if (bot.roomId !== null && input.stillAllowed && !(await input.stillAllowed())) return { status: 'not_owner' };
  const written = await meterUse({ botId: input.botId, ownerId: input.ownerId, toolkit, tool: input.tool, arguments: input.arguments, callId: input.callId, direct: true, route, connectKind });
  if (written.stopped) return { status: 'done', ok: false, data: written.stopped === 'busy' ? { error: APP_BUSY_WORDS, busy: true } : { error: APP_STOPPED_WORDS, stopped: true } };
  if (!written.recorded) return { status: 'already_asked' };

  try {
    const request = { person: input.ownerId, tool: input.tool, arguments: input.arguments, providerAccountId: connection.providerAccountId, callId: input.callId };
    const result = route.provider === 'universe' && route.own ? await route.own.use(request) : await adapter.use({ ...request, toolkit, noAccount });
    await recordOutcome(written.eventId, toolkit, written.provider, result.ok);
    return { status: 'done', ok: result.ok, data: result.data };
  } catch (error) {
    if (error instanceof AdapterError) console.error('[ReadyMade] Provider failed:', error.message);
    else console.error('[ReadyMade] Could not use:', error instanceof Error ? error.message : 'unknown');
    await recordOutcome(written.eventId, toolkit, written.provider, false);
    return { status: 'unavailable' };
  }
}

export interface ReadyMadeTestResult {
  success: boolean;
  toolCount: number;
  toolNames: string[];
  /** True when the app has more pages of tools than are read: the list is the first pages, not everything. */
  incomplete?: boolean;
  /** Said beside a result that worked (the MCP check: a protocol version it does not know). */
  note?: string;
  error?: string;
  status?: number | null;
  statusText?: string | null;
  errorCode?: string | null;
  wwwAuthenticate?: string | null;
  errorBody?: string | null;
}

/** The text of a JSON-RPC error carried in an answer that came with a 2xx status, or null when there is none. */
function rpcError(body: string, id?: number | string): string | null {
  const error = linkJson(body, id)?.error;
  if (error === undefined || error === null) return null;
  const message = typeof error === 'object' ? (error as { message?: unknown }).message : error;
  return typeof message === 'string' && message ? (truncateDetail(message, 200) ?? 'the app refused') : 'the app refused';
}

/**
 * "Test" on a ready-made app's grant: the link needs the provider key, which only Orbit holds, so the test goes through the adapter
 * (open a session, list the tools) instead of a plain request that the link would turn away with 401. Counts nothing: listing is not a use.
 */
export async function testReadyMade(connection: { id: string; source: string; serverUrl: string; providerAccountId: string | null; providerConfirmedAt: Date | null; providerToolkit: string | null }): Promise<ReadyMadeTestResult> {
  const adapter = getAdapter();
  const failed = (error: string, status: number | null = null): ReadyMadeTestResult => ({ success: false, toolCount: 0, toolNames: [], error, status });
  if (!adapter) return failed('This app is not available right now.');
  if (!connection.providerToolkit || !(await appIsOn(connection.providerToolkit))) return failed('This app is not available right now.');
  if (!(await confirmReadyMade(connection))) return failed('Reconnect required: the sign-in for this app is not finished.');
  try {
    const opened = await adapter.callLink({
      url: connection.serverUrl,
      message: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'orbit', version: '1' } } },
      sessionId: null,
    });
    if (opened.status >= 400) return failed(`The app answered ${opened.status}.`, opened.status);
    const openError = rpcError(opened.body, 1);
    if (openError) return failed(`Initialize error: ${openError}`, opened.status);
    // An answer to something else (another id, or no answer at all) is not an answer to this: an error in it would pass unseen, and the list below could then make the app look like it works
    if (!linkJson(opened.body, 1)) return failed('The app did not answer the start of a session.', opened.status);
    await adapter.callLink({ url: connection.serverUrl, message: { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId: opened.sessionId });
    // Every page of the list of tools (ids 2, 3, ...): a long list comes in pages, each with the cursor of the next
    const names: string[] = [];
    const seenNames = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let lastStatus = opened.status;
    let incomplete = false;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const id = 2 + page;
      const listed = await adapter.callLink({ url: connection.serverUrl, message: { jsonrpc: '2.0', id, method: 'tools/list', ...(cursor ? { params: { cursor } } : {}) }, sessionId: opened.sessionId });
      lastStatus = listed.status;
      if (listed.status >= 400) return failed(`The app answered ${listed.status}.`, listed.status);
      const listError = rpcError(listed.body, id);
      if (listError) return failed(`MCP error: ${listError}`, listed.status);
      const answer = linkJson(listed.body, id);
      // A 200 that is not an answer to the question is not a working app with no tools
      if (!answer || typeof answer.result !== 'object' || answer.result === null) return failed('The app did not answer the list of what it can do.', listed.status);
      // The answer to the list of tools has the list: no list is not an app with no tools (an empty list is)
      const result = answer.result as { tools?: unknown; nextCursor?: unknown };
      const tools = result.tools;
      if (!Array.isArray(tools) || tools.some((tool) => !tool || typeof tool !== 'object' || typeof (tool as { name?: unknown }).name !== 'string' || !(tool as { name: string }).name.trim())) {
        return failed('The app did not answer the list of what it can do.', listed.status);
      }
      for (const tool of tools as { name: string }[]) {
        if (!seenNames.has(tool.name)) {
          seenNames.add(tool.name);
          names.push(tool.name);
        }
      }
      if (typeof result.nextCursor !== 'string' || !result.nextCursor) break;
      // A page is still offered but is not read (a cursor already followed, or past the last page that is read): the list says so
      // rather than pass for everything
      if (seenCursors.has(result.nextCursor) || page === MAX_TOOL_PAGES - 1) {
        incomplete = true;
        break;
      }
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    return { success: true, toolCount: names.length, toolNames: names, ...(incomplete ? { incomplete: true } : {}), status: lastStatus };
  } catch (error) {
    console.error('[ReadyMade] Test failed:', error instanceof Error ? error.message : 'unknown');
    return failed('The app could not be reached.');
  }
}

