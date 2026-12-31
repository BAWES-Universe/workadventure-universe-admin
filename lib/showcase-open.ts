import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import {
  PRIVATE_HEADERS, serveMedia, tieToBrowser, type Context, type PassStore, type PrivateFile, type PrivateFileRequest,
} from '@/lib/artifact-service';
import { drawingPolicy, hashOf, looksLikeSecret, mayShowPage, newSecret, orbitAddress, pagePolicy, passAddress, passFolderAddress } from '@/lib/artifact-pass';
import { artifactFiles } from '@/lib/artifact-storage';
import { ArtifactError, fileTypeOf, mediaOf, type ArtifactKind } from '@/lib/artifacts';
import { unavailable, type Viewer } from '@/lib/discover-gallery';
import { key, type Ref } from '@/lib/discover-selection';
import { MAX_OPEN_PASSES, type LibraryAccess } from '@/lib/library';
import { libraryAccess, libraryPassLifeMs, resolveUser } from '@/lib/library-service';
import { withLinkOpener } from '@/lib/page-links';
import { ownWorks, removedPages } from '@/lib/showcase-works';

/**
 * Opening a members-only Showcase entry (lib/showcase.ts). Like a team copy it is served by Orbit at an address made for one
 * member's one opening, and whether they may still see it is asked again on every request: a member removed or banned, an entry
 * taken out or a page the Universe team removed stops at once.
 */

const defaultContext = (): Context => ({ files: artifactFiles, now: new Date(), clock: () => new Date() });

type EntryRow = Prisma.ShowcaseEntryGetPayload<{ include: { showcase: true } }>;

/**
 * May this member see this entry's members-only version now? Everyone sees what is added to an open Showcase; what only waits for
 * an answer, or sits in a closed page, is for its maker and the organisers.
 */
async function visibleWork(row: EntryRow | null, access: LibraryAccess | null) {
  if (!row || !access || row.kind !== 'artifact' || row.version === null) return null;
  const backstage = access.organize || row.makerId === access.userId;
  const added = row.audience === 'members' && !!row.addedAt && !row.showcase.closedAt;
  const asked = row.audience === 'members' || (!!row.offer && row.offerAudience === 'members');
  if (!added && !(backstage && asked)) return null;
  const work = (await ownWorks(prisma, [row])).get(key(row as Ref));
  if (!work || (row.contentHash && (await removedPages(prisma, row.universeId, [row.contentHash])).has(row.contentHash))) return null;
  return work;
}

const findEntry = (id: string) => prisma.showcaseEntry.findUnique({ where: { id }, include: { showcase: true } });

/** Passes that ran out are cleared as people open things, once a minute at most. */
let lastPrune = 0;
function prunePassesSometimes(now: Date): void {
  if (now.getTime() - lastPrune < 60_000) return;
  lastPrune = now.getTime();
  void prisma.showcasePass.deleteMany({ where: { expiresAt: { lte: now } } }).catch(error => Sentry.captureException(error));
}

