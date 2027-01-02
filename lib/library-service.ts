import { pictureFields, requestStill } from './version-previews';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { artifactFiles } from '@/lib/artifact-storage';
import { getServerLimits, getServerLimitsOrThrow } from '@/lib/bot-limits';
import { MAX_COPY_DEPTH } from '@/lib/discover';
import { recordPublish, wasShown, zoneOf } from '@/lib/daily-publishing/record';
import { reconcileWork } from '@/lib/daily-publishing/reconcile';
import {
  ArtifactError,
  MAX_NAME_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  checkVersionRoom,
  cleanLine,
  hasExpired,
  fileTypeOf,
  linkFollowsLatest,
  mediaOf,
  type ArtifactKind,
} from '@/lib/artifacts';
import {
  drawingPolicy,
  hashOf,
  looksLikeSecret,
  mayShowPage,
  newSecret,
  orbitAddress,
  pagePolicy,
  passAddress,
  passFolderAddress,
} from '@/lib/artifact-pass';
import { withLinkOpener } from '@/lib/page-links';
import {
  PRIVATE_HEADERS,
  placeMedia,
  serveMedia,
  retireFiles,
  storing,
  tieToBrowser,
  type Context,
  type MediaView,
  type Person,
  type PrivateFile,
  type PrivateFileRequest,
  type PassStore,
} from '@/lib/artifact-service';
import {
  LIBRARY_PAGE_SIZE,
  MAX_LIBRARY_ITEMS,
  MAX_QUERY_LENGTH,
  MAX_OPEN_PASSES,
  MAX_SHELVES,
  MAX_SHELF_ITEMS,
  MAX_SHELF_NAME_LENGTH,
  SHELF_COLLECTION,
  SHELF_START,
  START_HERE_NAME,
  mayManage,
  mayOrganize,
  rightsOf,
  type LibraryAccess,
  type LibraryRights,
} from '@/lib/library';

/**
 * The team Library (rules in lib/library.ts). A team copy is an independent copy of ONE exact version of an artifact, owned by
 * the Universe and credited to whoever added it. Everything here is for the members of that Universe and nobody else.
 *
 * Access is never remembered. Every open, list, search, version list, file and Brick answer asks libraryAccess again, so a
 * member who is removed, or banned from the Universe, loses all of it at once: old addresses included, because a team copy's
 * files sit at bucket addresses that are never handed out and Orbit serves them itself for a member's pass (/af/<pass>/...,
 * checked against the Universe's members on every request, not against an owner).
 *
 * Not here on purpose: copy, export, sharing to another team and Brick transfer (separate permissions, off at launch, see
 * LibraryRights), anything that sends team content to a model outside Universe, and anything that counts it in a public ranking.
 * Nothing in this file reads a Discover setting, so a paused or failing Discover check cannot reach a Library.
 */

const defaultContext = (): Context => ({ files: artifactFiles, now: new Date(), clock: () => new Date() });

const notFound = () => new ArtifactError('not_found', 404, 'No such Library item.');

/**
 * Counts and limits are checked and written under one lock per Universe (held until the transaction ends), so two requests at the
 * same moment cannot both pass a check that only one of them fits under. Writes to one Library wait for each other, no more.
 */
async function lockLibrary(tx: Prisma.TransactionClient, universeId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`library:${universeId}`}))`;
}

/**
 * Runs `work` in one transaction under the Library's lock. A crowd waits its turn, up to 10 s for a place and 20 s in all (Prisma's
 * 2 s and 5 s would turn a busy Library into server errors); one that waits longer is told to try again, which is true.
 */
/** Errors that say the write never started (the lock was not got in time). */
const neverWritten = new WeakSet<object>();

export async function inLibrary<T>(universeId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        // The wait for the lock ends in Postgres, not only in the client: Prisma's own timeout leaves the waiting statement (and the
        // connection it holds) running until the lock is let go, and a crowd could use up the pool
        // (transaction-local: set_config(..., true), so it never outlives this transaction on the connection)
        const [before] = await tx.$queryRaw<{ value: string }[]>`SELECT current_setting('lock_timeout') AS value`;
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${lockWaitMs}ms`}, true)`;
        await lockLibrary(tx, universeId);
        // What the database or role had set before applies again to the rest of the write
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${before?.value ?? '0'}, true)`;
        return work(tx);
      },
      { timeout: LIBRARY_TRANSACTION_MS, maxWait: LIBRARY_QUEUE_MS },
    );
  } catch (error) {
    if (waitedTooLong(error)) {
      // A write that ran out of time is "try again" for the person, but a transaction used after it closed is a mistake in the code:
      // either way it is reported, so the second never hides behind the first
      reportBusy(error, lockTimedOut(error));
      const busy = new ArtifactError('busy', 503, 'The Library is busy right now; try again in a moment.');
      // Waiting for the lock came first and ended: nothing was written, which "did it land?" needs no answer from the database for
      if (lockTimedOut(error)) neverWritten.add(busy);
      throw busy;
    }
    throw error;
  }
}

/** How long a write waits for its turn (Postgres ends the wait), and the time Prisma gives a whole write and a place in its queue. */
export const LIBRARY_LOCK_WAIT_MS = 15_000;
export const LIBRARY_TRANSACTION_MS = 20_000;
export const LIBRARY_QUEUE_MS = 10_000;
let lockWaitMs = LIBRARY_LOCK_WAIT_MS;

/** For tests: how long a write waits for the lock (default LIBRARY_LOCK_WAIT_MS). */
export function setLibraryLockWait(ms: number = LIBRARY_LOCK_WAIT_MS): void {
  lockWaitMs = ms;
}

/**
 * A lock timeout is what a crowd on one Library causes, hundreds of identical answers: one Sentry warning a minute at most (per
 * process) under one fingerprint, so they do not use up the quota that real errors need. Any other time-out (Prisma's own, which
 * a crowd does not cause because the lock wait ends first) is reported every time under a fingerprint of its own, so a mistake in
 * the code can never hide behind the crowd's reports.
 */
let lastBusyReportAt = Number.NEGATIVE_INFINITY;

function reportBusy(error: unknown, lockTimeout: boolean): void {
  if (lockTimeout) {
    const now = Date.now();
    if (now - lastBusyReportAt < 60_000) return;
    lastBusyReportAt = now;
  }
  Sentry.captureException(error, {
    tags: { area: 'library', route: 'inLibrary', kind: lockTimeout ? 'lock-timeout' : 'transaction-timeout' },
    level: 'warning',
    fingerprint: [lockTimeout ? 'library-busy' : 'library-transaction-timeout'],
  });
}

/** For tests: forget when a busy write was last reported. */
export function resetLibraryBusyReport(): void {
  lastBusyReportAt = Number.NEGATIVE_INFINITY;
}

