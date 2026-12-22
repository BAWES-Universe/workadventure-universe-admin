import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import { duplicatesOf, fullNameKeyOf, rowFrom, type AppRowValues } from '@/lib/provider-apps/values';
import { asksFirstApp } from '@/lib/app-actions/sort';
import { forgetProviderRows } from '@/lib/provider-apps/resolve';
import { reportFailure } from '@/lib/report-failure';

/**
 * What this process keeps from the list (names for a typo search, the provider's word on how an App signs in) is let go once a read of the
 * list is saved, so nothing older than the list is used. Each keeper registers here (they import this file; this file never imports them).
 */
const afterSave = new Set<() => void>();
export function forgetAfterRefresh(forget: () => void): void {
  afterSave.add(forget);
}

/**
 * The provider's list of Apps, kept in `provider_apps` and read again about once a day. The way an App's actions are kept
 * (lib/app-actions/catalog.ts): one reader at a time across Orbit's processes (a claim on the one `provider_app_syncs` row), a read that
 * fails leaves the list as it was, and a list much shorter than the one kept is not believed at once.
 *
 * Rows are NEVER deleted. An App missing from a read only gets `missingSince`; it stays listed and usable, so one bad answer can never
 * switch off Apps people have connected.
 */

export const LIST_MAX_AGE_MS = 24 * 60 * 60_000;
/** Longer than the longest read (a few pages of at most 30 seconds, retries included): a reader still working never loses its claim; one that died frees it after this long. */
const CLAIM_MS = 6 * 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const RETRY_AFTER_HELD_BACK_MS = 30 * 60_000;
/** A read with fewer Apps than this share of the kept ones (or an empty one) is held back. */
export const SHRINK_LIMIT = 0.9;
export const SHRINK_BELIEVED_AFTER_MS = 6 * 60 * 60_000;
export const SHRINK_BELIEVED_READS = 3;

export type RefreshOutcome =
  | { status: 'refreshed'; count: number; fresh: number; missing: number }
  | { status: 'held_back'; count: number; kept: number }
  | { status: 'failed' | 'busy' | 'off' | 'waiting' };

const running = { current: null as Promise<RefreshOutcome> | null };

/** The list read from the provider and saved, now. `force` skips the wait after a failed or held back read (the super admin's "refresh now"). */
export function refreshProviderApps(force = false): Promise<RefreshOutcome> {
  if (running.current) return running.current;
  const run = readAndSave(force).finally(() => {
    running.current = null;
  });
  running.current = run;
  return run;
}

class ClaimLost extends Error {}

