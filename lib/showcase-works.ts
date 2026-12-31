import type { ArtifactFiles } from '@/lib/artifact-storage';
import { pageOwners, shownPeople } from '@/lib/discover-credit';
import type { Tx } from '@/lib/discover-gallery';
import { key, type Ref, type Selection } from '@/lib/discover-selection';
import { pageHash } from '@/lib/library-service';

/**
 * A members-only Showcase entry is its maker's own creation, listed on Discover or not, at the exact version offered. No copy is
 * made and no Discover check is asked (the Library's rule), so it is read from the maker's own artifact or Brick template every time.
 * A page the Universe team removed from this universe's Library stays out of its Showcase too.
 */

export type Own = { kind: string; subjectId: string; makerId: string; version: number | null };
export type Work = Selection & {
  /** The maker's newest version now. */
  latest: number;
  justYou: boolean;
};

/**
 * These creations as they are for members, keyed by work: each at the version its row names, or the newest when it names none.
 * One whose maker no longer owns it, that is gone or has expired, or whose named version is gone, is left out. A Brick template
 * can only be opened at its newest version, which `latest` says.
 */
export async function ownWorks(tx: Tx, rows: Own[], now = new Date()): Promise<Map<string, Work>> {
  const works = new Map<string, Work>();
  const pages = rows.filter(row => row.kind === 'artifact');
  const templates = rows.filter(row => row.kind === 'brick_template');
  const none = { listingId: null as unknown as string, epoch: null as unknown as number, makerHandle: null };
  if (pages.length) {
    const found = new Map((await tx.artifact.findMany({
      where: { id: { in: pages.map(row => row.subjectId) } },
      select: { id: true, ownerId: true, kind: true, title: true, makerName: true, latestVersion: true, expiresAt: true, openScope: true },
    })).map(artifact => [artifact.id, artifact]));
    const mine = pages.flatMap(row => {
      const artifact = found.get(row.subjectId);
      if (!artifact || artifact.ownerId !== row.makerId || (artifact.expiresAt && artifact.expiresAt.getTime() <= now.getTime())) return [];
      return [{ row, artifact, number: row.version ?? artifact.latestVersion }];
    });
    const versions = mine.length
      ? await tx.artifactVersion.findMany({
        where: { OR: mine.map(one => ({ artifactId: one.artifact.id, number: one.number })) },
        select: { artifactId: true, number: true, title: true },
      })
      : [];
    const byVersion = new Map(versions.map(version => [version.artifactId + ':' + version.number, version]));
    const people = await pageOwners(tx, mine.map(one => one.row.makerId));
    for (const { row, artifact, number } of mine) {
      const version = byVersion.get(artifact.id + ':' + number);
      if (!version) continue;
      works.set(key(row as Ref), {
        ...none, kind: 'artifact', subjectId: artifact.id, version: number, ownerId: row.makerId, title: version.title ?? artifact.title,
        artifactKind: artifact.kind, brickName: artifact.makerName, makerName: people.get(row.makerId) ?? null,
        latest: artifact.latestVersion, justYou: artifact.openScope === 'me',
      });
    }
  }
  if (templates.length) {
    const found = new Map((await tx.brickTemplate.findMany({
      where: { id: { in: templates.map(row => row.subjectId) }, stoppedAt: null, bot: { deletedAt: null } },
      select: { id: true, makerId: true, currentVersion: true },
    })).map(template => [template.id, template]));
    const mine = templates.flatMap(row => {
      const template = found.get(row.subjectId);
      return template && template.makerId === row.makerId ? [{ row, template, number: row.version ?? template.currentVersion }] : [];
    });
    const versions = mine.length
      ? await tx.brickTemplateVersion.findMany({
        where: { OR: mine.map(one => ({ templateId: one.template.id, number: one.number })) },
        select: { templateId: true, number: true, name: true },
      })
      : [];
    const byVersion = new Map(versions.map(version => [version.templateId + ':' + version.number, version]));
    const people = await shownPeople(tx, mine.map(one => one.row.makerId));
    for (const { row, template, number } of mine) {
      const version = byVersion.get(template.id + ':' + number);
      if (!version) continue;
      works.set(key(row as Ref), {
        ...none, kind: 'brick_template', subjectId: template.id, version: number, ownerId: row.makerId, title: version.name,
        artifactKind: null, brickName: version.name, makerName: people.get(row.makerId) ?? null,
        latest: template.currentVersion, justYou: false,
      });
    }
  }
  return works;
}

/** Of these pages, the ones the Universe team has removed from this universe and not put back. */
export async function removedPages(tx: Tx, universeId: string, hashes: (string | null)[]): Promise<Set<string>> {
  const asked = [...new Set(hashes.filter((hash): hash is string => !!hash))];
  if (!asked.length) return new Set();
  const rows = await tx.libraryPlatformRemoval.findMany({
    where: { universeId, putBackAt: null, contentHashes: { hasSome: asked } },
    select: { contentHashes: true },
  });
  return new Set(rows.flatMap(row => row.contentHashes));
}

/** The exact version a members-only offer is of, and for a page the hash of what it holds. */
export type Offered = { kind: string; subjectId: string; version: number; contentHash: string | null };

/**
 * The maker's own creation at one version (the newest when none is named), or null when it is not theirs to show. Read before the
 * write's transaction: storage is never asked while a lock is held.
 */
export async function offeredWork(tx: Tx, files: ArtifactFiles, userId: string, work: Ref, version?: number): Promise<Offered | null> {
  const own = (await ownWorks(tx, [{ ...work, makerId: userId, version: version ?? null }])).get(key(work));
  if (!own) return null;
  if (work.kind === 'brick_template') {
    // Only the newest version of a template can be opened or used
    return own.version === own.latest ? { ...work, version: own.version, contentHash: null } : null;
  }
  const row = await tx.artifactVersion.findUnique({
    where: { artifactId_number: { artifactId: work.subjectId, number: own.version } },
    select: { fileKey: true },
  });
  return row ? { ...work, version: own.version, contentHash: pageHash(await files.get(row.fileKey)) } : null;
}