/** Postgres's code for "could not obtain the lock in time". */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Prisma's transaction time ran out (P2028), or Postgres gave up waiting for the lock. The second is recognised by its Postgres
 * code, wherever the driver puts it (on `meta`, or under the driver adapter's error), never by the words of the message, which
 * depend on the database's language.
 */
function waitedTooLong(error: unknown): boolean {
  return (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028') || lockTimedOut(error);
}

/** Postgres gave up waiting for the Library's lock (55P03). */
function lockTimedOut(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2010') return false;
  const meta = (error.meta ?? {}) as { code?: unknown; driverAdapterError?: { cause?: { code?: unknown; originalCode?: unknown }; code?: unknown } };
  const cause = meta.driverAdapterError?.cause;
  return [meta.code, cause?.code, cause?.originalCode, meta.driverAdapterError?.code].includes(LOCK_NOT_AVAILABLE);
}

const DEFAULT_LIBRARY_PASS_MINUTES = 60;
/** The longest an address may last whatever the setting says (a day): a mis-set value must not keep team media reachable for months. */
export const MAX_LIBRARY_PASS_MINUTES = 24 * 60;

/**
 * How long an address a member opened a team copy at lasts. Short on purpose: the media beside a page is served to whoever holds the
 * address (the page itself is tied to one browser), so the address is what a member could hand on, and team content must not
 * stay reachable that way for half a day. Short-lived addresses are the usual practice for files kept private and served by
 * address (e.g. S3 presigned URLs and CloudFront signed URLs are made for minutes, not days). The game opens again when it ran out.
 */
export function libraryPassLifeMs(): number {
  const minutes = Number(process.env.ARTIFACT_LIBRARY_PASS_MINUTES);
  const wanted = Number.isFinite(minutes) && minutes >= 1 ? minutes : DEFAULT_LIBRARY_PASS_MINUTES;
  return Math.min(wanted, MAX_LIBRARY_PASS_MINUTES) * 60_000;
}

// ---- Who is in a Library ------------------------------------------------------------------------------------------

// Fail closed: ANY active ban that has not run out keeps someone out, whether it is from this Universe, from one of its worlds, or
// from everywhere. Bans are made per world (/api/ban, world safety) and do not take the membership away, so a world ban is the
// ban that actually happens; waiting for a Universe-wide one would let a banned member keep the Library.
export async function shutOut(universeId: string, userId: string, now: Date, db: Prisma.TransactionClient = prisma): Promise<boolean> {
  const banned = await db.ban.findFirst({
    where: {
      userId,
      isActive: true,
      OR: [{ universeId }, { world: { universeId } }, { universeId: null, worldId: null }],
      AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
    },
    select: { id: true },
  });
  return Boolean(banned);
}

/**
 * Is this person in the Library of this Universe right now, and what may they do there? Null for everyone else, with no
 * word on why (a guest, someone outside, someone removed, someone banned): the answer is the same.
 *
 * In it: the owner of the Universe, or anyone with a UniverseMember row (the row `lib/universe-members.ts` removes when someone
 * is taken out), in any world scope. NOT in it: someone who only has a world_members row (they were let into one world without
 * joining the Universe) and visitors. Out again at once when there is an active ban from the whole Universe or from everywhere
 * that has not run out, a ban from one of its worlds included (see `shutOut`).
 */
export async function libraryAccess(
  universeId: string,
  userId: string | null | undefined,
  now: Date = new Date(),
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<LibraryAccess | null> {
  if (!userId) return null;
  const universe = await db.universe.findUnique({ where: { id: universeId }, select: { ownerId: true } });
  const user = await db.user.findUnique({ where: { id: userId }, select: { isGuest: true } });
  if (!universe || !user || user.isGuest) return null;
  if (await shutOut(universeId, userId, now, db)) return null;
  const owner = universe.ownerId === userId;
  const member = await db.universeMember.findUnique({
    where: { universeId_userId: { universeId, userId } },
    select: { roles: { select: { allWorlds: true, role: { select: { key: true, permissions: true } } } } },
  });
  if (!owner && !member) return null;
  const roles = (member?.roles ?? []).map((row) => ({ ...row.role, allWorlds: row.allWorlds }));
  return { universeId, userId, owner, add: true, organize: mayOrganize(owner, roles), manage: mayManage(owner, roles) };
}

export interface Who {
  id: string;
  name: string;
}

/** The account a call names: signed in, not a guest. Null otherwise. */
export async function resolveUser(person: Person): Promise<Who | null> {
  if (!person.signedIn || !person.identifier) return null;
  const user = await findUserByIdentifier(person.identifier);
  if (!user || user.isGuest) return null;
  return { id: user.id, name: cleanLine(person.name ?? user.name, MAX_NAME_LENGTH) ?? 'A member' };
}

/** The person and their place in this Universe's Library, or the one answer for everything else. */
export async function requireMember(universeId: string, person: Person, now: Date): Promise<{ who: Who; access: LibraryAccess }> {
  const who = await resolveUser(person);
  const access = who ? await libraryAccess(universeId, who.id, now) : null;
  if (!who || !access) throw notFound();
  return { who, access };
}

function requireOrganize(access: LibraryAccess): void {
  if (!access.organize) throw new ArtifactError('organize_required', 403, 'Only the owner, Admins and Editors can organize the Library.');
}

function requireManage(access: LibraryAccess): void {
  if (!access.manage) throw new ArtifactError('manage_required', 403, 'Only the owner and Administrators can withdraw, restore or delete a team copy.');
}

function removedByUniverse(): ArtifactError {
  return new ArtifactError('removed_by_universe', 403, 'The Universe team removed this copy. Only they can put it back.');
}

/** The fingerprint of a page, by which one Universe removed is known again. */
export const pageHash = (content: string) => createHash('sha256').update(content).digest('hex');

/** A page Universe removed from this Library is not taken in again, however it was saved, while the removal stands. */
async function requireNotRemoved(universeId: string, content: string, db: Prisma.TransactionClient = prisma): Promise<void> {
  const removed = await db.libraryPlatformRemoval.findFirst({ where: { universeId, putBackAt: null, contentHashes: { has: pageHash(content) } }, select: { number: true } });
  if (removed) throw new ArtifactError('removed_by_universe', 403, 'The Universe team removed this from the Library. Only they can allow it again.');
}

/**
 * Asked again inside a write, under the Library's lock, once the slow part (a person's own upload, which can take seconds) is over:
 * someone removed or banned in the meantime must not add, update or organize anything. Whoever asks is told "not found", as for
 * anyone outside the Library. Membership changes do not take the Library's lock, so a removal committing at the very same instant
 * as this check can still be too late for it; that remainder is accepted (the person gains no reading access, and an Administrator
 * can withdraw what they added).
 */
async function requireStillIn(tx: Prisma.TransactionClient, universeId: string, userId: string, now: Date, need: 'organize' | 'manage' | null = null): Promise<void> {
  const access = await libraryAccess(universeId, userId, now, tx);
  if (!access) throw notFound();
  if (need === 'organize') requireOrganize(access);
  if (need === 'manage') requireManage(access);
}

type ItemRow = Prisma.LibraryItemGetPayload<{ include: { shelfItems: { select: { shelfId: true } } } }>;

const ITEM_INCLUDE = { shelfItems: { select: { shelfId: true } } } as const;

/** An item as a member of its Universe may see it, with their place there. Never what a non-member may. */
export async function loadForMember(itemId: string, person: Person, now: Date): Promise<{ item: ItemRow; who: Who; access: LibraryAccess }> {
  const item = await prisma.libraryItem.findUnique({ where: { id: itemId }, include: ITEM_INCLUDE });
  if (!item) throw notFound();
  const { who, access } = await requireMember(item.universeId, person, now);
  return { item, who, access };
}

// ---- Views --------------------------------------------------------------------------------------------------------

export interface LibraryItemView {
  id: string;
  universeId: string;
  title: string;
  kind: string;
  /** The Brick that made it, and the person who added it, by the names they had then. Credit stays when they leave. */
  makerName: string;
  addedByName: string;
  latestVersion: number;
  createdAt: string;
  updatedAt: string;
  /** Only the owner and Administrators are ever shown a withdrawn item. */
  withdrawn: boolean;
  /** The Universe team removed it: only they can put it back. */
  removedByUniverse?: { reason: string };
  /** The person who added it took it out: only they can put it back, by adding it again. */
  removedByMaker?: true;
  shelfIds: string[];
  /** The person looking added it themselves (they may update it). */
  mine?: boolean;
  /** How many members reported it to the team. Only those who arrange or manage the Library are told. */
  reports?: number;
}

/**
 * Its own maker took it out (and Universe did not remove it): nobody else puts it back, also after the maker's account is gone.
 * The mark holds the very time of that withdrawal, so a mark left behind never speaks for a later one.
 */
function takenOutByMaker(item: { withdrawnAt: Date | null; makerRemovedAt: Date | null; platformRemovedAt: Date | null }): boolean {
  return item.withdrawnAt !== null && item.makerRemovedAt?.getTime() === item.withdrawnAt.getTime() && item.platformRemovedAt === null;
}

function viewOf(item: ItemRow): LibraryItemView {
  return {
    id: item.id,
    universeId: item.universeId,
    title: item.title,
    kind: item.kind,
    makerName: item.makerName,
    addedByName: item.addedByName,
    latestVersion: item.latestVersion,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    withdrawn: item.withdrawnAt !== null,
    ...(takenOutByMaker(item) ? { removedByMaker: true as const } : {}),
    ...(item.platformRemovedAt ? { removedByUniverse: { reason: item.platformRemovedReason ?? '' } } : {}),
    shelfIds: item.shelfItems.map((row) => row.shelfId),
  };
}

/** The views of a page as this person sees them: which they added, and (arrangers and managers only) what was reported. */
async function viewsFor(rows: ItemRow[], access: LibraryAccess): Promise<LibraryItemView[]> {
  const reports =
    (access.organize || access.manage) && rows.length > 0
      ? await prisma.libraryReport.groupBy({ by: ['itemId'], where: { itemId: { in: rows.map((row) => row.id) } }, _count: { _all: true } })
      : [];
  const counted = new Map(reports.map((row) => [row.itemId, row._count._all]));
  return rows.map((row) => ({ ...viewOf(row), mine: row.addedById === access.userId, ...(counted.has(row.id) ? { reports: counted.get(row.id) } : {}) }));
}

type VersionRow = Prisma.LibraryItemVersionGetPayload<object>;

export interface LibraryVersionView {
  number: number;
  title: string;
  summary: string | null;
  addedByName: string;
  /** Which version of the personal artifact it was copied from. */
  sourceVersion: number | null;
  sizeBytes: number;
  createdAt: string;
  media: MediaView[];
}

function versionViewOf(row: VersionRow): LibraryVersionView {
  return {
    number: row.number,
    title: row.title,
    summary: row.summary,
    addedByName: row.addedByName,
    sourceVersion: row.sourceVersion,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
    media: mediaOf(row).map((file) => ({ name: file.name, contentType: file.contentType, sizeBytes: file.sizeBytes })),
  };
}

// ---- Add a team copy ----------------------------------------------------------------------------------------------

/** Where a team copy's version sits in the bucket: its own folder, never an artifact's. The random part keeps it unguessable. */
export function libraryFileKey(universeId: string, itemId: string, number: number, kind: ArtifactKind): string {
  return `library/${universeId}/${itemId}/v${number}-${randomBytes(12).toString('hex')}/index.${fileTypeOf(kind).extension}`;
}

/**
 * Does this person have the authority to give this to a team for good? Only what they made themselves: they own it, and so does
 * everything it was copied from, all the way back. A copy of someone else's work (or of anything whose origin is gone, so
 * nobody can tell) is theirs to keep, not to hand to a team.
 */
async function ownsWholeChain(source: { id: string; ownerId: string | null; copiedFromId: string | null }, userId: string): Promise<boolean> {
  let current: { ownerId: string | null; copiedFromId: string | null } | null = source;
  const seen = new Set<string>([source.id]);
  for (let hops = 0; current; hops++) {
    if (current.ownerId !== userId) return false;
    if (current.copiedFromId === null) return true;
    // A cycle, or a chain longer than the one Universe follows everywhere else (MAX_COPY_DEPTH): not proven
    if (hops >= MAX_COPY_DEPTH || seen.has(current.copiedFromId)) return false;
    seen.add(current.copiedFromId);
    current = await prisma.artifact.findUnique({ where: { id: current.copiedFromId }, select: { ownerId: true, copiedFromId: true } });
  }
  return false;
}

/**
 * Does a version row of the Library name this file? Asked when a write's answer was lost, to know whether its files stay (see `storing`).
 * A write that is still committing may not be visible yet, so this waits for the same per-Library lock every write holds until its
 * transaction has ended (committed or rolled back) and only then counts. If the wait runs out, or the database cannot be asked, it
 * throws, and the files stay.
 */
async function namesFile(universeId: string, fileKey: string): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${lockWaitMs}ms`}, true)`;
      await lockLibrary(tx, universeId);
      return (await tx.libraryItemVersion.count({ where: { fileKey } })) > 0;
    },
    { timeout: LIBRARY_TRANSACTION_MS, maxWait: LIBRARY_QUEUE_MS },
  );
}

