import { prisma } from '@/lib/db';
import { getAdapter, type KeyField, type ProviderAppDetail } from '@/lib/app-adapter';
import { ensureAppActions } from '@/lib/app-actions/catalog';
import { MAX_ACTION_ROWS } from '@/lib/app-actions/grant';
import { withoutProvider } from '@/lib/app-actions/sort';
import { logoPath, type DirectoryApp } from '@/lib/provider-apps/directory';
import { resolveApp } from '@/lib/provider-apps/resolve';
import { forgetAfterRefresh } from '@/lib/provider-apps/refresh';
import type { Connect } from '@/lib/provider-apps/values';

/**
 * One App's page: its card, what it can do under the four headings (from the list Universe already keeps, lib/app-actions: never waited
 * for, so the page never hangs on a slow read), and for an App connected with the person's own key, the fields to type.
 */

const SAMPLE = 5;
const DETAIL_KEEP_MS = process.env.JEST_WORKER_ID ? 0 : 30 * 60_000;
/** The provider's answer about one App is asked for at most this long: a slow answer leaves the fields out, never the page. */
const DETAIL_WAIT_MS = 4_000;
const detailKept = new Map<string, { at: number; detail: ProviderAppDetail | null }>();

export function forgetDetails(): void {
  detailKept.clear();
}
forgetAfterRefresh(forgetDetails);

/** How the provider says the App signs in (key fields, callback address), kept for a while; null when it could not be asked in time. */
export async function providerDetail(key: string): Promise<ProviderAppDetail | null> {
  const hit = detailKept.get(key);
  if (hit && Date.now() - hit.at < DETAIL_KEEP_MS) return hit.detail;
  const adapter = getAdapter();
  if (!adapter?.providerAppDetail) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const detail = await Promise.race([adapter.providerAppDetail(key), new Promise<'slow'>((resolve) => (timer = setTimeout(() => resolve('slow'), DETAIL_WAIT_MS)))]);
    if (detail === 'slow') return null;
    if (detailKept.size > 500) detailKept.clear();
    detailKept.set(key, { at: Date.now(), detail });
    return detail;
  } catch (error) {
    console.error('[ProviderApps] Could not read how an App signs in:', error instanceof Error ? error.message : 'unknown');
    return null;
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

/** The App's page for a person, or null when it is not listed or is turned off. */
export async function directoryDetail(ownerId: string, key: string, options: { all?: boolean } = {}): Promise<DirectoryDetail | null> {
  const app = await resolveApp(key);
  if (!app || !app.enabled) return null;
  // The list of what it can do: read in the background when it is not there or is a day old; never waited for
  void ensureAppActions(key, 0).catch(() => undefined);
  // The list is read first: a list that says it was read is saved whole (its actions and its mark in one step), so what is counted after is that list
  const catalog = await prisma.appActionCatalog.findUnique({ where: { toolkit: key }, select: { refreshedAt: true } });
  const read = !!catalog?.refreshedAt;
  const [grouped, sample, connection, ask, detail] = await Promise.all([
    read ? prisma.appAction.groupBy({ by: ['heading'], where: { toolkit: key }, _count: { _all: true } }) : Promise.resolve([]),
    read ? prisma.appAction.findMany({ where: { toolkit: key }, orderBy: [{ position: 'asc' }], take: SAMPLE, select: { title: true, heading: true } }) : Promise.resolve([]),
    prisma.appConnection.findFirst({ where: { ownerId, providerToolkit: key }, select: { id: true } }),
    prisma.appSetupAsk.findUnique({ where: { appKey_personId: { appKey: key, personId: ownerId } }, select: { id: true } }),
    app.connect === 'key' ? providerDetail(key) : Promise.resolve(null),
  ]);
  // "See all": the first MAX_ACTION_ROWS in the provider's order (one more is read to know whether it was cut); only from the list already kept
  const every = options.all && read ? await prisma.appAction.findMany({ where: { toolkit: key }, orderBy: [{ position: 'asc' }], take: MAX_ACTION_ROWS + 1, select: { title: true, heading: true } }) : [];
  const counts: Record<ActionHeading, number> = { looksUp: 0, makesNew: 0, changesThings: 0, deletesOrSends: 0 };
  for (const row of grouped) if ((HEADINGS as readonly string[]).includes(row.heading)) counts[row.heading as ActionHeading] = row._count._all;
  return {
    key,
    name: app.name,
    blurb: app.blurb,
    description: app.blurb,
    groups: app.groups,
    connect: app.connect as Connect,
    logo: app.logoUrl ? logoPath(key) : null,
    actions: app.actionsCount,
    connectionId: connection?.id ?? null,
    asked: !!ask,
    actionsByHeading: read ? counts : null,
    sampleActions: read ? sample.filter((row) => (HEADINGS as readonly string[]).includes(row.heading)).map((row) => ({ name: row.title, heading: row.heading as ActionHeading })) : [],
    ...(options.all
      ? {
          allActions: read ? every.slice(0, MAX_ACTION_ROWS).filter((row) => (HEADINGS as readonly string[]).includes(row.heading)).map((row) => ({ name: row.title, heading: row.heading as ActionHeading })) : null,
          cut: every.length > MAX_ACTION_ROWS,
        }
      : {}),
    keyFields: app.connect === 'key' ? (detail ? detail.keyFields.map((field: KeyField) => ({ ...field, label: withoutProvider(field.label) || field.name, hint: field.hint ? withoutProvider(field.hint) || null : null })) : null) : null,
    guideUrl: app.connect === 'key' ? (detail?.guideUrl ?? null) : null,
  };
}