/** The version of a members-only page, document or picture the Showcase holds, and the address it is served at for this opening. */
export async function openShowcaseEntry(viewer: Viewer, universeId: string, entryId: string, ctx: Context = defaultContext()) {
  const { files, now } = ctx;
  prunePassesSometimes(now);
  const who = await resolveUser(viewer.person);
  if (!who) unavailable();
  const access = await libraryAccess(universeId, who.id, now);
  const row = await findEntry(entryId);
  const work = row?.universeId === universeId ? await visibleWork(row, access) : null;
  if (!row || !work) unavailable();
  const version = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: row.subjectId, number: work.version } } });
  if (!version) unavailable();
  const kind = work.artifactKind as ArtifactKind;
  let url: string | null = null;
  let urlExpiresAt: string | undefined;
  let content: string | null = null;
  if (kind === 'markdown') {
    content = await files.get(version.fileKey);
  } else {
    orbitAddress();
    const token = newSecret();
    const expiresAt = new Date(now.getTime() + libraryPassLifeMs());
    await prisma.$transaction(async tx => {
      // Two openings of one entry by one person take turns, so reloading never leaves more than a few addresses valid
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`showcase-pass:${row.id}:${who.id}`}, 0))`;
      const [held] = await tx.$queryRaw<{ version: number | null }[]>`SELECT version FROM showcase_entries WHERE id = ${row.id} FOR SHARE`;
      if (held?.version !== work.version) unavailable();
      const made = await tx.showcasePass.create({ data: { tokenHash: hashOf(token), entryId: row.id, userId: who.id, versionNumber: work.version, expiresAt } });
      const older = await tx.showcasePass.findMany({
        where: { entryId: row.id, userId: who.id, id: { not: made.id } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: MAX_OPEN_PASSES - 1, select: { id: true },
      });
      if (older.length) await tx.showcasePass.deleteMany({ where: { id: { in: older.map(one => one.id) } } });
    });
    url = passAddress(token, work.version, kind);
    urlExpiresAt = expiresAt.toISOString();
  }
  return { opened: { title: work.title, kind, makerName: work.brickName ?? '', version: work.version, url, urlExpiresAt, content } };
}

const passStore: PassStore = {
  refusal: 'This page opens only where you opened it.',
  noRetry: true,
  async claim(id, now, cookieHash) {
    const taken = await prisma.showcasePass.updateMany({ where: { id, redeemedAt: null }, data: { redeemedAt: now, cookieHash } });
    return taken.count === 1;
  },
  reload: tokenHash => prisma.showcasePass.findUnique({ where: { tokenHash } }),
};

/** One file of a members-only entry for a member's pass. Every miss is the same plain "not found". */
export async function serveShowcaseFile(request: PrivateFileRequest, ctx: Context = defaultContext()): Promise<PrivateFile> {
  const { files, now } = ctx;
  const gone = () => new ArtifactError('not_found', 404, 'Not found.');
  const number = Number(request.number);
  if (!looksLikeSecret(request.token) || !Number.isInteger(number) || number < 1 || number > 2147483647) throw gone();
  const tokenHash = hashOf(request.token);
  const pass = await prisma.showcasePass.findUnique({ where: { tokenHash } });
  if (!pass || pass.expiresAt.getTime() <= now.getTime() || pass.versionNumber !== number) throw gone();
  const row = await findEntry(pass.entryId);
  // The entry's version moved on (the maker updated it): the address was for the old one
  if (!row || row.version !== number) throw gone();
  const work = await visibleWork(row, await libraryAccess(row.universeId, pass.userId, now));
  if (!work) throw gone();
  const version = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: row.subjectId, number } } });
  if (!version) throw gone();
  const kind = work.artifactKind as ArtifactKind;

  if (request.name === `index.${fileTypeOf(kind).extension}`) {
    // A document is drawn from its text, which the open route sends to the member: it has no address at all
    if (kind === 'markdown') throw gone();
    if (kind !== 'svg' && !mayShowPage(request.fetchDest)) throw new ArtifactError('frame_only', 403, 'This page opens only inside Universe.');
    const headers: Record<string, string> = {
      ...PRIVATE_HEADERS,
      'Cache-Control': 'private, no-store',
      'Content-Type': fileTypeOf(kind).contentType,
      'Content-Security-Policy': kind === 'svg' ? drawingPolicy() : pagePolicy(passFolderAddress(request.token, number)),
    };
    // Read before a fresh pass is claimed, so a storage failure leaves the address good for a second try
    const early = pass.redeemedAt === null ? await files.get(version.fileKey) : null;
    const cookie = await tieToBrowser(pass, request, tokenHash, now, passStore);
    if (cookie) headers['Set-Cookie'] = cookie;
    const text = early ?? (await files.get(version.fileKey));
    return { status: 200, headers, body: kind === 'svg' ? text : withLinkOpener(text) };
  }

  const media = mediaOf(version).find(file => file.name === request.name);
  if (!media || pass.redeemedAt === null) throw gone();
  if (request.fetchDest === 'document') throw new ArtifactError('frame_only', 403, 'This opens only inside Universe.');
  return serveMedia(media, request.range, files, 'private, no-store');
}