/**
 * Not for content other people asked for. A version someone else asked for (a person in the same chat, when the artifact let its
 * openers ask for changes, or a guest) may hold what they wrote, and giving it to a team is not the maker's to decide alone: the
 * team keeps it for good, past anyone's own sharing choices. So it counts only when every version up to the one chosen was asked
 * for by the person adding it. (A version whose asker is unknown counts as someone else's.)
 */
async function requireAskedByThem(source: { id: string; copiedFromId: string | null }, upToVersion: number, userId: string): Promise<void> {
  const refuse = () =>
    new ArtifactError(
      'no_authority',
      403,
      'Something someone else asked for (or someone who is not known any more) is part of this, so it is not yours alone to give to a team. Only what you asked for yourself can be added.',
    );
  const others = await prisma.artifactVersion.count({
    where: { artifactId: source.id, number: { lte: upToVersion }, OR: [{ askedById: null }, { askedById: { not: userId } }] },
  });
  if (others > 0) throw refuse();
  // A copy of your own artifact records YOU as the one who asked for its first version, whatever the text was made of, so what it was
  // copied from counts too, all the way back. A copy does not record which version of its source it took, so every version of every
  // ancestor must be yours.
  const seen = new Set<string>([source.id]);
  let next = source.copiedFromId;
  for (let hops = 0; next; hops++) {
    if (hops >= MAX_COPY_DEPTH || seen.has(next)) throw refuse();
    seen.add(next);
    const ancestor: { id: string; copiedFromId: string | null } | null = await prisma.artifact.findUnique({ where: { id: next }, select: { id: true, copiedFromId: true } });
    // An origin that is gone cannot be shown to be yours (ownsWholeChain says the same)
    if (!ancestor) throw refuse();
    const foreign = await prisma.artifactVersion.count({ where: { artifactId: ancestor.id, OR: [{ askedById: null }, { askedById: { not: userId } }] } });
    if (foreign > 0) throw refuse();
    next = ancestor.copiedFromId;
  }
}

export interface AddInput {
  /** The person's IANA time zone, for the day this counts on. */
  timeZone?: string;
  universeId: string;
  person: Person;
  /** The person's own artifact to copy. */
  artifactId: string;
  /** The exact version to copy; the latest when left out. */
  version?: number | null;
  /** Put it on this shelf as it is added: needs Organize. */
  shelfId?: string | null;
  /** The maker was told that each version they publish will show here too. Without it the item keeps the version added. */
  follow?: boolean;
}

type Added = { item: LibraryItemView; version: LibraryVersionView; you: LibraryRights };

/**
 * A version published while a following item was on its way in found no item to follow it: it is taken now, as that publish
 * would have, and the answer is what the Library holds after it. The add has happened, whatever becomes of this.
 */
async function takePublishedMeanwhile(before: { id: string; publishedVersion: number | null }, input: AddInput, ctx: Context, added: Added): Promise<Added> {
  if (!input.follow) return added;
  try {
    const after = await prisma.artifact.findUnique({ where: { id: before.id }, select: { publishedVersion: true } });
    if (!after || after.publishedVersion === null || after.publishedVersion === before.publishedVersion) return added;
    // Loaded here: lib/library-follow is built on this file
    const { followPublish } = await import('@/lib/library-follow');
    await followPublish({ artifactId: before.id, version: after.publishedVersion, person: input.person, timeZone: input.timeZone }, ctx);
    const item = await prisma.libraryItem.findUnique({ where: { id: added.item.id }, include: ITEM_INCLUDE });
    if (!item || item.latestVersion === added.item.latestVersion) return added;
    const version = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number: item.latestVersion } } });
    return version ? { ...added, item: viewOf(item), version: versionViewOf(version) } : added;
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'library', route: 'addTeamCopy' } });
    return added;
  }
}

/**
 * "Add team copy": an independent copy of one exact version of the person's own artifact, owned by the Universe. Nothing but that
 * version's page and its media is carried: not the other versions, no draft, no later version, no secret, no payment or
 * dependency grant, and nothing about how the artifact is shared (their personal shares stay theirs, revocable, and separate).
 */
export async function addTeamCopy(input: AddInput, ctx: Context = defaultContext()): Promise<Added> {
  const { files, now } = ctx;
  // A guest hears this before anything about the Universe, so the answer tells them nothing about it
  const who = await resolveUser(input.person);
  if (!who) throw new ArtifactError('sign_in_required', 403, 'Sign in to add to a team Library.');
  const access = await libraryAccess(input.universeId, who.id, now);
  if (!access) throw notFound();
  if (!access.add) throw new ArtifactError('add_not_allowed', 403, 'You cannot add to this Library.');
  if (input.shelfId) {
    requireOrganize(access);
    await requireShelf(input.universeId, input.shelfId);
  }

  const source = await prisma.artifact.findUnique({ where: { id: input.artifactId } });
  // Only their own: anything else is "not there", the same as for an artifact that does not exist
  if (!source || hasExpired(source, now) || source.ownerId !== who.id) throw new ArtifactError('not_found', 404, 'No such artifact.');
  if (!(await ownsWholeChain(source, who.id))) {
    throw new ArtifactError('no_authority', 403, 'Only something you made yourself can be given to a team for good. This one is a copy of someone else’s work.');
  }
  const sourceVersion = input.version ?? source.latestVersion;
  // Before the version is read: its identity goes onto the team copy
  await reconcileWork(who.id, files, source.id);
  const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: source.id, number: sourceVersion } } });
  if (!row) throw new ArtifactError('version_not_found', 404, 'No such version.');
  await requireAskedByThem(source, row.number, who.id);
  const existing = await prisma.libraryItem.findUnique({ where: { universeId_sourceArtifactId: { universeId: input.universeId, sourceArtifactId: source.id } } });
  // What this person added and took out themselves is added again: the same item, with its history, at the version they chose
  if (existing && takenOutByMaker(existing) && existing.addedById === who.id) {
    try {
      const back = await updateTeamCopy({ itemId: existing.id, person: input.person, version: row.number, timeZone: input.timeZone }, ctx, { bringBack: true, follow: input.follow, shelfId: input.shelfId });
      return await takePublishedMeanwhile(source, input, ctx, back);
    } catch (error) {
      // The shelf was deleted while this was being added
      if (input.shelfId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw new ArtifactError('shelf_not_found', 404, 'No such shelf.');
      throw error;
    }
  }
  // A withdrawn copy is hidden from the list and from Update, so where it is is not given out
  if (existing) throw new ArtifactError('already_in_library', 409, 'This is already in the Library. Update the team copy instead.', existing.withdrawnAt ? undefined : { itemId: existing.id });

  const kind = source.kind as ArtifactKind;
  const title = cleanLine(row.title ?? source.title, MAX_TITLE_LENGTH) ?? 'Untitled';
  // Asked before the write: a version already shown by link counts for the team, not as new work of the person's own
  const seen = await wasShown(prisma, who.id, source.id, row.number);
  const previouslyPublished = linkFollowsLatest(source) || seen.shown;
  const content = await files.get(row.fileKey);
  await requireNotRemoved(input.universeId, content);
  const itemId = randomUUID();
  const fileKey = libraryFileKey(input.universeId, itemId, 1, kind);
  const media = placeMedia(fileKey, { keep: mediaOf(row), add: [] });
  let created: ItemRow & { versions: VersionRow[] };
  try {
    created = await storing(files, fileKey, kind, content, media, () =>
      // The Library's size and its shelf are looked at and written under one lock, so a crowd adding at once cannot pass the limits
      inLibrary(input.universeId, async (tx) => {
        await requireStillIn(tx, input.universeId, who.id, now, input.shelfId ? 'organize' : null);
        // Asked again: Universe may have removed this page while it was uploading
        await requireNotRemoved(input.universeId, content, tx);
        if ((await tx.libraryItem.count({ where: { universeId: input.universeId } })) >= MAX_LIBRARY_ITEMS) {
          throw new ArtifactError('library_full', 409, `A Library keeps up to ${MAX_LIBRARY_ITEMS.toLocaleString('en-US')} items. Delete some to add more.`);
        }
        let position = 0;
        if (input.shelfId) {
          const placed = await tx.libraryShelfItem.aggregate({ where: { shelfId: input.shelfId }, _count: { _all: true }, _max: { position: true } });
          if (placed._count._all >= MAX_SHELF_ITEMS) throw new ArtifactError('shelf_full', 409, `A shelf shows up to ${MAX_SHELF_ITEMS} items.`);
          position = (placed._max.position ?? -1) + 1;
        }
        const item = await tx.libraryItem.create({
          data: {
            id: itemId,
            universeId: input.universeId,
            title,
            kind,
            makerBotId: source.makerBotId,
            makerName: source.makerName,
            addedById: who.id,
            addedByName: who.name,
            sourceArtifactId: source.id,
            followsSince: input.follow ? now : null,
            versions: {
              create: {
                number: 1,
                title,
                summary: `Copy of version ${row.number}`,
                line: row.line, sourceVersion: row.number,
                workId: row.workId ?? row.id,
                addedById: who.id,
                addedByName: who.name,
                fileKey,
                sizeBytes: row.sizeBytes,
                media: media.files as unknown as Prisma.InputJsonValue,
                mediaKeys: media.files.map((file) => file.key),
              },
            },
            ...(input.shelfId ? { shelfItems: { create: { shelfId: input.shelfId, position } } } : {}),
          },
          include: { ...ITEM_INCLUDE, versions: true },
        });
        // In the same step (lib/daily-publishing): a Library addition is a publish
        await recordPublish(tx, {
          userId: who.id, requestId: `library:${itemId}:1`, artifactId: source.id, version: row.number, workId: row.workId ?? row.id, trigger: 'person', action: 'publish',
          destination: 'library', teamId: input.universeId, teamCopyId: itemId, teamCopyVersion: 1,
          previouslyPublished, unsureOf: seen.unsureOf, succeededAt: ctx.clock?.() ?? now, timeZone: zoneOf(input.timeZone),
        });
        return item;
      }),
      { committed: async (error) => !neverWritten.has(error as object) && (await namesFile(input.universeId, fileKey)) },
    );
  } catch (error) {
    // The shelf was deleted while this was being added
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw new ArtifactError('shelf_not_found', 404, 'No such shelf.');
    // Two adds of the same artifact at the same moment: one lands, the other is told where it is
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const landed = await prisma.libraryItem.findUnique({ where: { universeId_sourceArtifactId: { universeId: input.universeId, sourceArtifactId: source.id } }, select: { id: true, withdrawnAt: true } });
      throw new ArtifactError('already_in_library', 409, 'This is already in the Library. Update the team copy instead.', landed && !landed.withdrawnAt ? { itemId: landed.id } : undefined);
    }
    throw error;
  }
  return takePublishedMeanwhile(source, input, ctx, { item: viewOf(created), version: versionViewOf(created.versions[0]), you: rightsOf(access) });
}

