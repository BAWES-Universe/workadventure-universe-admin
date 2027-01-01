import { prisma } from '@/lib/db';
import { getAdapter, type KeyField, type ProviderAppDetail } from '@/lib/app-adapter';
import { ensureAppActions } from '@/lib/app-actions/catalog';
import { MAX_ACTION_ROWS } from '@/lib/app-actions/grant';
import { asksFirstApp, withAskFirst, withoutProvider } from '@/lib/app-actions/sort';
import type { Heading } from '@/lib/mcp-tool-policy';
import { checkPending, DETAIL_WAIT_MS, logoPath, mineFor, type DirectoryApp } from '@/lib/provider-apps/directory';
import { hasOwnSignIn, ownSignInWords } from '@/lib/app-own-sign-in-read';
import { AppConnectionError } from '@/lib/app-connections';
import { resolveApp } from '@/lib/provider-apps/resolve';
import { forgetAfterRefresh } from '@/lib/provider-apps/refresh';
import type { Connect } from '@/lib/provider-apps/values';

/**
 * One App's page: its card, what it can do under the four headings (from the list Universe already keeps, lib/app-actions: never waited
 * for, so the page never hangs on a slow read), and for an App connected with the person's own key, the fields to type.
 */

const SAMPLE = 5;
let detailKeepMs = process.env.JEST_WORKER_ID ? 0 : 30 * 60_000;
/** The provider's answer about one App is asked for at most this long: a slow answer leaves the fields out, never the page. */
let detailWaitMs = DETAIL_WAIT_MS;
const detailKept = new Map<string, { at: number; detail: ProviderAppDetail | null }>();
/** One read of an App's detail at a time; a read that is under way is shared, and lands in what is kept even when it comes after the wait. */
const reading = new Map<string, Promise<ProviderAppDetail | null>>();
/** Bumped when what is kept is let go: a read that started before is not kept (it may be from before the change). */
let generation = 0;

export function forgetDetails(): void {
  detailKept.clear();
  reading.clear();
  generation += 1;
}
forgetAfterRefresh(forgetDetails);

/** Tests only: how long a detail is kept and waited for. */
export function detailTimesForTests(times: { keepMs: number; waitMs: number }): void {
  detailKeepMs = times.keepMs;
  detailWaitMs = times.waitMs;
  forgetDetails();
}

/**
 * How the provider says the App signs in (key fields, callback address), kept for a while; null when it could not be asked in time. A slow
 * answer is not waited for (the page shows without it), but it is kept when it comes, so the next view has it.
 */
