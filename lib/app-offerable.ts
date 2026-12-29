import { prisma } from '@/lib/db';
import { connectedState, confirmIfPending } from '@/lib/app-connections';
import { ownerAskingThrough } from '@/lib/brick-make';
import { getAdapter } from '@/lib/app-adapter';
import { readyMadeToOffer } from '@/lib/provider-apps/offers';
import { getGitHubApp } from '@/lib/github/app';
import { GITHUB_BLURB, GITHUB_CATALOG_KEY, GITHUB_ROW_KEY } from '@/lib/github/connection';
import { sameApp } from '@/lib/app-same';
import { selectionForBrick } from '@/lib/app-selection';
import { providerPause } from '@/lib/app-route-events';
import { topicKey } from '@/lib/brick-offers';

/** One app on the list as the bot server needs it to tell a Brick what it may offer its owner. Never the link or the sign-in. */
export interface OfferableApp {
  key: string;
  name: string;
  blurb: string;
  /**
   * Which call connects it, the same two the Apps page uses: `listed` is an app of the list a super admin keeps, and GitHub through
   * Universe's own GitHub App (POST /api/me/apps { catalogKey }); `readyMade` is a ready-made app (POST /api/me/apps/ready-made).
   */
  kind: 'listed' | 'readyMade';
  /** The owner's own connection made from it, when they have one. */
  connectionId: string | null;
  /** That connection is signed in and works. */
  connected: boolean;
  /** This Brick already has a grant on it. */
  usable: boolean;
  quickKey?: string;
  keyed?: boolean;
  payerLine?: string;
  onHold?: string;
}

const nameKey = (name: string) => name.trim().toLowerCase();

/**
 * The apps a Brick may offer its owner ("Let it use Gmail" once connected, and not yet used by this Brick): every app a person can
 * connect from the Apps page, so the chat offers exactly what "Connect another" shows there, before and after they connect it:
 *  - GitHub through Universe's own GitHub App, first, once a super admin has made that app (never before: it cannot sign anyone in);
 *  - every app of the list a super admin keeps that is on;
 *  - every ready-made app that is on, while the adapter is (none without it; it answers as if it did not exist);
 *  - never an App the person already added themselves, by its link or with their key (lib/app-same.ts): their own copy comes first.
 * Each comes with the owner's own connection of it. Only for the owner of Brick `viaBrickId`; for anyone else, and for a room
 * bot, null, the same as for a Brick that does not exist.
 *
 * The ready-made Apps are the ones the owner has, plus at most 20 of the most connected in Universe, or the first 20 matches of `query`:
 * there are about two thousand, and none of them is ever offered all at once.
 */
export async function offerableForBrick(viaBrickId: string, userId: string, query?: string): Promise<OfferableApp[] | null> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  if (!ownerId) return null;
  return offersOfOwner(viaBrickId, ownerId, query);
}

/** The first chat uses the same list as offer_app. Its owner comes only from the signed-in account, never a query parameter. */
export async function firstChatApps(viaBrickId: string, ownerId: string) {
  const brick = await prisma.bot.findFirst({
    where: { id: viaBrickId, ownerId, roomId: null, enabled: true, deletedAt: null },
    select: { id: true },
  });
  if (!brick) return null;
  const [all, previous] = await Promise.all([
    offersOfOwner(viaBrickId, ownerId),
    prisma.brickOffer.findMany({ where: { userId: ownerId }, select: { topic: true } }),
  ]);
  // A previous suggestion (including “Not now”) is never made again without an explicit request.
  const seen = new Set(previous.map((row) => row.topic));
  const apps = all.filter((app) => !app.usable && !app.onHold && !seen.has(topicKey(`app ${app.key}`) ?? ''));
  if (apps.length) return { apps, hasApps: true };
  // An empty offer list can also mean the person has already connected their Apps.
  const selection = await selectionForBrick(viaBrickId, ownerId);
  return { apps, hasApps: selection?.routes.some((one) => one.selected && !one.failure) ?? false };
}