export interface UpdateInput {
  itemId: string;
  person: Person;
  /** The person's IANA time zone, for the day this counts on. */
  timeZone?: string;
  /** The version of the personal artifact to bring in: always the one the person chose, never "whatever is latest when the server looks". */
  version: number;
  /**
   * The latest version of the team copy that the person was shown (the check answers it as `teamVersion`). When it is named, the
   * update is made only if that is still the latest, so what is confirmed is the exact change that was previewed.
   */
  teamVersion?: number | null;
}

/** What says which version of an artifact its maker has out. */
export interface SharedState {
  openScope: string;
  publishedVersion: number | null;
  followsLatest: boolean;
  latestVersion: number;
}

/**
 * "Update team copy": a new version of the team copy, from a version of the original that the person who added it picks. Never
 * automatic: the original can change, and the team copy does not follow it. Nobody else updates it: only the person who gave
 * it, from their own artifact, while they are still in the Library.
 */
export async function updateTeamCopy(
  input: UpdateInput,
  ctx: Context = defaultContext(),
  // Adding again what its maker took out: the version and its return are written in one step, so the old one is never back by itself
  // `whilePublished`: write only while this is still the artifact's published version, so that a slower, earlier publish never
  // lands on top of a later one
  // `stillShared`: the same for a catch-up, asked of the artifact as it is at the write
  // `shelfId`: the shelf picked while adding it back; Organize and the shelf were asked about by the add
  // `following`: written because the item follows, so only while it still does, from the same moment
  options: { bringBack?: boolean; follow?: boolean; shelfId?: string | null; whilePublished?: boolean; stillShared?: (source: SharedState) => number; following?: { since: Date; check: (tx: Prisma.TransactionClient) => Promise<boolean> } } = {},
): Promise<{ item: LibraryItemView; version: LibraryVersionView; you: LibraryRights }> {
  const { files, now } = ctx;
  const { item, who, access } = await loadForMember(input.itemId, input.person, now);
  const bringBack = !!options.bringBack && takenOutByMaker(item);
  if (item.withdrawnAt && !bringBack) throw notFound();
  // Added back by another request meanwhile: this one was a choice about a copy that was out, never an update of the one there now
  if (options.bringBack && !bringBack) throw new ArtifactError('already_in_library', 409, 'This is already in the Library. Update the team copy instead.', { itemId: item.id });
  const shelfId = bringBack ? options.shelfId : null;
  // What an item being brought back becomes beside its version, and what it must still be for this write to land
  const returning = bringBack ? { withdrawnAt: null, withdrawnById: null, makerRemovedAt: null, followsSince: options.follow ? now : null } : {};
  const asRead = { id: item.id, latestVersion: item.latestVersion, ...(bringBack ? { withdrawnById: who.id, platformRemovedAt: null } : { withdrawnAt: null }) };
  if (item.addedById !== who.id) throw new ArtifactError('maker_only', 403, 'Only the person who added it can update this team copy.');
  if (input.teamVersion != null && input.teamVersion !== item.latestVersion) {
    throw new ArtifactError('stale_version', 409, 'The team copy has changed since you looked; look again and update from that.', { teamVersion: item.latestVersion });
  }
  const source = item.sourceArtifactId ? await prisma.artifact.findUnique({ where: { id: item.sourceArtifactId } }) : null;
  if (!source || hasExpired(source, now) || source.ownerId !== who.id) {
    throw new ArtifactError('original_gone', 422, 'The original is not there any more, so there is nothing to update from.');
  }
  if (source.kind !== item.kind) throw new ArtifactError('original_changed_kind', 422, 'The original is not the same kind of thing any more.');
  await reconcileWork(who.id, files, source.id);
  const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: source.id, number: input.version } } });
  if (!row) throw new ArtifactError('version_not_found', 404, 'No such version.');
  await requireAskedByThem(source, row.number, who.id);
  const current = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number: item.latestVersion } } });
  if (current?.sourceVersion === row.number) {
    if (!bringBack) throw new ArtifactError('already_current', 409, 'The team copy is already this version.');
    const page = await files.get(current.fileKey);
    await requireNotRemoved(item.universeId, page);
    const back = await inLibrary(item.universeId, async (tx) => {
      await requireStillIn(tx, item.universeId, who.id, now, shelfId ? 'organize' : null);
      // Asked again under the lock a removal by Universe takes too
      await requireNotRemoved(item.universeId, page, tx);
      const moved = await tx.libraryItem.updateMany({ where: asRead, data: returning });
      if (moved.count !== 1) throw new ArtifactError('stale_version', 409, 'The team copy changed at the same moment; look again and update from that.');
      if (shelfId) await putOnShelf(tx, shelfId, item.id);
      return tx.libraryItem.findUniqueOrThrow({ where: { id: item.id }, include: ITEM_INCLUDE });
    });
    return { item: viewOf(back), version: versionViewOf(current), you: rightsOf(access) };
  }
  checkVersionRoom(item.latestVersion, (await getServerLimits()).artifacts.versions);

  const kind = item.kind as ArtifactKind;
  const title = cleanLine(row.title ?? source.title, MAX_TITLE_LENGTH) ?? item.title;
  const next = item.latestVersion + 1;
  const seen = await wasShown(prisma, who.id, source.id, row.number);
  const previouslyPublished = linkFollowsLatest(source) || seen.shown;
  const content = await files.get(row.fileKey);
  await requireNotRemoved(item.universeId, content);
  const fileKey = libraryFileKey(item.universeId, item.id, next, kind);
  const media = placeMedia(fileKey, { keep: mediaOf(row), add: [] });
  const made = await storing(files, fileKey, kind, content, media, () =>
    // Under the Library's lock like every other write, so that "did it land?" (namesFile) can wait for this transaction to end
    inLibrary(item.universeId, async (tx) => {
      await requireStillIn(tx, item.universeId, who.id, now, shelfId ? 'organize' : null);
      await requireNotRemoved(item.universeId, content, tx);
      // The limit as it is now, not as it was before the upload: an administrator may have lowered it in between (read on this
      // transaction's own connection, never through the pool while the Library's lock is held)
      checkVersionRoom(item.latestVersion, (await getServerLimits(tx)).artifacts.versions);
      // Held until this write lands: a newer publish, or a change to who sees it, waits for it. Otherwise one could come in
      // between the look below and the write, and this older version would take the place (or the last version slot) of that one
      if (options.whilePublished || options.stillShared) await tx.$queryRaw`SELECT 1 FROM "artifacts" WHERE "id" = ${source.id} FOR SHARE`;
      if (options.whilePublished) {
        const published = await tx.artifact.findUnique({ where: { id: source.id }, select: { publishedVersion: true } });
        if (published?.publishedVersion !== row.number) throw new ArtifactError('superseded', 409, 'Another version was published meanwhile.');
      }
      if (options.stillShared) {
        const shared = await tx.artifact.findUnique({ where: { id: source.id }, select: { openScope: true, publishedVersion: true, followsLatest: true, latestVersion: true } });
        if (!shared || options.stillShared(shared) !== row.number) throw new ArtifactError('superseded', 409, 'Another version was published meanwhile.');
      }
      const { following } = options;
      if (following && !(await following.check(tx))) throw new ArtifactError('stale_version', 409, 'The team copy changed at the same moment; look again and update from that.');
      // The one who gets here first moves it on; a second update from the same version fails here, and so does one that lands
      // after the item was withdrawn, or after it stopped following
      const moved = await tx.libraryItem.updateMany({ where: { ...asRead, ...(following ? { followsSince: following.since } : {}) }, data: { latestVersion: next, title, ...returning } });
      if (moved.count !== 1) throw new ArtifactError('stale_version', 409, 'The team copy changed at the same moment; look again and update from that.');
      const version = await tx.libraryItemVersion.create({
        data: {
          itemId: item.id,
          number: next,
          title,
          summary: cleanLine(`Updated from version ${row.number}`, MAX_SUMMARY_LENGTH),
          line: row.line, sourceVersion: row.number,
          workId: row.workId ?? row.id,
          addedById: who.id,
          addedByName: who.name,
          fileKey,
          sizeBytes: row.sizeBytes,
          media: media.files as unknown as Prisma.InputJsonValue,
          mediaKeys: media.files.map((file) => file.key),
        },
      });
      await recordPublish(tx, {
        userId: who.id, requestId: `library:${item.id}:${next}`, artifactId: source.id, version: row.number, workId: row.workId ?? row.id, trigger: 'person', action: 'publish',
        destination: 'library', teamId: item.universeId, teamCopyId: item.id, teamCopyVersion: next,
        previouslyPublished, unsureOf: seen.unsureOf, succeededAt: ctx.clock?.() ?? now, timeZone: zoneOf(input.timeZone),
      });
      if (shelfId) await putOnShelf(tx, shelfId, item.id);
      // Read in the same transaction: the answer shows this write, not whatever a later one made of the item
      return { version, item: await tx.libraryItem.findUniqueOrThrow({ where: { id: item.id }, include: ITEM_INCLUDE }) };
    }),
    { committed: async (error) => !neverWritten.has(error as object) && (await namesFile(item.universeId, fileKey)) },
  );
  return { item: viewOf(made.item), version: versionViewOf(made.version), you: rightsOf(access) };
}