async function readAndSave(force: boolean): Promise<RefreshOutcome> {
  const adapter = getAdapter();
  if (!adapter?.providerApps) return { status: 'off' };
  const readList = adapter.providerApps.bind(adapter);
  const now = new Date();
  await prisma.providerAppSync.createMany({ data: [{ id: 'main' }], skipDuplicates: true });
  const claim = new Date(now.getTime() + CLAIM_MS);
  const claimed = await prisma.providerAppSync.updateMany({
    where: { id: 'main', AND: [{ OR: [{ claimedUntil: null }, { claimedUntil: { lt: now } }] }, ...(force ? [] : [{ OR: [{ retryAfter: null }, { retryAfter: { lt: now } }] }])] },
    data: { claimedUntil: claim },
  });
  if (claimed.count !== 1) return { status: 'busy' };
  const mine = () => ({ equals: claim, gt: new Date() });
  const release = (data: Prisma.ProviderAppSyncUpdateManyMutationInput) =>
    prisma.providerAppSync.updateMany({ where: { id: 'main', claimedUntil: mine() }, data: { claimedUntil: null, ...data } }).catch(() => undefined);

  // Whatever goes wrong once the list is claimed (a read of the database that fails, say) gives the claim back, so the next refresh
  // does not wait for it to run out
  const whileClaimed = async (): Promise<RefreshOutcome> => {
    let raw: unknown[];
    try {
      raw = await readList();
    } catch (error) {
      console.error('[ProviderApps] Could not read the list of Apps:', error instanceof Error ? error.message : 'unknown');
      reportFailure('lib/provider-apps/refresh', '[ProviderApps] Could not read the list of Apps', error);
      await release({ retryAfter: new Date(Date.now() + RETRY_AFTER_FAILURE_MS) });
      return { status: 'failed' };
    }

    // The same key twice: the first stands. A row that is not an App Orbit can use is left out.
    const byKey = new Map<string, AppRowValues>();
    raw.forEach((item, index) => {
      const row = rowFrom(item, index);
      if (row && !byKey.has(row.key)) byKey.set(row.key, row);
    });
    const fresh = [...byKey.values()];

    const kept = await prisma.providerApp.count({ where: { missingSince: null } });
    // The first read of all (nothing kept yet) that lists no App Orbit can use is not a catalog: nothing is saved, so the list stays out of date
    // and is read again after a short wait, never a whole day later
    if (kept === 0 && fresh.length === 0) {
      console.error('[ProviderApps] The provider listed no Apps Orbit can use and none are kept yet: nothing is saved, and the list is read again soon');
      reportFailure('lib/provider-apps/refresh', 'The provider listed no Apps and none are kept');
      await release({ retryAfter: new Date(Date.now() + RETRY_AFTER_FAILURE_MS) });
      return { status: 'failed' };
    }
    if (kept > 0 && (fresh.length === 0 || fresh.length < kept * SHRINK_LIMIT)) {
      const bumped = await prisma.providerAppSync.updateMany({ where: { id: 'main', claimedUntil: mine() }, data: { shrunkReads: { increment: 1 }, heldBackCount: fresh.length } }).catch(() => null);
      if (bumped?.count === 0) return { status: 'busy' };
      const state = await prisma.providerAppSync.findUnique({ where: { id: 'main' }, select: { shrunkSince: true, shrunkReads: true } }).catch(() => null);
      const since = state?.shrunkSince ?? null;
      const believed = !!state && !!since && fresh.length > 0 && Date.now() - since.getTime() >= SHRINK_BELIEVED_AFTER_MS && state.shrunkReads >= SHRINK_BELIEVED_READS;
      if (!believed) {
        console.error(`[ProviderApps] The provider listed ${fresh.length} Apps and ${kept} were kept: the list is kept as it was for now`);
        if (state && !since) await prisma.providerAppSync.updateMany({ where: { id: 'main', claimedUntil: mine(), shrunkSince: null }, data: { shrunkSince: now } }).catch(() => undefined);
        await release({ retryAfter: new Date(Date.now() + RETRY_AFTER_HELD_BACK_MS) });
        return { status: 'held_back', count: fresh.length, kept };
      }
      console.error(`[ProviderApps] The provider has listed ${fresh.length} Apps for ${kept} kept, on ${state.shrunkReads} reads in a row: the shorter list is taken (the others are marked missing, never deleted)`);
    }

    try {
      const result = await save(fresh, claim, now);
      forgetProviderRows();
      for (const forget of afterSave) forget();
      return { status: 'refreshed', ...result };
    } catch (error) {
      if (error instanceof ClaimLost) {
        console.error('[ProviderApps] A read of the list ended after its claim ran out: nothing of it is written');
        reportFailure('lib/provider-apps/refresh', '[ProviderApps] A read of the list ended after its claim ran out: nothing of it …', error);
        return { status: 'busy' };
      }
      console.error('[ProviderApps] Could not save the list of Apps:', error instanceof Error ? error.message : 'unknown');
      await release({ retryAfter: new Date(Date.now() + RETRY_AFTER_FAILURE_MS) });
      return { status: 'failed' };
    }
  };
  try {
    return await whileClaimed();
  } catch (error) {
    console.error('[ProviderApps] The refresh stopped:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/provider-apps/refresh', '[ProviderApps] The refresh stopped', error);
    await release({ retryAfter: new Date(Date.now() + RETRY_AFTER_FAILURE_MS) });
    return { status: 'failed' };
  }
}

