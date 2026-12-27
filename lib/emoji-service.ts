/**
 * A universe's own emojis (game: custom emojis). The rules:
 * - Everyone in the game may see and use them, guests included.
 * - Adding needs Add emojis (Members have it to begin with): a signed-in person who joined the universe, or owns it, and
 *   isn't banned from it.
 * - The person who added one may remove it, and so may the owner, an Admin or an Administrator; from Orbit's own screen,
 *   a super admin too.
 * - A removed emoji's file leaves the bucket (a database trigger lists it for the sweep).
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { addNotice } from '@/lib/notices';
import { UNKNOWN_OUTCOME_WAIT_MS, WRITE_ROOM_MS } from '@/lib/artifact-service';
import { artifactFiles, type ArtifactFiles } from '@/lib/artifact-storage';
import {
  cleanEmojiName,
  DEFAULT_EMOJI_LIMITS,
  emojiLimitsSchema,
  emojiNameProblem,
  type EmojiLimits,
} from '@/lib/emoji';
import { makeEmojiImage, EmojiImageError } from '@/lib/emoji-image';
import standardNames from '@/lib/emoji-standard-names.json';
import { has, parsePermissions } from '@/lib/permissions';
import { ADMIN_KEY, EVERYONE_KEY, MEMBER_KEY } from '@/lib/roles';

const STANDARD = new Set<string>(standardNames);
const LIMITS_KEY = 'emoji_limits';

export class EmojiError extends Error {
  constructor(
    readonly code: 'not_found' | 'forbidden' | 'bad_name' | 'name_taken' | 'full' | 'not_a_picture' | 'too_big' | 'too_slow' | 'storage_not_configured',
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new EmojiError('not_found', 404, 'Not found.');

type Db = Prisma.TransactionClient;

export async function getEmojiLimits(db: Db = prisma): Promise<EmojiLimits> {
  const row = await db.appSetting.findUnique({ where: { key: LIMITS_KEY } });
  const parsed = emojiLimitsSchema.safeParse(row?.value);
  return parsed.success ? parsed.data : DEFAULT_EMOJI_LIMITS;
}

export async function setEmojiLimits(limits: EmojiLimits, userId: string): Promise<EmojiLimits> {
  const value = emojiLimitsSchema.parse(limits);
  await prisma.appSetting.upsert({
    where: { key: LIMITS_KEY },
    create: { key: LIMITS_KEY, value, updatedById: userId },
    update: { value, updatedById: userId },
  });
  return value;
}

export interface EmojiRights {
  /** Add new ones. */
  add: boolean;
  /** Remove anyone's. */
  manage: boolean;
}

const NO_RIGHTS: EmojiRights = { add: false, manage: false };

/** What one signed-in account may do with a universe's emojis. Fails closed. */
export async function emojiRights(universeId: string, userId: string | null | undefined, now: Date = new Date(), db: Db = prisma): Promise<EmojiRights> {
  if (!userId) return NO_RIGHTS;
  // One after the other: inside a transaction they share one connection
  const universe = await db.universe.findUnique({ where: { id: universeId }, select: { ownerId: true } });
  const user = await db.user.findUnique({ where: { id: userId }, select: { isGuest: true } });
  if (!universe || !user || user.isGuest) return NO_RIGHTS;
  // ANY active ban keeps someone from adding, whether it is from this universe, one of its worlds or everywhere
  const banned = await db.ban.findFirst({
    where: {
      userId,
      isActive: true,
      OR: [{ universeId }, { world: { universeId } }, { universeId: null, worldId: null }],
      AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
    },
    select: { id: true },
  });
  if (banned) return NO_RIGHTS;
  if (universe.ownerId === userId) return { add: true, manage: true };

  const member = await db.universeMember.findUnique({
    where: { universeId_userId: { universeId, userId } },
    select: { roles: { select: { allWorlds: true, role: { select: { key: true, permissions: true } } } } },
  });
  if (!member) return NO_RIGHTS;
  const base = await db.role.findMany({ where: { universeId, key: { in: [EVERYONE_KEY, MEMBER_KEY] } }, select: { permissions: true } });
  // The emojis are the universe's, so a permission held in any of its worlds is enough to add one
  const held = [...base, ...member.roles.map((given) => given.role)].map((role) => parsePermissions(role.permissions) ?? BigInt(0));
  const manage = member.roles.some(
    (given) => has(parsePermissions(given.role.permissions) ?? BigInt(0), 'ADMINISTRATOR') || (given.allWorlds && given.role.key === ADMIN_KEY),
  );
  return { add: manage || held.some((permissions) => has(permissions, 'ADD_EMOJIS')), manage };
}