// ---- What can be done with a version: a read-only look ----------------------------------------------------------------

export interface CheckInput {
  universeId: string;
  person: Person;
  /** The person's own artifact. */
  artifactId: string;
  /** The exact version they are looking at; the latest when left out (as for Add). */
  version?: number | null;
}

/**
 * What Share may offer for this version before the person confirms: "add" (no team copy of this artifact yet), "update" (their own
 * team copy exists and this version is not it), or "none" with the plain reason. Read-only: it writes nothing and makes no pass, and
 * reads the page only in a Library Universe has removed something from. It asks the same questions Add and Update ask, in the same order, so a button is never offered that the write
 * would then refuse for a reason known now (a write can still lose a race, and says so). For "update" it names the team copy, so
 * the person can preview that exact change before confirming. Nothing about another person: no address, no name.
 */
export interface LibraryCheck {
  action: 'add' | 'update' | 'none';
  /** Why there is nothing to do (the code the write would refuse with). Only with "none". */
  reason?: string;
  message?: string;
  /** The version of the original this answer is about. */
  version: number;
  /** The team copy: with "update", and with "none" when it is the person's own current copy. Never for a withdrawn one. */
  itemId?: string;
  /** The latest version of that team copy, for the preview. */
  teamVersion?: number;
  you: LibraryRights;
}

export async function checkTeamCopy(input: CheckInput, ctx: Context = defaultContext()): Promise<LibraryCheck> {
  const { now } = ctx;
  // Same order as Add: a guest hears this before anything about the Universe, then anyone not in it hears "not found"
  const who = await resolveUser(input.person);
  if (!who) throw new ArtifactError('sign_in_required', 403, 'Sign in to add to a team Library.');
  const access = await libraryAccess(input.universeId, who.id, now);
  if (!access) throw notFound();
  const you = rightsOf(access);

  const source = await prisma.artifact.findUnique({ where: { id: input.artifactId } });
  if (!source || hasExpired(source, now) || source.ownerId !== who.id) throw new ArtifactError('not_found', 404, 'No such artifact.');
  const number = input.version ?? source.latestVersion;
  const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: source.id, number } }, select: { number: true, fileKey: true } });
  if (!row) throw new ArtifactError('version_not_found', 404, 'No such version.');
  // The page is read only in a Library Universe has removed something from
  const refuseRemoved = async () => {
    if (await prisma.libraryPlatformRemoval.findFirst({ where: { universeId: input.universeId, putBackAt: null }, select: { number: true } })) {
      await requireNotRemoved(input.universeId, await ctx.files.get(row.fileKey));
    }
  };

  // The team copy, once it is known and may be named (never a withdrawn one)
  let named: { itemId?: string; teamVersion?: number } = {};
  try {
    const item = await prisma.libraryItem.findUnique({ where: { universeId_sourceArtifactId: { universeId: input.universeId, sourceArtifactId: source.id } } });
    if (!item || (takenOutByMaker(item) && item.addedById === who.id)) {
      // Add's own questions
      if (!access.add) throw new ArtifactError('add_not_allowed', 403, 'You cannot add to this Library.');
      if (!(await ownsWholeChain(source, who.id))) {
        throw new ArtifactError('no_authority', 403, 'Only something you made yourself can be given to a team for good. This one is a copy of someone else’s work.');
      }
      await requireAskedByThem(source, number, who.id);
      await refuseRemoved();
      if (item) {
        // Add brings it back through Update, with Update's limits when it takes another version
        if (source.kind !== item.kind) throw new ArtifactError('original_changed_kind', 422, 'The original is not the same kind of thing any more.');
        const current = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number: item.latestVersion } }, select: { sourceVersion: true } });
        if (current?.sourceVersion !== number) checkVersionRoom(item.latestVersion, (await getServerLimitsOrThrow()).artifacts.versions);
      }
      // Counted only up to the limit: a Library near it is not read whole on every answer (Add's own locked write is the final word)
      if (!item && (await prisma.libraryItem.count({ where: { universeId: input.universeId }, take: MAX_LIBRARY_ITEMS })) >= MAX_LIBRARY_ITEMS) {
        throw new ArtifactError('library_full', 409, `A Library keeps up to ${MAX_LIBRARY_ITEMS.toLocaleString('en-US')} items. Delete some to add more.`);
      }
      return { action: 'add', version: number, you };
    }
    // Update's own questions. A withdrawn copy is hidden from the list and from Update, so it is only "already there", as Add says, and its id is not given out
    if (item.withdrawnAt) throw new ArtifactError('already_in_library', 409, 'This is already in the Library.');
    if (item.addedById !== who.id) throw new ArtifactError('maker_only', 403, 'Only the person who added it can update this team copy.');
    named = { itemId: item.id, teamVersion: item.latestVersion };
    if (source.kind !== item.kind) throw new ArtifactError('original_changed_kind', 422, 'The original is not the same kind of thing any more.');
    await requireAskedByThem(source, number, who.id);
    const current = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number: item.latestVersion } }, select: { sourceVersion: true } });
    if (current?.sourceVersion === number) throw new ArtifactError('already_current', 409, 'The team copy is already this version.');
    // A settings read that fails is an error, not "no limit": the write would then refuse what this offered
    await refuseRemoved();
    checkVersionRoom(item.latestVersion, (await getServerLimitsOrThrow()).artifacts.versions);
    return { action: 'update', version: number, ...named, you };
  } catch (error) {
    // Only a rule of Add or Update is an answer; a broken database or anything unexpected stays an error, never a quiet "nothing to do"
    if (error instanceof ArtifactError) return { action: 'none', reason: error.code, message: error.message, version: number, ...named, you };
    throw error;
  }
}

// ---- Open, list, search -------------------------------------------------------------------------------------------

export interface LibraryOpened {
  item: LibraryItemView;
  version: LibraryVersionView & {
    /** Where the page is served from, for the locked box: an address for this one opening, served by Orbit. Null for a document. */
    url: string | null;
    urlExpiresAt?: string;
    /** A document is drawn from its text. */
    content: string | null;
  };
  you: LibraryRights;
}

/** Passes that ran out are cleared as people open things, once a minute at most. */
let lastPassPruneAt = 0;

