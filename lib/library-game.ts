import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { ArtifactError } from '@/lib/artifacts';
import { libraryAccess, shutOut, loadForMember, resolveUser } from '@/lib/library-service';
import type { Person } from '@/lib/artifact-service';
import { follows, versionToShare } from '@/lib/library-follow';

/**
 * What the game's Library screens need beside lib/library-service.ts: which teams a person is in (the switcher, the number
 * of members a confirmation names, and whether an artifact of theirs already has a team copy there), the teams they left
 * that keep copies they added, and reports to a team's admins. Every answer about a team goes through libraryAccess, the
 * one rule for who is in a Library.
 */

export interface LibraryTeamCopy {
  itemId: string;
  latestVersion: number;
  /** When the team's newest version was made. */
  updatedAt: string;
  /** Which version of the personal artifact that newest version was copied from. */
  sourceVersion: number | null;
  /** The person added it, so they may update it. */
  mine: boolean;
  /** When it was first added: "In the Library since". */
  addedAt: string;
  /** The next version the person publishes goes here by itself. */
  follows: boolean;
  /** The person has a newer version than this one: the published one, or their latest while no link shows a fixed version. */
  behind: boolean;
}

export interface LibraryTeam {
  id: string;
  name: string;
  slug: string;
  /** People in the team now: the owner and every member with an account. */
  members: number;
  copy?: LibraryTeamCopy;
}

export interface LibraryTeams {
  teams: LibraryTeam[];
  /** Teams the person is no longer in that keep copies they added: the name and how many, nothing else. */
  left: { id: string; name: string; items: number }[];
}

function signIn(): ArtifactError {
  return new ArtifactError('sign_in_required', 403, 'Sign in to use a team Library.');
}

async function memberCount(universeId: string, ownerId: string): Promise<number> {
  const members = await prisma.universeMember.count({ where: { universeId, userId: { not: ownerId }, user: { isGuest: false } } });
  return members + 1;
}

type Own = { id: string; openScope: string; followsLatest: boolean; publishedVersion: number | null; latestVersion: number };

/** The team copy of this person's own artifact in one Library. A withdrawn copy is not named (as in Add and Update). */
async function copyOf(universeId: string, source: Own, userId: string, now: Date): Promise<LibraryTeamCopy | undefined> {
  const item = await prisma.libraryItem.findUnique({ where: { universeId_sourceArtifactId: { universeId, sourceArtifactId: source.id } } });
  if (!item || item.withdrawnAt) return undefined;
  const version = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number: item.latestVersion } }, select: { sourceVersion: true, createdAt: true } });
  if (!version) return undefined;
  return {
    itemId: item.id, latestVersion: item.latestVersion, updatedAt: version.createdAt.toISOString(), sourceVersion: version.sourceVersion, mine: item.addedById === userId,
    addedAt: item.createdAt.toISOString(),
    follows: await follows(item, userId, now),
    behind: version.sourceVersion !== null && version.sourceVersion < versionToShare(source),
  };
}

export async function listLibraryTeams(input: { person: Person; artifactId?: string | null }, now: Date = new Date()): Promise<LibraryTeams> {
  const who = await resolveUser(input.person);
  if (!who) throw signIn();
  const universes = await prisma.universe.findMany({
    where: { OR: [{ ownerId: who.id }, { members: { some: { userId: who.id } } }] },
    select: { id: true, name: true, slug: true, ownerId: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  // Only an artifact of their own can have a copy to name: anything else is answered as if none was asked about
  const own = input.artifactId
    ? await prisma.artifact.findFirst({ where: { id: input.artifactId, ownerId: who.id }, select: { id: true, openScope: true, followsLatest: true, publishedVersion: true, latestVersion: true } })
    : null;
  const teams: LibraryTeam[] = [];
  for (const universe of universes) {
    if (!(await libraryAccess(universe.id, who.id, now))) continue;
    const copy = own ? await copyOf(universe.id, own, who.id, now) : undefined;
    teams.push({ id: universe.id, name: universe.name, slug: universe.slug, members: await memberCount(universe.id, universe.ownerId), ...(copy ? { copy } : {}) });
  }

  // Left, not banned: a team they are still listed in (even if shut out) is not one they left
  const here = universes.map((universe) => universe.id);
  const kept = await prisma.libraryItem.groupBy({
    by: ['universeId'],
    where: { addedById: who.id, withdrawnAt: null, universeId: { notIn: here } },
    _count: { _all: true },
  });
  const names = [];
  if (kept.length) {
    const found = await prisma.universe.findMany({ where: { id: { in: kept.map((row) => row.universeId) } }, select: { id: true, name: true } });
    // Banned and then removed is not leaving either
    for (const universe of found) if (!(await shutOut(universe.id, who.id, now))) names.push(universe);
  }
  const left = names
    .map((universe) => ({ id: universe.id, name: universe.name, items: kept.find((row) => row.universeId === universe.id)?._count._all ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { teams, left };
}

/**
 * Tells the team's admins about a copy, and Universe: each keeps its own record. One report per member and copy: saying it again
 * changes nothing; saying it again after the admins cleared it opens Universe's again.
 */
export async function reportTeamCopy(itemId: string, person: Person, now: Date = new Date()): Promise<{ reported: true }> {
  const { item, who } = await loadForMember(itemId, person, now);
  if (item.withdrawnAt) throw new ArtifactError('not_found', 404, 'No such Library item.');
  let fresh = false;
  try {
    await prisma.$transaction(async (tx) => {
      const key = { itemId_reporterId: { itemId: item.id, reporterId: who.id } };
      if (await tx.libraryReport.findUnique({ where: key })) return;
      await tx.libraryReport.create({ data: { itemId: item.id, reporterId: who.id } });
      await tx.libraryPlatformReport.upsert({
        where: key,
        create: { itemId: item.id, universeId: item.universeId, reporterId: who.id, title: item.title },
        update: { title: item.title, createdAt: now, closedAt: null, closedBy: null },
      });
      fresh = true;
    });
  } catch (error) {
    // Two taps at the same moment: one is stored, which is all that was asked
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return { reported: true };
    // Deleted while it was being reported
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw new ArtifactError('not_found', 404, 'No such Library item.');
    throw error;
  }
  // No title, team or person leaves in the alert: it only says that one is waiting
  if (fresh) Sentry.captureMessage('A Library report is waiting for Universe', 'warning');
  return { reported: true };
}

/** An admin has looked: the reports of this copy are cleared. Whoever arranges or manages the Library. */
export async function clearTeamCopyReports(itemId: string, person: Person, now: Date = new Date()): Promise<{ cleared: true }> {
  const { item, access } = await loadForMember(itemId, person, now);
  if (!access.organize && !access.manage) throw new ArtifactError('organize_required', 403, 'Only the owner, Admins and Editors can organize the Library.');
  await prisma.libraryReport.deleteMany({ where: { itemId: item.id } });
  return { cleared: true };
}