/**
 * The person's rights as they stand at the moment of a write, inside its transaction. What gives them is held until it
 * commits, so a removal or a role change can't slip in between. A ban has no row to hold yet, so it is read here again.
 */
async function rightsToWrite(tx: Db, universeId: string, userId: string): Promise<EmojiRights> {
  await tx.$queryRaw`SELECT 1 AS "one" FROM "universes" WHERE "id" = ${universeId} FOR SHARE`;
  await tx.$queryRaw`SELECT 1 AS "one" FROM "universe_members" WHERE "universe_id" = ${universeId} AND "user_id" = ${userId} FOR SHARE`;
  await tx.$queryRaw`SELECT 1 AS "one" FROM "roles" WHERE "universe_id" = ${universeId} FOR SHARE`;
  await tx.$queryRaw`SELECT 1 AS "one" FROM "universe_member_roles" r JOIN "universe_members" m ON m."id" = r."member_id" WHERE m."universe_id" = ${universeId} AND m."user_id" = ${userId} FOR SHARE OF r`;
  return emojiRights(universeId, userId, new Date(), tx);
}

export interface EmojiView {
  id: string;
  name: string;
  url: string;
  animated: boolean;
  addedByName: string | null;
  createdAt: string;
  /** The person asking may remove it. */
  canRemove: boolean;
}

export interface EmojiList {
  emojis: EmojiView[];
  canAdd: boolean;
  limits: EmojiLimits;
}

type Row = Prisma.UniverseEmojiGetPayload<{ include: { addedBy: { select: { name: true } } } }>;

function view(row: Row, files: ArtifactFiles, userId: string | null, rights: EmojiRights, superAdmin = false): EmojiView {
  return {
    id: row.id,
    name: row.name,
    url: files.urlFor(row.fileKey),
    animated: row.animated,
    addedByName: row.addedBy?.name ?? null,
    createdAt: row.createdAt.toISOString(),
    canRemove: superAdmin || rights.manage || (!!userId && row.addedById === userId && rights.add),
  };
}

/** A universe's emojis, for anyone in it. `userId` is null for a guest or someone not signed in. */
export async function listEmojis(
  universeId: string,
  userId: string | null,
  files: ArtifactFiles = artifactFiles,
  { superAdmin = false }: { superAdmin?: boolean } = {},
): Promise<EmojiList> {
  const universe = await prisma.universe.findUnique({ where: { id: universeId }, select: { id: true } });
  if (!universe) throw notFound();
  const [rows, rights, limits] = await Promise.all([
    prisma.universeEmoji.findMany({ where: { universeId }, orderBy: { name: 'asc' }, include: { addedBy: { select: { name: true } } } }),
    emojiRights(universeId, userId),
    getEmojiLimits(),
  ]);
  // With none there is no address to build, so a universe without emojis works on an Orbit without the bucket
  return { emojis: rows.map((row) => view(row, files, userId, rights, superAdmin)), canAdd: rights.add, limits };
}

/**
 * The universes this person is a member of now, by name, so that the game may name the one an emoji is from. A universe
 * that has banned them is not one.
 */