async function save(fresh: readonly AppRowValues[], claim: Date, now: Date): Promise<{ count: number; fresh: number; missing: number }> {
  return prisma.$transaction(
    async (tx) => {
      // Only while this reader still holds the list; the row stays locked to the end
      const held = await tx.providerAppSync.updateMany({ where: { id: 'main', claimedUntil: { equals: claim, gt: new Date() } }, data: { claimedUntil: claim } });
      if (held.count !== 1) throw new ClaimLost();
      const oldRows = await tx.providerApp.findMany({ select: { key: true, groups: true, connect: true } });
      const before = new Set(oldRows.map((row) => row.key));
      // One statement for the whole list: every App is added or brought up to date, and seen now (so no longer missing)
      const json = JSON.stringify(
        fresh.map((row) => ({
          key: row.key,
          name: row.name,
          name_key: row.nameKey,
          slug_key: row.slugKey,
          blurb: row.blurb,
          categories: row.categories,
          groups: row.groups,
          connect: row.connect,
          auth_schemes: row.authSchemes,
          logo_url: row.logoUrl,
          actions_count: row.actionsCount,
          provider_order: row.providerOrder,
        })),
      );
      await tx.$executeRaw`
        INSERT INTO "provider_apps" ("key","name","name_key","slug_key","blurb","categories","groups","connect","auth_schemes","logo_url","actions_count","provider_order","first_seen_at","last_seen_at","missing_since")
        SELECT r."key", r."name", r."name_key", r."slug_key", r."blurb", COALESCE(r."categories", '{}'), COALESCE(r."groups", '{}'), r."connect", COALESCE(r."auth_schemes", '{}'), r."logo_url", r."actions_count", r."provider_order", ${now}, ${now}, NULL
        FROM jsonb_to_recordset(${json}::jsonb) AS r("key" text, "name" text, "name_key" text, "slug_key" text, "blurb" text, "categories" text[], "groups" text[], "connect" text, "auth_schemes" text[], "logo_url" text, "actions_count" int, "provider_order" int)
        ON CONFLICT ("key") DO UPDATE SET
          "name" = EXCLUDED."name", "name_key" = EXCLUDED."name_key", "slug_key" = EXCLUDED."slug_key", "blurb" = EXCLUDED."blurb",
          "categories" = EXCLUDED."categories", "groups" = EXCLUDED."groups", "connect" = EXCLUDED."connect", "auth_schemes" = EXCLUDED."auth_schemes",
          "logo_url" = EXCLUDED."logo_url", "actions_count" = EXCLUDED."actions_count", "provider_order" = EXCLUDED."provider_order",
          "last_seen_at" = EXCLUDED."last_seen_at", "missing_since" = NULL`;
      // An App that now asks first (or no longer does) has its actions sorted again. The row of its list is locked here, so a save of its
      // actions that is under way ends first (it reads the groups with the list held); the list is then read again (a day old counts as stale)
      // and sorted by the new groups. No stored heading is left from the old ones. An App new to the list whose actions are already saved
      // (one a super admin named by hand, saved with no groups known) is sorted again the same way, now that its groups are known.
      const wasAskFirst = new Map(oldRows.map((row) => [row.key, asksFirstApp(row.groups)]));
      const flipped = fresh.filter((row) => !before.has(row.key) || wasAskFirst.get(row.key) !== asksFirstApp(row.groups)).map((row) => row.key);
      if (flipped.length > 0) {
        await tx.$executeRaw`UPDATE "app_action_catalogs" SET "refreshed_at" = TIMESTAMP 'epoch', "retry_after" = NULL WHERE "toolkit" = ANY(${flipped}::text[]) AND "refreshed_at" IS NOT NULL`;
      }
      // An App that needed no sign-in and now needs one: a connection made to it before names no account, so it is not signed in to it. It no
      // longer reads connected anywhere (Apps offers Connect, which starts the sign-in) and nothing of it runs until the person signs in.
      const neededNone = new Set(oldRows.filter((row) => row.connect === 'none').map((row) => row.key));
      const needsSignIn = fresh.filter((row) => neededNone.has(row.key) && row.connect !== 'none').map((row) => row.key);
      if (needsSignIn.length > 0) {
        await tx.appConnection.updateMany({ where: { source: 'ready_made', providerAccountId: null, providerToolkit: { in: needsSignIn } }, data: { providerConfirmedAt: null } });
      }
      // An App the list no longer says needs a setup (it now connects by a sign-in, a key or nothing): whoever asked for it is told it is ready
      const ready = fresh.filter((row) => row.connect !== 'setup').map((row) => row.key);
      await tx.$executeRaw`UPDATE "app_setup_asks" SET "ready_at" = ${now}, "notified_at" = NULL, "claimed_at" = NULL WHERE "ready_at" IS NULL AND "app_key" = ANY(${ready}::text[])`;
      // Not in this read: marked, never deleted
      const seen = fresh.map((row) => row.key);
      const marked = await tx.$executeRaw`UPDATE "provider_apps" SET "missing_since" = ${now} WHERE "missing_since" IS NULL AND "key" <> ALL(${seen}::text[])`;

      // Two Apps with one cleaned name show once (the ones not seen now are weighed too: they still work)
      const all = await tx.providerApp.findMany({ select: { key: true, name: true, connect: true, providerOrder: true, duplicateOf: true, missingSince: true } });
      const flags = new Map(fresh.map((row) => [row.key, row.mcpName]));
      // One name is all of it (two long names that only start the same are two Apps), not the 60-character key asks are matched on
      const hidden = duplicatesOf(all.map((row) => ({ ...row, nameKey: fullNameKeyOf(row.name), mcpName: flags.get(row.key) ?? /(^|_)mcp$/.test(row.key), missing: row.missingSince !== null })));
      const changes = all.filter((row) => (hidden.get(row.key) ?? null) !== row.duplicateOf).map((row) => ({ key: row.key, duplicate_of: hidden.get(row.key) ?? null }));
      if (changes.length > 0) {
        await tx.$executeRaw`
          UPDATE "provider_apps" p SET "duplicate_of" = c."duplicate_of"
          FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS c("key" text, "duplicate_of" text) WHERE p."key" = c."key"`;
      }
      await tx.providerAppSync.updateMany({
        where: { id: 'main', claimedUntil: claim },
        data: { refreshedAt: now, claimedUntil: null, retryAfter: null, lastCount: fresh.length, heldBackCount: null, shrunkSince: null, shrunkReads: 0 },
      });
      return { count: fresh.length, fresh: fresh.filter((row) => !before.has(row.key)).length, missing: Number(marked) };
    },
    { maxWait: 15_000, timeout: 60_000 },
  );
}