/** For tests: forget when passes were last cleared. */
export function resetLibraryPassClock(): void {
  lastPassPruneAt = 0;
}

function prunePassesSometimes(now: Date): void {
  if (now.getTime() - lastPassPruneAt < 60_000) return;
  lastPassPruneAt = now.getTime();
  void prisma.libraryPass.deleteMany({ where: { expiresAt: { lte: now } } }).catch((error) => console.error('Could not clear Library passes:', error instanceof Error ? error.message : 'unknown'));
}

/**
 * Opens a team copy for a member: the newest version (or one they name), and the address its files are served at for this one
 * opening. The address is a pass for this person; it is checked against the Universe's members on every request it serves.
 */
export async function readTeamPicture(itemId:string,person:Person,version?:number|null,ctx:Context=defaultContext()) {
  const {item}=await loadForMember(itemId,person,ctx.now);
  if (item.withdrawnAt || item.platformRemovedAt) throw notFound();
  const row=await prisma.libraryItemVersion.findUnique({where:{itemId_number:{itemId,number:version??item.latestVersion}}});
  if (!row) throw notFound();
  await requestStill(row,row.addedById??itemId);
  const fields=await pictureFields(row,ctx.files,true);
  const fresh=await loadForMember(itemId,person,new Date());
  if (fresh.item.withdrawnAt || fresh.item.platformRemovedAt) throw notFound();
  return fields;
}