export async function memberUniverses(userId: string | null, now: Date = new Date()): Promise<{ id: string; name: string }[]> {
  if (!userId) return [];
  const notExpired = [{ expiresAt: null }, { expiresAt: { gt: now } }];
  // A ban from everywhere hangs off no universe, so the list's own filter would miss it
  const everywhere = await prisma.ban.findFirst({ where: { userId, isActive: true, universeId: null, worldId: null, OR: notExpired }, select: { id: true } });
  if (everywhere) return [];
  return prisma.universe.findMany({
    where: {
      OR: [{ ownerId: userId }, { members: { some: { userId } } }],
      NOT: { bans: { some: { userId, isActive: true, worldId: null, OR: notExpired } } },
    },
    select: { id: true, name: true },
  });
}

/** What to do about a full universe: someone with nothing of that kind they may remove is not told to remove one. */
async function makeRoom(
  db: Pick<Prisma.TransactionClient, 'universeEmoji'>,
  universeId: string,
  userId: string,
  manage: boolean,
  animated?: boolean,
): Promise<string> {
  const canRemove =
    manage || (await db.universeEmoji.count({ where: { universeId, addedById: userId, ...(animated === undefined ? {} : { animated }) } })) > 0;
  return canRemove ? 'Remove one to add another.' : 'Ask an admin to make room.';
}

async function checkRoom(limits: EmojiLimits, animated: boolean, held: number, whatToDo: (animated: boolean) => Promise<string>) {
  const most = animated ? limits.maxAnimated : limits.maxStill;
  if (held >= most) {
    throw new EmojiError('full', 409, `This universe has all ${most} ${animated ? 'moving' : 'still'} emojis it can hold. ${await whatToDo(animated)}`);
  }
}

const cannotAdd = () => new EmojiError('forbidden', 403, 'You can’t add emojis here.');
const nameTaken = (name: string) => new EmojiError('name_taken', 409, `:${name}: is taken. Pick another name.`);