export async function providerDetail(key: string): Promise<ProviderAppDetail | null> {
  const hit = detailKept.get(key);
  if (hit && Date.now() - hit.at < detailKeepMs) return hit.detail;
  const adapter = getAdapter();
  if (!adapter?.providerAppDetail) return null;
  let pending = reading.get(key);
  if (!pending) {
    const started = generation;
    const read: Promise<ProviderAppDetail | null> = adapter
      .providerAppDetail(key)
      .then((detail) => {
        if (started === generation) {
          if (detailKept.size > 500) detailKept.clear();
          detailKept.set(key, { at: Date.now(), detail });
        }
        return detail;
      })
      .catch((error: unknown) => {
        console.error('[ProviderApps] Could not read how an App signs in:', error instanceof Error ? error.message : 'unknown');
        return null;
      })
      .finally(() => {
        if (reading.get(key) === read) reading.delete(key);
      });
    reading.set(key, read);
    pending = read;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const detail = await Promise.race([pending, new Promise<'slow'>((resolve) => (timer = setTimeout(() => resolve('slow'), detailWaitMs)))]);
    return detail === 'slow' ? null : detail;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const HEADINGS = ['looksUp', 'makesNew', 'changesThings', 'deletesOrSends'] as const;
export type ActionHeading = (typeof HEADINGS)[number];

export interface DirectoryDetail extends DirectoryApp {
  description: string;
  /** How many actions are under each heading, or null while the list is not read yet. */
  actionsByHeading: Record<ActionHeading, number> | null;
  sampleActions: { name: string; heading: ActionHeading }[];
  /** Only when asked for (`all`): every action, in the provider's order; null while the list is not read yet. `cut` is true when the App has more than the most that are given. */
  allActions?: { name: string; heading: ActionHeading }[] | null;
  cut?: boolean;
  /** Only for an App connected with the person's own key; null while the provider could not say. */
  keyFields: { name: string; label: string; secret: boolean; required: boolean; hint: string | null }[] | null;
  guideUrl: string | null;
}

/** An older ready-made sign-in the person finished late counts before the page offers them the App's own sign-in. */
async function readyMadeSettled(ownerId: string, key: string): Promise<void> {
  if (!(await hasOwnSignIn(key))) return;
  const pending = await prisma.appConnection.findFirst({ where: { ownerId, providerToolkit: key, providerConfirmedAt: null } });
  if (pending && (await checkPending(pending, detailWaitMs)) === 'slow') throw new AppConnectionError(503, 'unavailable');
}

/** The App's page for a person, or null when it is not listed or is turned off. */
export async function directoryDetail(ownerId: string, key: string, options: { all?: boolean } = {}): Promise<DirectoryDetail | null> {
  const app = await resolveApp(key);
  if (!app || !app.enabled) return null;
  // The list of what it can do: read in the background when it is not there or is a day old; never waited for
  void ensureAppActions(key, 0).catch(() => undefined);
  // The list is read first: a list that says it was read is saved whole (its actions and its mark in one step), so what is counted after is that list
  const catalog = await prisma.appActionCatalog.findUnique({ where: { toolkit: key }, select: { refreshedAt: true } });
  const read = !!catalog?.refreshedAt;
  // A money or social App: each stored heading is shown with the ask-first rule laid over it, from the App's groups as they are now (a heading
  // saved before the App became one is sorted again in the background; the page never shows it looser meanwhile)
  const strict = asksFirstApp(app.groups);
  const headingOf = (row: { slug: string; heading: string }) => (strict && (HEADINGS as readonly string[]).includes(row.heading) ? withAskFirst(row.heading as Heading, row.slug, app.groups) : row.heading);
  const [grouped, sample, mine, detail] = await Promise.all([
    !read
      ? Promise.resolve([])
      : strict
        ? prisma.appAction.findMany({ where: { toolkit: key }, select: { slug: true, heading: true } }).then((rows) => {
            const by = new Map<string, number>();
            for (const row of rows) by.set(headingOf(row), (by.get(headingOf(row)) ?? 0) + 1);
            return [...by].map(([heading, n]) => ({ heading, _count: { _all: n } }));
          })
        : prisma.appAction.groupBy({ by: ['heading'], where: { toolkit: key }, _count: { _all: true } }),
    read ? prisma.appAction.findMany({ where: { toolkit: key }, orderBy: [{ position: 'asc' }], take: SAMPLE, select: { slug: true, title: true, heading: true } }) : Promise.resolve([]),
    readyMadeSettled(ownerId, key).then(() => mineFor(ownerId, [key])),
    app.connect === 'key' ? providerDetail(key) : Promise.resolve(null),
  ]);
  // With its own sign-in on, the App is one tap whatever the ready-made way asks for: no key fields, no setup to ask for
  const ownSignIn = ownSignInWords(mine.own.get(key));
  // "See all": the first MAX_ACTION_ROWS in the provider's order (one more is read to know whether it was cut); only from the list already kept
  const every = options.all && read ? await prisma.appAction.findMany({ where: { toolkit: key }, orderBy: [{ position: 'asc' }], take: MAX_ACTION_ROWS + 1, select: { slug: true, title: true, heading: true } }) : [];
  const counts: Record<ActionHeading, number> = { looksUp: 0, makesNew: 0, changesThings: 0, deletesOrSends: 0 };
  for (const row of grouped) if ((HEADINGS as readonly string[]).includes(row.heading)) counts[row.heading as ActionHeading] = row._count._all;
  return {
    key,
    name: app.name,
    blurb: app.blurb,
    description: app.blurb,
    groups: app.groups,
    connect: ownSignIn ? 'signIn' : (app.connect as Connect),
    logo: app.logoUrl ? logoPath(key) : null,
    actions: app.actionsCount,
    connectionId: mine.connections.get(key) ?? null,
    asked: mine.asked.has(key),
    ...(ownSignIn ? { ownSignIn } : {}),
    actionsByHeading: read ? counts : null,
    sampleActions: read ? sample.filter((row) => (HEADINGS as readonly string[]).includes(row.heading)).map((row) => ({ name: row.title, heading: headingOf(row) as ActionHeading })) : [],
    ...(options.all
      ? {
          allActions: read ? every.slice(0, MAX_ACTION_ROWS).filter((row) => (HEADINGS as readonly string[]).includes(row.heading)).map((row) => ({ name: row.title, heading: headingOf(row) as ActionHeading })) : null,
          cut: every.length > MAX_ACTION_ROWS,
        }
      : {}),
    keyFields: app.connect === 'key' && !ownSignIn ? (detail ? detail.keyFields.map((field: KeyField) => ({ ...field, label: withoutProvider(field.label) || field.name, hint: field.hint ? withoutProvider(field.hint) || null : null })) : null) : null,
    guideUrl: app.connect === 'key' && !ownSignIn ? (detail?.guideUrl ?? null) : null,
  };
}