/**
 * Makes sure the list is there and not older than a day. A list that is there is used as it is while a newer one is read in the
 * background; a list never read is waited for up to `waitMs`. Never throws.
 */
export async function ensureProviderApps(waitMs = 0): Promise<void> {
  try {
    const sync = () => prisma.providerAppSync.findUnique({ where: { id: 'main' } });
    const state = await sync();
    if (state?.refreshedAt && Date.now() - state.refreshedAt.getTime() < LIST_MAX_AGE_MS) return;
    // A failed or held back read is waited out: nothing to start, and nothing would come to wait for
    if (state?.retryAfter && state.retryAfter.getTime() > Date.now()) return;
    const run = refreshProviderApps().catch((): RefreshOutcome => ({ status: 'failed' }));
    if (state?.refreshedAt || waitMs <= 0) return;
    // Never read yet: waited for, here or in the process that holds the claim
    const until = Date.now() + waitMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([run, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), waitMs)))]);
    if (timer) clearTimeout(timer);
    if (outcome && outcome.status !== 'busy') return;
    while (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const now = await sync();
      if (now?.refreshedAt) return;
      if (!now?.claimedUntil || now.claimedUntil.getTime() <= Date.now()) return;
    }
  } catch (error) {
    console.error('[ProviderApps] Could not check the list of Apps:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/provider-apps/refresh', '[ProviderApps] Could not check the list of Apps', error);
  }
}