export async function addEmoji(
  input: { universeId: string; userId: string; name: string; picture: Buffer },
  files: ArtifactFiles = artifactFiles,
  now: Date = new Date(),
): Promise<EmojiView> {
  const { universeId, userId } = input;
  const rights = await emojiRights(universeId, userId, now);
  if (!rights.add) throw cannotAdd();

  const name = cleanEmojiName(input.name);
  const problem = emojiNameProblem(name, STANDARD);
  if (problem) throw new EmojiError('bad_name', 400, problem);
  if (await prisma.universeEmoji.findUnique({ where: { universeId_name: { universeId, name } }, select: { id: true } })) throw nameTaken(name);

  const limits = await getEmojiLimits();
  const still = await prisma.universeEmoji.count({ where: { universeId, animated: false } });
  const moving = await prisma.universeEmoji.count({ where: { universeId, animated: true } });
  // Full of both: the picture is not even read
  if (still >= limits.maxStill && moving >= limits.maxAnimated) {
    throw new EmojiError('full', 409, `This universe has all the emojis it can hold. ${await makeRoom(prisma, universeId, userId, rights.manage)}`);
  }
  let image;
  try {
    image = await makeEmojiImage(input.picture, limits, (animated) =>
      checkRoom(limits, animated, animated ? moving : still, (kind) => makeRoom(prisma, universeId, userId, rights.manage, kind)),
    );
  } catch (error) {
    if (error instanceof EmojiImageError) throw new EmojiError(error.code, 400, error.message);
    throw error;
  }
  const { bytes, animated } = image;

  const id = randomUUID();
  const key = `emoji/${universeId}/${id}.webp`;
  // Listed before it is written: a file whose row never lands is taken out later
  await prisma.libraryPendingFile.create({ data: { key, notBefore: new Date(now.getTime() + UNKNOWN_OUTCOME_WAIT_MS) } });
  try {
    await files.put(key, bytes, 'image/webp');
  } catch (error) {
    if ((error as { code?: string }).code === 'storage_not_configured') {
      throw new EmojiError('storage_not_configured', 503, 'Picture storage is not set up on this Orbit.');
    }
    throw error;
  }

  try {
    // Anything refused in here leaves the file on the pending list, and the sweep takes it out
    const { row, held } = await prisma.$transaction(async (tx) => {
      // One add at a time per universe, so two at once can't both take the last place
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`emoji:${universeId}`}))`;
      // Preparing and storing the picture took a while: ask again who may add, and what fits
      const held = await rightsToWrite(tx, universeId, userId);
      if (!held.add) throw cannotAdd();
      const current = await getEmojiLimits(tx);
      if (bytes.length > current.maxKilobytes * 1024 || current.maxDimension < limits.maxDimension) {
        throw new EmojiError('too_big', 409, 'The emoji limits just changed. Try again.');
      }
      await checkRoom(current, animated, await tx.universeEmoji.count({ where: { universeId, animated } }), (kind) =>
        makeRoom(tx, universeId, userId, held.manage, kind),
      );
      const created = await tx.universeEmoji.create({
        data: { id, universeId, name, animated, fileKey: key, sizeBytes: bytes.length, addedById: userId },
        include: { addedBy: { select: { name: true } } },
      });
      // Taken off the sweep's list only while the sweep can't have picked it yet: an upload that stalled until its time
      // was nearly up is turned away, so a row never names a file that is about to be removed
      const claimed = await tx.libraryPendingFile.deleteMany({ where: { key, notBefore: { gt: new Date(Date.now() + WRITE_ROOM_MS) } } });
      if (claimed.count !== 1) throw new EmojiError('too_slow', 503, 'Adding took too long. Try again.');
      return { row: created, held };
    });
    return view(row, files, userId, held);
  } catch (error) {
    const taken = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
    // Refused for certain, so no row names the file. A stalled upload can have landed after the sweep had already
    // dropped it from the list: list it again (a row still there is left as it is)
    if (taken || error instanceof EmojiError) {
      await prisma.libraryPendingFile
        .createMany({ data: [{ key, notBefore: new Date() }], skipDuplicates: true })
        .catch(() => console.error('Could not list a refused emoji file for removal'));
    }
    if (taken) throw nameTaken(name);
    throw error;
  }
}

/** Tells whoever added an emoji that someone else removed it. A notice that cannot be written leaves the removal done. */
async function tellWhoAdded(removed: { id: string; name: string; addedById: string }, universeId: string, removerId: string) {
  try {
    const [remover, universe] = await Promise.all([
      prisma.user.findUnique({ where: { id: removerId }, select: { name: true } }),
      prisma.universe.findUnique({ where: { id: universeId }, select: { name: true } }),
    ]);
    await addNotice({
      userId: removed.addedById,
      kind: 'emoji-removed',
      dedupeKey: `emoji-removed:${removed.id}`,
      title: `:${removed.name}: was removed`,
      body: `${remover?.name || 'An admin'} removed your emoji from ${universe?.name ?? 'a universe'}.`,
      href: `/admin/universes/${universeId}/emoji`,
    });
  } catch (error) {
    console.error('[Emoji] Could not tell who added it:', error instanceof Error ? error.message : 'unknown');
  }
}

/** `superAdmin`: set by Orbit's own route alone, so that an abusive one can be taken out of any universe. */
export async function removeEmoji(input: { universeId: string; emojiId: string; userId: string; superAdmin?: boolean }): Promise<void> {
  const tell = await prisma.$transaction(async (tx) => {
    const emoji = await tx.universeEmoji.findFirst({
      where: { id: input.emojiId, universeId: input.universeId },
      select: { id: true, name: true, addedById: true },
    });
    if (!emoji) throw notFound();
    if (!input.superAdmin) {
      const rights = await rightsToWrite(tx, input.universeId, input.userId);
      if (!rights.manage && !(rights.add && emoji.addedById === input.userId)) {
        throw new EmojiError('forbidden', 403, 'Only the person who added it or an admin can remove it.');
      }
    }
    // Removed by someone else a moment ago is removed
    const { count } = await tx.universeEmoji.deleteMany({ where: { id: emoji.id } });
    const { addedById } = emoji;
    return count > 0 && addedById && addedById !== input.userId ? { ...emoji, addedById } : null;
  });
  if (tell) await tellWhoAdded(tell, input.universeId, input.userId);
}