async function offersOfOwner(viaBrickId: string, ownerId: string, query?: string): Promise<OfferableApp[]> {
  const adapterOn = getAdapter() !== null;
  const [entries, githubApp, mine] = await Promise.all([
    prisma.appCatalogEntry.findMany({ where: { enabled: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    getGitHubApp(),
    prisma.appConnection.findMany({
      where: { ownerId, OR: [{ catalogKey: { not: null } }, { providerToolkit: { not: null } }] },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  // The ready-made Apps to offer: the ones the person has, and the most connected in Universe (or the first matches of what they look for), at
  // most a short list, never the two thousand there are. Read by key from the cached list. None while the adapter is off.
  const readyMade = adapterOn ? await readyMadeToOffer(mine.flatMap((row) => (row.providerToolkit ? [row.providerToolkit] : [])), query) : [];
  // A refused key or an unreachable link stays in place. Recovery is a separate owner decision.
  const added = await prisma.appConnection.findMany({ where: { ownerId, OR: [{ kind: 'direct' }, { kind: 'mcp', source: { in: ['link', 'listed'] } }] } });
  // Only the connections this answer can show are asked about: a ready-made one whose app is off, or any while the adapter is
  // off, never makes the owner wait for the provider (or fail on its answer)
  const shownReadyMade = new Set(readyMade.filter((app) => app.enabled).map((app) => app.key));
  const showable = mine.filter((row) => {
    if (row.catalogKey) return true;
    if (!row.providerToolkit || !adapterOn) return false;
    // The older ready-made GitHub connection is only read for the GitHub row below
    if (row.providerToolkit === GITHUB_ROW_KEY && githubApp) return true;
    return shownReadyMade.has(row.providerToolkit);
  });
  const confirmedFirst = await Promise.all(showable.map(confirmIfPending));
  // A sign-in the provider just confirmed may have been granted to this Brick while it was being asked: connection and grant are
  // read together again for those, so a connection that already had its grant is not reported as not used yet
  const asked = showable.filter((row) => row.source === 'ready_made' && !row.providerConfirmedAt).map((row) => row.id);
  const reread =
    asked.length > 0
      ? await prisma.appConnection.findMany({
          where: { id: { in: asked }, ownerId },
        })
      : [];
  const confirmed = confirmedFirst.flatMap((row) => {
    if (!asked.includes(row.id)) return [row];
    const fresh = reread.find((one) => one.id === row.id);
    // Gone while it was being asked: not offered as connected
    return fresh ? [{ ...fresh, providerConfirmedAt: fresh.providerConfirmedAt ?? row.providerConfirmedAt }] : [];
  });
  const byCatalogKey = new Map(confirmed.filter((row) => row.catalogKey).map((row) => [row.catalogKey as string, row]));
  const byToolkit = new Map(confirmed.filter((row) => row.providerToolkit).map((row) => [row.providerToolkit as string, row]));
  // Re-read the Brick after pending sign-ins. The presence of a grant alone is never evidence that it can run.
  const selection = await selectionForBrick(viaBrickId, ownerId);
  if (!selection) return [];
  const paused = adapterOn && !!await providerPause();
  const routes = selection.routes;
  // An App the owner switched off on this Brick is not offered to it again: the choice to have it there is theirs
  const switchedOff = new Set((await prisma.botMcpServer.findMany({
    where: { botId: viaBrickId, enabled: false, connectionId: { not: null } }, select: { connectionId: true },
  })).map((grant) => grant.connectionId));
  const chosen = (id?: string) => routes.find((one) => one.connectionId === id && one.selected);
  const alreadyAdded = (app: { key: string; name: string }, withListed = false) =>
    routes.some((one) => !one.quick && sameApp(one, app)) ||
    added.some((own) => (withListed || own.source !== 'listed') && sameApp(own, app));
  const view = (row: (typeof confirmed)[number] | undefined) => {
    const selected = chosen(row?.id);
    const connected = !!row && connectedState(row).connected && !selected?.failure;
    return {
      connectionId: row?.id ?? null, connected, usable: (connected && !!selected) || (!!row && switchedOff.has(row.id)),
      ...(selected?.message ? { onHold: selected.message } : {}),
      ...(selected?.quick ? { payerLine: selected.payer } : {}),
    };
  };
  const alternative = (entry: { key: string; name: string }) => readyMade.find((app) =>
    app.enabled && (app.key === entry.key || nameKey(app.name) === nameKey(entry.name)));

  const out: OfferableApp[] = [];
  // Listed apps are all offered, each once by its key (two may share a name, as "Connect another" lists them). A ready-made
  // app that has the key or the name of a listed one is shown once, as the listed one (the Apps page does the same); two
  // ready-made apps with the same name stay separate.
  const listedKeys = new Set<string>();
  const listedNames = new Set<string>();
  const addListed = (app: OfferableApp) => {
    if (listedKeys.has(app.key)) return;
    listedKeys.add(app.key);
    listedNames.add(nameKey(app.name));
    out.push(app);
  };

  if (githubApp) {
    // An older ready-made GitHub connection that still works is the person's GitHub: they are not asked to connect a second one.
    // Never while the adapter is off: the ready-made routes answer as if it did not exist, so it could not be used.
    const older = byToolkit.get(GITHUB_ROW_KEY);
    const own = byCatalogKey.get(GITHUB_CATALOG_KEY) ?? (adapterOn && !chosen(older?.id) && older && connectedState(older).connected ? older : undefined);
    if (!chosen(older?.id) || chosen(own?.id)) addListed({ key: GITHUB_ROW_KEY, name: 'GitHub', blurb: GITHUB_BLURB, kind: 'listed', ...view(own) });
  }
  for (const entry of entries) {
    const own = byCatalogKey.get(entry.key);
    const quick = alternative(entry);
    const grant = own && routes.find((one) => one.connectionId === own.id);
    if (grant && !grant.selected || (quick && chosen(byToolkit.get(quick.key)?.id) && !chosen(own?.id))) continue;
    // A listed App the person already connected is shown as connected; one they only have by their own link is not suggested at all
    if (!own && alreadyAdded(entry)) continue;
    addListed({
      key: entry.key, name: entry.name, blurb: entry.blurb, kind: 'listed', ...view(own),
      ...(quick && !paused && !(githubApp && quick.key === GITHUB_ROW_KEY) ? { quickKey: quick.key, keyed: quick.keyed === true } : {}),
    });
  }
  for (const app of readyMade) {
    if (!app.enabled) continue;
    const existing = byToolkit.get(app.key);
    if (existing && routes.some((one) => one.connectionId === existing.id && !one.selected)) continue;
    if (!chosen(existing?.id) && (paused || listedKeys.has(app.key) || listedNames.has(nameKey(app.name)) || alreadyAdded(app, true))) continue;
    out.push({ key: app.key, name: app.name, blurb: '', kind: 'readyMade', keyed: app.keyed === true, ...view(existing) });
  }
  return out;
}
