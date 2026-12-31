import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { linkFollowsLatest } from '@/lib/artifacts';
import { discoverStatus, SCOPES_OPEN_BY_LINK, type DiscoverStatus } from '@/lib/discover';
import { playerShelves } from '@/lib/discover-browse';
import { publicPins } from '@/lib/daily-publishing/read';
import { libraryAccess } from '@/lib/library-service';
import { bricksSeenBy } from '@/lib/brick-seen';

/**
 * What a person's own page shows them (Khalid, 31 Dec 2026): their Bricks, and what they made with where each creation is. Only ever
 * answered to the person themselves (lib/discover-makers.ts asks who is signed in first).
 */

// One screen of cards at most: GitHub's default page size. https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
export const YOURS_PAGE = 30;
// How many creations are asked where they stand on Discover at once, so one page never takes every database connection
const AT_ONCE = 5;

export interface YoursItem {
  id: string;
  title: string;
  kind: string;
  /** The latest version: the owner's own picture of it. */
  version: number;
  botId: string;
  botName: string;
  openScope: string;
  /** Whether a published version, or an older page whose link shows every change, is what a link opens. */
  published: boolean;
  /** Something is published and the latest version is newer than it, as the Share panel's "newer changes". */
  newer?: true;
  /** Where it stands on Discover; absent when it was not put there. */
  discover?: { state: 'on_discover' | 'checking' | 'not_listed'; shelf?: { en: string; ar: string }; version?: number };
  /** The team Libraries that hold it, by name. */
  teams: string[];
  /** Pinned to the top of the page, with the reason shown beside it (it may be empty). */
  pin?: { version: number; why: string };
}

/** The same reading of Orbit's answer as the Share panel's Discover row, so the two never disagree. */
export function discoverOf(status: DiscoverStatus | undefined, published: boolean, shelves: Map<string, { en: string; ar: string }>): YoursItem['discover'] {
  if (!status || !status.on || (!published && !status.held)) return undefined;
  if (status.held) return { state: 'not_listed' };
  if (status.state === 'checking' || (status.state === 'cant_verify' && status.reason?.code === 'check_unavailable')) return { state: 'checking' };
  if (status.state !== 'on_discover') return { state: 'not_listed' };
  // With no category chosen it is shown as new, as the Share panel says
  const shelf = shelves.get(status.shelf.chosen ?? 'new');
  return { state: 'on_discover', ...(shelf ? { shelf } : {}), ...(status.version ? { version: status.version } : {}) };
}

/** The names of the team Libraries holding each of these creations. Only Libraries this person can still open. */
async function teamsOf(userId: string, ids: string[], now: Date): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const copies = await prisma.libraryItem.findMany({
    where: { sourceArtifactId: { in: ids }, withdrawnAt: null },
    select: { sourceArtifactId: true, universeId: true, universe: { select: { name: true } } },
    orderBy: [{ universeId: 'asc' }],
  });
  const open = new Map<string, boolean>();
  for (const copy of copies) {
    if (!open.has(copy.universeId)) open.set(copy.universeId, !!(await libraryAccess(copy.universeId, userId, now)));
    if (!open.get(copy.universeId) || !copy.sourceArtifactId) continue;
    out.set(copy.sourceArtifactId, [...(out.get(copy.sourceArtifactId) ?? []), copy.universe.name]);
  }
  return out;
}

const fields = {
  id: true, title: true, kind: true, latestVersion: true, makerBotId: true, makerName: true, openScope: true,
  publishedVersion: true, followsLatest: true,
} as const;
type Row = Prisma.ArtifactGetPayload<{ select: typeof fields }>;

export async function yoursFor(userId: string, input: { offset?: number; limit?: number; bot?: string; q?: string }) {
  const now = new Date();
  const offset = input.offset ?? 0;
  const limit = input.limit ?? YOURS_PAGE;
  const where: Prisma.ArtifactWhereInput = {
    ownerId: userId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], ...(input.bot ? { makerBotId: input.bot } : {}),
    // The search in "See all": the title, whatever its letter case
    ...(input.q ? { title: { contains: input.q, mode: 'insensitive' as const } } : {}),
  };
  const { pins } = await prisma.$transaction((tx) => publicPins(tx, userId));
  // The pinned creation is first, as it is on the page others see
  const top = pins[0]?.artifactId;
  const pinned = top ? await prisma.artifact.findFirst({ where: { AND: [where, { id: top }] }, select: fields }) : null;
  const rest: Prisma.ArtifactWhereInput = pinned ? { AND: [where, { id: { not: pinned.id } }] } : where;
  const skip = pinned ? Math.max(0, offset - 1) : offset;
  const first = pinned && offset === 0 ? [pinned] : [];
  const [total, others] = await Promise.all([
    prisma.artifact.count({ where }),
    prisma.artifact.findMany({ where: rest, select: fields, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], skip, take: limit - first.length }),
  ]);
  const rows: Row[] = [...first, ...others];
  const ids = rows.map((row) => row.id);

  const asked = new Set((await prisma.discoverItem.findMany({ where: { artifactId: { in: ids } }, select: { artifactId: true } })).map((item) => item.artifactId));
  const statuses = new Map<string, DiscoverStatus>();
  const listed = rows.filter((row) => asked.has(row.id));
  for (let at = 0; at < listed.length; at += AT_ONCE) {
    await Promise.all(listed.slice(at, at + AT_ONCE).map(async (row) => {
      statuses.set(row.id, await discoverStatus({ kind: 'artifact', id: row.id }, now));
    }));
  }
  // The same categories the Share panel is given
  const shelves = new Map((await playerShelves()).shelves.map((shelf) => [shelf.id, shelf.label]));
  const teams = await teamsOf(userId, ids, now);
  const why = new Map(pins.map((pin) => [pin.artifactId, { version: pin.version, why: pin.why }]));

  const items: YoursItem[] = rows.map((row) => {
    // Taken back to "Just you" (or the chat), a page keeps its published number but shows nothing to anyone: as the Share
    // panel does, it counts as published only while its link is on
    const release = SCOPES_OPEN_BY_LINK.includes(row.openScope) ? row.publishedVersion : null;
    const published = release !== null || linkFollowsLatest(row);
    const discover = discoverOf(statuses.get(row.id), release !== null, shelves);
    const pin = why.get(row.id);
    const newer = release !== null && release < row.latestVersion ? (true as const) : undefined;
    return {
      id: row.id, title: row.title, kind: row.kind, version: row.latestVersion, botId: row.makerBotId, botName: row.makerName,
      openScope: row.openScope, published, ...(newer ? { newer } : {}), ...(discover ? { discover } : {}), teams: teams.get(row.id) ?? [], ...(pin ? { pin } : {}),
    };
  });
  const end = offset + items.length;

  const [bricks, made] = await Promise.all([
    bricksSeenBy(userId, userId),
    prisma.artifact.groupBy({ by: ['makerBotId'], where: { ownerId: userId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, _count: { _all: true } }),
  ]);
  const counts = new Map(made.map((row) => [row.makerBotId, row._count._all]));
  return {
    bricks: bricks.map((brick) => ({ ...brick, made: counts.get(brick.id) ?? 0 })),
    items, total, next: end < total && items.length > 0 ? end : null,
  };
}