export async function openTeamCopy(itemId: string, person: Person, version?: number | null, ctx: Context = defaultContext()): Promise<LibraryOpened> {
  const { files, now } = ctx;
  prunePassesSometimes(now);
  const { item, who, access } = await loadForMember(itemId, person, now);
  if (item.withdrawnAt) throw notFound();
  const number = version ?? item.latestVersion;
  const row = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number } } });
  if (!row) throw new ArtifactError('version_not_found', 404, 'No such version.');
  const kind = item.kind as ArtifactKind;
  let url: string | null = null;
  let urlExpiresAt: string | undefined;
  let content: string | null = null;
  if (kind === 'markdown') {
    content = await files.get(row.fileKey);
  } else {
    // Asked first: without Orbit's own address there is nowhere to serve it from, and no pass is left behind
    orbitAddress();
    const token = newSecret();
    const expiresAt = new Date(now.getTime() + libraryPassLifeMs());
    try {
      await prisma.$transaction(async (tx) => {
        // Two openings by the same person of the same item take turns: each one counts the passes the other has already made before it
        // keeps the newest few, so a crowd of reloads never leaves more than MAX_OPEN_PASSES addresses valid. (Taken before the item's
        // row below; nothing takes them the other way round.)
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`library-pass:${item.id}:${who.id}`}, 0))`;
        // The item's row is held (shared) while its pass is made, and a withdrawal writes that row before it clears the passes: so a
        // pass is either made before the withdrawal and cleared by it, or sees the item withdrawn and is not made
        const [held] = await tx.$queryRaw<{ withdrawn: boolean }[]>`SELECT (withdrawn_at IS NOT NULL) AS withdrawn FROM library_items WHERE id = ${item.id} FOR SHARE`;
        if (!held || held.withdrawn) throw notFound();
        const made = await tx.libraryPass.create({ data: { tokenHash: hashOf(token), itemId: item.id, userId: who.id, versionNumber: row.number, expiresAt } });
        // Only the newest few stay (this one always): opening again and again (a retry, a reload on every frame) never piles up open addresses
        const older = await tx.libraryPass.findMany({ where: { itemId: item.id, userId: who.id, id: { not: made.id } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: MAX_OPEN_PASSES - 1, select: { id: true } });
        if (older.length > 0) await tx.libraryPass.deleteMany({ where: { id: { in: older.map((row) => row.id) } } });
      });
    } catch (error) {
      // Deleted while it was being opened
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw notFound();
      throw error;
    }
    url = passAddress(token, row.number, kind);
    urlExpiresAt = expiresAt.toISOString();
  }
  const [view] = await viewsFor([item], access);
  return { item: view, version: { ...versionViewOf(row), url, ...(urlExpiresAt ? { urlExpiresAt } : {}), content }, you: rightsOf(access) };
}

/** The versions of a team copy, newest first. Members only, like everything else. */
export async function listTeamCopyVersions(itemId: string, person: Person, ctx: Context = defaultContext()): Promise<{ versions: LibraryVersionView[] }> {
  const { item } = await loadForMember(itemId, person, ctx.now);
  if (item.withdrawnAt) throw notFound();
  const rows = await prisma.libraryItemVersion.findMany({ where: { itemId: item.id }, orderBy: { number: 'desc' } });
  return { versions: rows.map(versionViewOf) };
}

export interface ListInput {
  universeId: string;
  person: Person;
  /** Search: this Library only, by title, the Brick's name or the name of the person who added it. */
  query?: string | null;
  /** Only what is on this shelf, in the shelf's order. */
  shelfId?: string | null;
  offset?: number;
  /** Whoever can restore (owner, Administrators) also sees what was withdrawn. */
  includeWithdrawn?: boolean;
}

export interface LibraryPage {
  items: LibraryItemView[];
  next: number | null;
  you: LibraryRights;
}

const likeEscape = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

/** The Library of one Universe, newest first, or one shelf in its order, or a search of it. Never another Universe's. */
export async function listTeamLibrary(input: ListInput, ctx: Context = defaultContext()): Promise<LibraryPage> {
  const { access } = await requireMember(input.universeId, input.person, ctx.now);
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const query = cleanLine(input.query, MAX_QUERY_LENGTH);
  // `%` and `_` in what someone types are text, not wildcards
  const like = query ? likeEscape(query) : null;
  const withdrawn = access.manage && input.includeWithdrawn === true ? {} : { withdrawnAt: null };
  const where: Prisma.LibraryItemWhereInput = {
    universeId: input.universeId,
    ...withdrawn,
    ...(like
      ? {
          OR: [
            { title: { contains: like, mode: 'insensitive' } },
            { makerName: { contains: like, mode: 'insensitive' } },
            { addedByName: { contains: like, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  let rows: ItemRow[];
  if (input.shelfId) {
    await requireShelf(input.universeId, input.shelfId);
    const placed = await prisma.libraryShelfItem.findMany({
      where: { shelfId: input.shelfId, item: where },
      orderBy: [{ position: 'asc' }, { addedAt: 'asc' }, { itemId: 'asc' }],
      skip: offset,
      take: LIBRARY_PAGE_SIZE + 1,
      include: { item: { include: ITEM_INCLUDE } },
    });
    rows = placed.map((row) => row.item);
  } else {
    rows = await prisma.libraryItem.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: offset, take: LIBRARY_PAGE_SIZE + 1, include: ITEM_INCLUDE });
  }
  const more = rows.length > LIBRARY_PAGE_SIZE;
  return { items: await viewsFor(rows.slice(0, LIBRARY_PAGE_SIZE), access), next: more ? offset + LIBRARY_PAGE_SIZE : null, you: rightsOf(access) };
}

// ---- A Brick reading for a member ---------------------------------------------------------------------------------

export interface BrickRead {
  title: string;
  kind: string;
  makerName: string;
  addedByName: string;
  version: number;
  content: string;
  /**
   * Always true. This text is a team's: it may be shown to the member the Brick works for, and must never be sent to a model or
   * service outside Universe for review, ranking or training, nor copied out of the team.
   */
  teamContent: true;
}

/**
 * What a Brick may read of a team copy on behalf of a person: only while that person is in the Library, and only the text of
 * the version the team shows. Asked again on every call, so a member who was removed a moment ago gets nothing from their Brick.
 * (No Brick tool calls this yet; the access fence is here first, so the tool cannot be built without it.)
 */
export async function readTeamCopyForBrick(input: { itemId: string; person: Person; version?: number | null }, ctx: Context = defaultContext()): Promise<BrickRead> {
  const { item } = await loadForMember(input.itemId, input.person, ctx.now);
  if (item.withdrawnAt) throw notFound();
  const number = input.version ?? item.latestVersion;
  const row = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number } } });
  if (!row) throw new ArtifactError('version_not_found', 404, 'No such version.');
  return { title: row.title, kind: item.kind, makerName: item.makerName, addedByName: item.addedByName, version: row.number, content: await ctx.files.get(row.fileKey), teamContent: true };
}

// ---- Withdraw, restore, delete ------------------------------------------------------------------------------------

/**
 * Withdraw access: nobody opens it until it is restored, and every open address stops. A separate action from taking it off a
 * shelf (which never changes who may open it).
 */
export async function withdrawTeamCopy(itemId: string, person: Person, ctx: Context = defaultContext()): Promise<{ item: LibraryItemView }> {
  const { item, who, access } = await loadForMember(itemId, person, ctx.now);
  // Its maker may take it out while they are a member; otherwise only those who manage the Library
  const maker = item.addedById === who.id;
  if (!maker) requireManage(access);
  // Under the Library's lock, asking again who may do this just before it is done (a manager removed a moment ago must not finish it).
  // The answer is read in the transaction that wrote it: a restore, or a delete, that comes a moment later changes what the item is,
  // not what this withdrawal did
  const left = await inLibrary(item.universeId, async (tx) => {
    await requireStillIn(tx, item.universeId, who.id, ctx.now, maker ? null : 'manage');
    await tx.libraryItem.updateMany({ where: { id: item.id, withdrawnAt: null }, data: { withdrawnAt: ctx.now, withdrawnById: who.id, makerRemovedAt: maker ? ctx.now : null, ...(maker ? { followsSince: null } : {}) } });
    await tx.libraryPass.deleteMany({ where: { itemId: item.id } });
    return tx.libraryItem.findUnique({ where: { id: item.id }, include: ITEM_INCLUDE });
  });
  // Deleted before this began: it is not there to withdraw
  if (!left) throw notFound();
  return { item: viewOf(left) };
}

export async function restoreTeamCopy(itemId: string, person: Person, ctx: Context = defaultContext()): Promise<{ item: LibraryItemView }> {
  const { item, who, access } = await loadForMember(itemId, person, ctx.now);
  requireManage(access);
  const left = await inLibrary(item.universeId, async (tx) => {
    await requireStillIn(tx, item.universeId, who.id, ctx.now, 'manage');
    // Asked under the lock: what its maker took out, only its maker puts back
    const now = await tx.libraryItem.findUnique({ where: { id: item.id } });
    if (now && takenOutByMaker(now) && now.addedById !== who.id) {
      throw new ArtifactError('removed_by_maker', 403, 'The person who added it took it out. Only they can put it back.');
    }
    await tx.libraryItem.updateMany({ where: { id: item.id, withdrawnAt: { not: null }, platformRemovedAt: null }, data: { withdrawnAt: null, withdrawnById: null, makerRemovedAt: null } });
    return tx.libraryItem.findUnique({ where: { id: item.id }, include: ITEM_INCLUDE });
  });
  if (!left) throw notFound();
  if (left.platformRemovedAt) throw removedByUniverse();
  return { item: viewOf(left) };
}

/** Removes a team copy for good, with all its versions and files. The personal artifact it was copied from is not touched. */
export async function deleteTeamCopy(itemId: string, person: Person, ctx: Context = defaultContext()): Promise<{ deleted: true }> {
  const { item, who, access } = await loadForMember(itemId, person, ctx.now);
  requireManage(access);
  // The files are listed for removal by the database in the same statement that removes the versions (whichever versions exist at
  // that moment, however a race went), then the bucket is asked; a bucket that is down leaves them listed for the next pass.
  // Done under the Library's lock after asking again who may do it
  await inLibrary(item.universeId, async (tx) => {
    await requireStillIn(tx, item.universeId, who.id, ctx.now, 'manage');
    // A copy Universe removed stays: deleting it and adding it again would undo the removal
    const { count } = await tx.libraryItem.deleteMany({ where: { id: item.id, platformRemovedAt: null } });
    if (!count && (await tx.libraryItem.findUnique({ where: { id: item.id }, select: { id: true } }))) throw removedByUniverse();
  });
  await retireLibraryFiles(ctx);
  return { deleted: true };
}

/**
 * Takes the files of removed team copies out of the bucket. What to remove is listed by the database when a version row goes (a
 * team copy deleted, or a whole Universe deleted with its copies), so nothing is forgotten, and a failure here never stops the
 * deletion: the files stay listed and are tried again at the next pass.
 */
export async function retireLibraryFiles(ctx: Context = defaultContext()): Promise<void> {
  // One batch only: the queue is shared with other files waiting to go, and the rest is taken at the next pass
  await retireFiles(ctx, 1).catch((error) => console.error('Could not remove the files of a deleted team copy:', error instanceof Error ? error.message : 'unknown'));
}

// ---- Shelves ------------------------------------------------------------------------------------------------------

export interface ShelfView {
  id: string;
  kind: string;
  name: string;
  position: number;
  /** Copies on it that can be opened (a withdrawn one is not counted). */
  itemCount: number;
}

async function requireShelf(universeId: string, shelfId: string) {
  const shelf = await prisma.libraryShelf.findUnique({ where: { id: shelfId } });
  if (!shelf || shelf.universeId !== universeId) throw new ArtifactError('shelf_not_found', 404, 'No such shelf.');
  return shelf;
}

/** Every Library has "Start here", made the first time it is asked for. */
async function ensureStartShelf(universeId: string): Promise<void> {
  const found = await prisma.libraryShelf.findFirst({ where: { universeId, kind: SHELF_START }, select: { id: true } });
  if (found) return;
  try {
    await prisma.libraryShelf.create({ data: { universeId, kind: SHELF_START, name: START_HERE_NAME, nameKey: nameKeyOf(START_HERE_NAME), position: 0 } });
  } catch (error) {
    // Two first looks at the same moment: the other one made it
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
  }
}

export async function listShelves(universeId: string, person: Person, ctx: Context = defaultContext()): Promise<{ shelves: ShelfView[]; you: LibraryRights }> {
  const { access } = await requireMember(universeId, person, ctx.now);
  await ensureStartShelf(universeId);
  const shelves = await prisma.libraryShelf.findMany({
    where: { universeId },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    include: { _count: { select: { items: { where: { item: { withdrawnAt: null } } } } } },
  });
  return { shelves: shelves.map((shelf) => ({ id: shelf.id, kind: shelf.kind, name: shelf.name, position: shelf.position, itemCount: shelf._count.items })), you: rightsOf(access) };
}

/** What keeps two names apart: the name in lower case, so "Onboarding" and "onboarding" are one name. */
const nameKeyOf = (name: string) => name.toLowerCase();

function shelfNameOf(value: unknown): string {
  const name = cleanLine(value, MAX_SHELF_NAME_LENGTH);
  if (!name) throw new ArtifactError('shelf_name_required', 422, 'Give the collection a name.');
  if (name.toLowerCase() === START_HERE_NAME.toLowerCase()) throw new ArtifactError('shelf_name_taken', 409, 'That name is taken.');
  return name;
}

async function requireFreeShelfName(universeId: string, name: string, exceptId?: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<void> {
  const same = await db.libraryShelf.findFirst({ where: { universeId, nameKey: nameKeyOf(name), ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } });
  if (same) throw new ArtifactError('shelf_name_taken', 409, 'A collection with that name is already there.');
}

export async function createShelf(input: { universeId: string; person: Person; name: string }, ctx: Context = defaultContext()): Promise<{ shelf: ShelfView }> {
  const { access } = await requireMember(input.universeId, input.person, ctx.now);
  requireOrganize(access);
  const name = shelfNameOf(input.name);
  await ensureStartShelf(input.universeId);
  try {
    const shelf = await inLibrary(input.universeId, async (tx) => {
      await requireStillIn(tx, input.universeId, access.userId, ctx.now, 'organize');
      const count = await tx.libraryShelf.count({ where: { universeId: input.universeId, kind: SHELF_COLLECTION } });
      if (count >= MAX_SHELVES) throw new ArtifactError('too_many_shelves', 409, `A Library keeps up to ${MAX_SHELVES} collections.`);
      await requireFreeShelfName(input.universeId, name, undefined, tx);
      const last = await tx.libraryShelf.aggregate({ where: { universeId: input.universeId }, _max: { position: true } });
      return tx.libraryShelf.create({ data: { universeId: input.universeId, kind: SHELF_COLLECTION, name, nameKey: nameKeyOf(name), position: (last._max.position ?? 0) + 1 } });
    });
    return { shelf: { id: shelf.id, kind: shelf.kind, name: shelf.name, position: shelf.position, itemCount: 0 } };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ArtifactError('shelf_name_taken', 409, 'A collection with that name is already there.');
    throw error;
  }
}

/** The shelf a member of that Universe's Library may organize: the shelf's own Universe decides, never the caller's word. */
async function organizableShelf(shelfId: string, person: Person, now: Date) {
  const shelf = await prisma.libraryShelf.findUnique({ where: { id: shelfId } });
  if (!shelf) throw new ArtifactError('shelf_not_found', 404, 'No such shelf.');
  const { access } = await requireMember(shelf.universeId, person, now).catch((error: unknown) => {
    // Only "not in this Library" is "no such shelf"; a database that failed is an error that is reported, not a 404
    if (error instanceof ArtifactError && error.code === 'not_found') throw new ArtifactError('shelf_not_found', 404, 'No such shelf.');
    throw error;
  });
  requireOrganize(access);
  return { shelf, access };
}

export async function renameShelf(input: { shelfId: string; person: Person; name: string }, ctx: Context = defaultContext()): Promise<{ shelf: ShelfView }> {
  const { shelf, access } = await organizableShelf(input.shelfId, input.person, ctx.now);
  if (shelf.kind === SHELF_START) throw new ArtifactError('shelf_fixed', 403, '"Start here" keeps its name.');
  const name = shelfNameOf(input.name);
  await requireFreeShelfName(shelf.universeId, name, shelf.id);
  try {
    // Under the Library's lock, asking again who may do it just before it is done; the name is checked again there too
    const renamed = await inLibrary(shelf.universeId, async (tx) => {
      await requireStillIn(tx, shelf.universeId, access.userId, ctx.now, 'organize');
      await requireFreeShelfName(shelf.universeId, name, shelf.id, tx);
      return tx.libraryShelf.update({ where: { id: shelf.id }, data: { name, nameKey: nameKeyOf(name) }, include: { _count: { select: { items: { where: { item: { withdrawnAt: null } } } } } } });
    });
    return { shelf: { id: renamed.id, kind: renamed.kind, name: renamed.name, position: renamed.position, itemCount: renamed._count.items } };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ArtifactError('shelf_name_taken', 409, 'A collection with that name is already there.');
    // Deleted while it was being renamed
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') throw new ArtifactError('shelf_not_found', 404, 'No such shelf.');
    throw error;
  }
}

/** Removes a collection. What was on it stays in the Library, and stays open to every member: a shelf is only where it is shown. */
export async function deleteShelf(input: { shelfId: string; person: Person }, ctx: Context = defaultContext()): Promise<{ deleted: true }> {
  const { shelf, access } = await organizableShelf(input.shelfId, input.person, ctx.now);
  if (shelf.kind === SHELF_START) throw new ArtifactError('shelf_fixed', 403, '"Start here" stays.');
  // Two deletes at the same moment: the second finds it gone, which is what it asked for. Under the Library's lock, after asking again
  await inLibrary(shelf.universeId, async (tx) => {
    await requireStillIn(tx, shelf.universeId, access.userId, ctx.now, 'organize');
    await tx.libraryShelf.deleteMany({ where: { id: shelf.id, kind: SHELF_COLLECTION } });
  });
  return { deleted: true };
}

/** Puts an item at the end of a shelf; nothing to do when it is there already. Called under the Library's lock. */
async function putOnShelf(tx: Prisma.TransactionClient, shelfId: string, itemId: string): Promise<void> {
  const already = await tx.libraryShelfItem.findUnique({ where: { shelfId_itemId: { shelfId, itemId } }, select: { itemId: true } });
  if (already) return;
  const placed = await tx.libraryShelfItem.aggregate({ where: { shelfId }, _count: { _all: true }, _max: { position: true } });
  if (placed._count._all >= MAX_SHELF_ITEMS) throw new ArtifactError('shelf_full', 409, `A shelf shows up to ${MAX_SHELF_ITEMS} items.`);
  await tx.libraryShelfItem.create({ data: { shelfId, itemId, position: (placed._max.position ?? -1) + 1 } });
}

/** Shows a copy on a shelf (last place). Only where it is shown: who may open it does not change. */
export async function placeOnShelf(input: { shelfId: string; itemId: string; person: Person }, ctx: Context = defaultContext()): Promise<{ placed: true }> {
  const { shelf, access } = await organizableShelf(input.shelfId, input.person, ctx.now);
  const item = await prisma.libraryItem.findUnique({ where: { id: input.itemId }, select: { universeId: true } });
  // An item of another Universe is "not there", whoever asks
  if (!item || item.universeId !== shelf.universeId) throw notFound();
  try {
    await inLibrary(shelf.universeId, async (tx) => {
      await requireStillIn(tx, shelf.universeId, access.userId, ctx.now, 'organize');
      await putOnShelf(tx, shelf.id, input.itemId);
    });
  } catch (error) {
    // The shelf or the item was deleted while this was being placed
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw new ArtifactError('shelf_changed', 409, 'The shelf changed; look at it again.');
    throw error;
  }
  return { placed: true };
}

/** Takes a copy off a shelf. Placement only: members can still open it, and it stays in the Library. */
export async function removeFromShelf(input: { shelfId: string; itemId: string; person: Person }, ctx: Context = defaultContext()): Promise<{ removed: true }> {
  const { shelf, access } = await organizableShelf(input.shelfId, input.person, ctx.now);
  await inLibrary(shelf.universeId, async (tx) => {
    await requireStillIn(tx, shelf.universeId, access.userId, ctx.now, 'organize');
    await tx.libraryShelfItem.deleteMany({ where: { shelfId: shelf.id, itemId: input.itemId } });
  });
  return { removed: true };
}

/** Puts the copies of a shelf in the order given, which must name exactly the ones on it. */
export async function reorderShelf(input: { shelfId: string; itemIds: string[]; person: Person }, ctx: Context = defaultContext()): Promise<{ ordered: true }> {
  const { shelf, access } = await organizableShelf(input.shelfId, input.person, ctx.now);
  try {
    await inLibrary(shelf.universeId, async (tx) => {
      await requireStillIn(tx, shelf.universeId, access.userId, ctx.now, 'organize');
      const current = await tx.libraryShelfItem.findMany({ where: { shelfId: shelf.id }, orderBy: [{ position: 'asc' }, { addedAt: 'asc' }, { itemId: 'asc' }], select: { itemId: true, item: { select: { withdrawnAt: true } } } });
      // What the person was shown is what they put in order: an item that was withdrawn is not shown to an organizer (only to the owner and
      // Administrators, when they ask for it), so it is not asked for and keeps its place after the rest
      const shown = current.filter((row) => row.item.withdrawnAt === null).map((row) => row.itemId);
      const all = current.map((row) => row.itemId);
      const wanted = new Set(input.itemIds);
      const matches = (ids: string[]) => wanted.size === input.itemIds.length && wanted.size === ids.length && ids.every((itemId) => wanted.has(itemId));
      if (!matches(shown) && !(access.manage && matches(all))) {
        throw new ArtifactError('shelf_changed', 409, 'The shelf changed; look at it again and put it in order.');
      }
      const rest = all.filter((itemId) => !wanted.has(itemId));
      for (const [position, itemId] of [...input.itemIds, ...rest].entries()) {
        await tx.libraryShelfItem.update({ where: { shelfId_itemId: { shelfId: shelf.id, itemId } }, data: { position } });
      }
    });
  } catch (error) {
    // Something came off the shelf (or the shelf went) while this was being put in order
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2025' || error.code === 'P2003')) {
      throw new ArtifactError('shelf_changed', 409, 'The shelf changed; look at it again and put it in order.');
    }
    throw error;
  }
  return { ordered: true };
}

// ---- Serving the files --------------------------------------------------------------------------------------------

type LibraryPassRow = { id: string; userId: string; itemId: string; versionNumber: number; cookieHash: string | null; redeemedAt: Date | null; expiresAt: Date };

const libraryPassStore: PassStore = {
  refusal: 'This page opens only where you opened it.',
  // A team's page is not given a second time to a browser without the cookie: if the answer that carried it is lost, the person opens it again
  noRetry: true,
  async claim(id, now, cookieHash) {
    const taken = await prisma.libraryPass.updateMany({ where: { id, redeemedAt: null }, data: { redeemedAt: now, cookieHash } });
    return taken.count === 1;
  },
  reload: (tokenHash) => prisma.libraryPass.findUnique({ where: { tokenHash } }),
};

/**
 * Serves one file of a team copy for a member's pass. Like a "Just you" file (servePrivateFile) in everything but who it is for:
 * the pass is known and has time left, the item is there and not withdrawn, and the person the pass was made for is in the
 * Universe's Library RIGHT NOW (libraryAccess), checked on every request and remembered by none. A member removed or banned a
 * moment ago gets one plain "not found" for the page and for every song, picture and video beside it, and so does anyone
 * holding an address they were given earlier.
 */
export async function serveLibraryFile(request: PrivateFileRequest, ctx: Context = defaultContext()): Promise<PrivateFile> {
  const { files, now } = ctx;
  const gone = () => new ArtifactError('not_found', 404, 'Not found.');
  const number = Number(request.number);
  if (!looksLikeSecret(request.token) || !Number.isInteger(number) || number < 1 || number > 2147483647) throw gone();
  const tokenHash = hashOf(request.token);
  const pass: LibraryPassRow | null = await prisma.libraryPass.findUnique({ where: { tokenHash } });
  // An address is for the one version it was made for: not for a version added since, nor for the media of another
  if (!pass || pass.expiresAt.getTime() <= now.getTime() || pass.versionNumber !== number) throw gone();
  const item = await prisma.libraryItem.findUnique({ where: { id: pass.itemId }, select: { id: true, universeId: true, kind: true, withdrawnAt: true } });
  if (!item || item.withdrawnAt) throw gone();
  if (!(await libraryAccess(item.universeId, pass.userId, now))) throw gone();
  const row = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId: item.id, number } } });
  if (!row) throw gone();
  const kind = item.kind as ArtifactKind;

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
    // A pass nobody has used yet is claimed only once the page has been read: a storage failure here leaves it unclaimed, so the same address
    // works again when storage is back (the cookie that the claim hands out would never have reached the browser). One already claimed needs
    // its cookie first, and nothing is read for a request that does not have it.
    const fresh = pass.redeemedAt === null;
    const early = fresh ? await files.get(row.fileKey) : null;
    const cookie = await tieToBrowser(pass, request, tokenHash, now, libraryPassStore);
    if (cookie) headers['Set-Cookie'] = cookie;
    const text = early ?? (await files.get(row.fileKey));
    return { status: 200, headers, body: kind === 'svg' ? text : withLinkOpener(text) };
  }

  const media = mediaOf(row).find((file) => file.name === request.name);
  // Nothing beside a page is served before the page itself has been
  if (!media || pass.redeemedAt === null) throw gone();
  // Pictures, songs and videos load inside the page. An address pasted into a browser tab asks for a document, and is turned away
  // like the page itself is
  if (request.fetchDest === 'document') throw new ArtifactError('frame_only', 403, 'This opens only inside Universe.');
  // Never kept by a browser or a proxy: a member removed a moment later must not be able to open it again from a cache
  return serveMedia(media, request.range, files, 'private, no-store');
}
