import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { INSTRUCTIONS_MAX, ownsBrick } from '@/lib/brick';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import { pauseTeamPosts, releaseTeamMember } from '@/lib/brick-team-post-state';
import { endAllApprovals } from '@/lib/bot-actions';
import { forgetKeyForms } from '@/lib/app-direct/connect';
import { clearBrickRefusals, lockKeysOfRun, whileKeyMoves, KeyMoved } from '@/lib/ai-key-refusals';
import { addNotice, clearBotRunsOnNotices } from '@/lib/notices';
import { syncToolSignInNotices } from '@/lib/tool-signin';
import { reconcileDiscover } from '@/lib/discover';
import { dropOthersVisionKey } from '@/lib/bot-vision';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { memberKeyChoice, takesMyKey, type MemberKeyChoice } from '@/lib/brick-own-key';

/**
 * A Brick a team shares, step 1: the people and their two parts.
 *
 * Who is who. The Brick still has one row and one `ownerId`, the **holder**: whoever made it, until they leave and hand it
 * on. The holder always runs it and has no row here. Everyone else it is shared with has a `brick_members` row, with a
 * part (`runs` or `uses`) and a state; only `joined` gives anything.
 *
 * What a member gets. A private chat with it, served like anyone who is not the Brick's owner (lib/bot-ai-credentials.ts):
 * on the holder's AI key where it is lent for that chat (lib/brick-lend.ts), on their own Universe AI allowance otherwise,
 * and never with the holder's Apps, files, computer, tasks or memory. Someone who `runs` it may also change its name, line,
 * personality and look, and add and remove people. Nothing else of the holder's
 * opens to anyone: every other Brick route still asks `ownsBrick`.
 *
 * Somebody always runs it. The holder cannot be removed or stepped down by anyone else, and leaves only by handing it to
 * someone (`leaveAsHolder`; someone who only uses it says yes first), which takes what is theirs off the Brick first: Apps, approvals, their goals and tasks, their
 * own AI key, its home and visit, the people who met it and its place on Discover. A Brick with a computer cannot be
 * handed on yet: the machine holds the holder's sign-ins and files, and nothing removes one computer from a living Brick.
 */

export type BrickPart = 'runs' | 'uses';
export type BrickStanding = 'holder' | BrickPart;

export type BrickPeopleCode =
  | 'not_found'
  | 'not_allowed'
  /** Only the holder can change or end their own place. */
  | 'holder'
  /** Nobody else runs it: pick who does, or remove the Brick for everyone. */
  | 'needs_successor'
  /** It has a computer with the holder's sign-ins and files on it: it cannot be handed on yet. */
  | 'has_computer'
  | 'unknown_person'
  /** The holder took this person off the Brick: only the holder adds them back. */
  | 'taken_off'
  /** What the person said yes to is not how it is any more. */
  | 'changed'
  /** Instructions longer than a Brick takes. */
  | 'too_long'
  /** Not an AI key of the person asking, or removed since. */
  | 'unknown_key'
  /** The Brick is set to a provider of its own, which nobody's key stands in for. */
  | 'fixed_provider';

const STATUS: Record<BrickPeopleCode, number> = { not_found: 404, not_allowed: 403, holder: 403, needs_successor: 409, has_computer: 409, unknown_person: 400, taken_off: 403, changed: 409, too_long: 400, unknown_key: 400, fixed_provider: 409 };
const WORDS: Record<BrickPeopleCode, string> = {
  not_found: 'Brick not found',
  not_allowed: 'Only someone who runs this Brick can do that',
  holder: 'Only they can change their own place in this Brick',
  needs_successor: 'Pick who runs it next, or remove the Brick for everyone',
  has_computer: 'This Brick has a computer with your sign-ins and files on it, so it can’t be handed on yet',
  unknown_person: 'You can only add friends and people in your universes',
  taken_off: 'They were taken off this Brick. Only whoever holds it can add them back',
  changed: 'This changed since you were asked. Look again',
  too_long: 'Instructions can be at most 4,000 characters',
  unknown_key: 'That AI key is not one of yours any more',
  fixed_provider: 'This Brick is set to a provider of its own, so a key of yours can’t run it',
};

export class BrickPeopleError extends Error {
  readonly status: number;
  constructor(readonly code: BrickPeopleCode) {
    super(WORDS[code]);
    this.status = STATUS[code];
  }
}

type Db = Prisma.TransactionClient | typeof prisma;

/** The universes a person is in: the ones they own and the ones they belong to, less any they are banned from. */
export async function universesOf(userId: string, db: Db = prisma): Promise<{ id: string; name: string }[]> {
  const [universes, bans] = await Promise.all([
    db.universe.findMany({
      where: { OR: [{ ownerId: userId }, { members: { some: { userId } } }] },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    db.ban.findMany({
      where: { userId, worldId: null, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { universeId: true },
    }),
  ]);
  if (bans.some((ban) => ban.universeId === null)) return [];
  const banned = new Set(bans.map((ban) => ban.universeId));
  return universes.filter((universe) => !banned.has(universe.id));
}

const bannedEverywhere = async (db: Db, userId: string): Promise<boolean> =>
  !!(await db.ban.findFirst({ where: { userId, universeId: null, worldId: null, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { id: true } }));

/** Whether whoever holds the Brick took this person off it (lib/brick-met.ts). */
const takenOff = async (db: Db, botId: string, userId: string): Promise<boolean> =>
  !!(await db.brickMet.findUnique({ where: { botId_userId: { botId, userId } }, select: { revokedAt: true } }))?.revokedAt;

/**
 * A person's place in a Brick they do not hold, when it counts now: joined, the Brick there (not deleted), not banned from
 * Universe, not taken off by whoever holds it, and, for someone who came in through "everyone in <universe>", still in that
 * universe with the Brick still shared with it. Null otherwise.
 */
export async function activeMember(botId: string, userId: string | null | undefined, db: Db = prisma): Promise<{ part: BrickPart } | null> {
  if (!userId) return null;
  const row = await db.brickMember.findUnique({
    where: { botId_userId: { botId, userId } },
    select: { part: true, state: true, universeId: true, bot: { select: { roomId: true, ownerId: true, deletedAt: true } }, user: { select: { isGuest: true } } },
  });
  if (!row || row.state !== 'joined' || row.user.isGuest) return null;
  if (row.bot.roomId !== null || row.bot.deletedAt !== null || row.bot.ownerId === userId) return null;
  if ((await bannedEverywhere(db, userId)) || (await takenOff(db, botId, userId))) return null;
  if (row.universeId) {
    const [team, universes] = await Promise.all([
      db.brickTeam.findUnique({ where: { botId_universeId: { botId, universeId: row.universeId } }, select: { botId: true } }),
      universesOf(userId, db),
    ]);
    if (!team || !universes.some((universe) => universe.id === row.universeId)) return null;
  }
  return { part: row.part as BrickPart };
}

/**
 * Everyone `activeMember` says yes to, for one Brick, read in one go: the same rules, asked once for all of them. The team chat
 * asks this before every answer (lib/brick-team-room.ts), so it cannot cost four reads a person.
 */
export async function activeMembers(botId: string, db: Db = prisma): Promise<{ userId: string; part: BrickPart }[]> {
  const rows = await db.brickMember.findMany({
    where: { botId, state: 'joined', user: { isGuest: false }, bot: { roomId: null, deletedAt: null } },
    select: { userId: true, part: true, universeId: true, bot: { select: { ownerId: true } } },
    orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
  });
  const others = rows.filter((row) => row.bot.ownerId !== row.userId);
  if (others.length === 0) return [];
  const userId = { in: others.map((row) => row.userId) };
  const universeId = { in: [...new Set(others.flatMap((row) => (row.universeId ? [row.universeId] : [])))] };
  const [bans, off, teams, universes] = await Promise.all([
    db.ban.findMany({ where: { userId, worldId: null, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { userId: true, universeId: true } }),
    db.brickMet.findMany({ where: { botId, userId, revokedAt: { not: null } }, select: { userId: true } }),
    db.brickTeam.findMany({ where: { botId, universeId }, select: { universeId: true } }),
    db.universe.findMany({ where: { id: universeId }, select: { id: true, ownerId: true, members: { where: { userId }, select: { userId: true } } } }),
  ]);
  const shared = new Set(teams.map((team) => team.universeId));
  const inUniverse = new Map(universes.map((universe) => [universe.id, new Set([universe.ownerId, ...universe.members.map((member) => member.userId)])]));
  const banned = (who: string, where: string | null) => bans.some((ban) => ban.userId === who && ban.universeId === where);
  const takenOffIt = new Set(off.map((row) => row.userId));
  return others
    .filter((row) => {
      if (banned(row.userId, null) || takenOffIt.has(row.userId)) return false;
      if (!row.universeId) return true;
      return shared.has(row.universeId) && !banned(row.userId, row.universeId) && !!inUniverse.get(row.universeId)?.has(row.userId);
    })
    .map((row) => ({ userId: row.userId, part: row.part as BrickPart }));
}

/**
 * The Bricks this person holds that other people are in. Nothing in Orbit deletes an account today; whatever does must call this
 * first and refuse while it returns any: the holder hands each one on (or deletes it) first, as with an organization on GitHub.
 * Deleting the account row would otherwise take the whole team's Brick with it (`bots.owner_id` cascades).
 */
export async function sharedBricksToHandOn(userId: string, db: Db = prisma): Promise<{ id: string; name: string }[]> {
  return db.bot.findMany({
    where: { ownerId: userId, roomId: null, deletedAt: null, OR: [{ members: { some: { state: 'joined' } } }, { teams: { some: {} } }] },
    select: { id: true, name: true },
    orderBy: { createdAt: 'asc' },
  });
}

/** Whether this person was in this Brick and no longer is: their own chat stays theirs to read, and says so. */
export async function wasMember(botId: string, userId: string): Promise<boolean> {
  const row = await prisma.brickMember.findUnique({ where: { botId_userId: { botId, userId } }, select: { state: true, joinedAt: true } });
  return !!row?.joinedAt;
}

/** How this person stands to this Brick: holder, a joined member's part, or null. */
export async function standingOf(botId: string, userId: string, db: Db = prisma): Promise<BrickStanding | null> {
  const bot = await db.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  if (!bot) return null;
  if (ownsBrick(bot, userId)) return 'holder';
  return (await activeMember(botId, userId, db))?.part ?? null;
}

const runsIt = (standing: BrickStanding | null): boolean => standing === 'holder' || standing === 'runs';

interface LockedBrick {
  id: string;
  ownerId: string;
  name: string;
}

/**
 * The Brick's row, held for the change: every change of who is in it goes one at a time, so two people leaving at once
 * can never leave nobody running it. A deleted Brick, a room bot and no Brick at all are all "not found".
 */
export async function heldBrick(tx: Prisma.TransactionClient, botId: string): Promise<LockedBrick> {
  const rows = await tx.$queryRaw<{ id: string; owner_id: string; name: string }[]>(
    Prisma.sql`SELECT "id", "owner_id", "name" FROM "bots" WHERE "id" = ${botId} AND "room_id" IS NULL AND "deleted_at" IS NULL FOR UPDATE`,
  );
  if (rows.length === 0 || !rows[0].owner_id) throw new BrickPeopleError('not_found');
  return { id: rows[0].id, ownerId: rows[0].owner_id, name: rows[0].name };
}

/** The actor's standing on a held Brick. Someone with no place in it is told it is not there. */
async function actorOn(tx: Prisma.TransactionClient, brick: LockedBrick, actorId: string): Promise<BrickStanding> {
  const standing = brick.ownerId === actorId ? 'holder' : (await activeMember(brick.id, actorId, tx))?.part ?? null;
  if (!standing) throw new BrickPeopleError('not_found');
  return standing;
}

async function accountByUuid(db: Db, uuid: string): Promise<{ id: string }> {
  const user = await db.user.findUnique({ where: { uuid }, select: { id: true, isGuest: true } });
  if (!user || user.isGuest) throw new BrickPeopleError('unknown_person');
  return { id: user.id };
}

/** Whether `actorId` may add `targetId`: friends or in a universe together, and neither has blocked the other. */
async function mayAdd(db: Db, actorId: string, targetId: string): Promise<boolean> {
  const [user1Id, user2Id] = actorId < targetId ? [actorId, targetId] : [targetId, actorId];
  const friendship = await db.friendship.findUnique({ where: { user1Id_user2Id: { user1Id, user2Id } }, select: { status: true } });
  if (friendship?.status === 'blocked') return false;
  if (friendship?.status === 'accepted') return true;
  const mine = new Set((await universesOf(actorId, db)).map((universe) => universe.id));
  return (await universesOf(targetId, db)).some((universe) => mine.has(universe.id));
}

export interface Invitation {
  people: { uuid: string; part: BrickPart }[];
  /** "Everyone in <universe>": each of them is offered it, to use. */
  universeId?: string;
}

/**
 * Someone who runs it adds people, or everyone in one of their universes. Each person added by name is asked first
 * (`invited`); they see who is in it before they join. Someone already in it keeps their part (changing it is its own
 * step), and the holder is already in. Nothing is made and nobody is invited when any one of them cannot be added.
 */
export async function invite(botId: string, actorId: string, invitation: Invitation, now: Date = new Date()): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const brick = await heldBrick(tx, botId);
    if (!runsIt(await actorOn(tx, brick, actorId))) throw new BrickPeopleError('not_allowed');
    if (invitation.universeId) {
      if (!(await universesOf(actorId, tx)).some((universe) => universe.id === invitation.universeId)) throw new BrickPeopleError('unknown_person');
      await tx.brickTeam.upsert({
        where: { botId_universeId: { botId, universeId: invitation.universeId } },
        create: { botId, universeId: invitation.universeId, addedById: actorId, createdAt: now },
        update: {},
      });
    }
    for (const person of invitation.people) {
      const target = await accountByUuid(tx, person.uuid);
      if (target.id === brick.ownerId || target.id === actorId) continue;
      if (!(await mayAdd(tx, actorId, target.id))) throw new BrickPeopleError('unknown_person');
      const wasTakenOff = await takenOff(tx, botId, target.id);
      if (wasTakenOff) {
        // Adding them by name is how whoever holds it lets them back
        if (actorId !== brick.ownerId) throw new BrickPeopleError('taken_off');
        await tx.brickMet.updateMany({ where: { botId, userId: target.id }, data: { revokedAt: null } });
      }
      // Someone taken off is asked again, with the part picked now: their old place does not simply come back
      if (!wasTakenOff && (await activeMember(botId, target.id, tx))) continue;
      // `joinedAt` stays: someone asked back was in it before, and their old chat is still theirs
      const fresh = { part: person.part, state: 'invited', universeId: null, invitedById: actorId, invitedAt: now, endedAt: null, handOverAt: null, aiKeyId: null };
      await tx.brickMember.upsert({ where: { botId_userId: { botId, userId: target.id } }, create: { botId, userId: target.id, ...fresh }, update: fresh });
    }
  });
}

/**
 * The invited person answers. An invitation by name is taken or turned down; so is the offer everyone in a universe gets,
 * which makes their row then. Answering again the same way changes nothing. `shown` is the part the invitation they
 * answered said: a Join for a part that has changed since is refused, so they see the new one first.
 */
export async function answerInvite(botId: string, userId: string, join: boolean, shown?: BrickPart, now: Date = new Date()): Promise<void> {
  // The offer answered is the one the card showed, and the card passes over offers from someone they blocked
  const blocked = await blockedBy(userId);
  await prisma.$transaction(async (tx) => {
    const brick = await heldBrick(tx, botId);
    if (brick.ownerId === userId) return;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { isGuest: true } });
    if (!user || user.isGuest) throw new BrickPeopleError('not_found');
    if (join && ((await bannedEverywhere(tx, userId)) || (await takenOff(tx, botId, userId)))) throw new BrickPeopleError('not_found');
    const row = await tx.brickMember.findUnique({ where: { botId_userId: { botId, userId } } });
    const answer = join ? { state: 'joined', joinedAt: now, endedAt: null } : { state: 'declined', endedAt: now };
    // The first time anyone else is in it, its holder's Apps are set to ask first (`setAppsToAskFirst`)
    const markShared = async () => {
      if (!join) return;
      const first = await tx.bot.updateMany({ where: { id: botId, sharedAt: null }, data: { sharedAt: now } });
      if (first.count > 0) await setAppsToAskFirst(tx, botId);
    };
    if (row?.state === 'invited') {
      if (join && shown && row.part !== shown) throw new BrickPeopleError('changed');
      await tx.brickMember.update({ where: { botId_userId: { botId, userId } }, data: answer });
      await markShared();
      return;
    }
    if (row?.state === 'joined' && (await activeMember(botId, userId, tx))) {
      if (join) return;
      // An old card's "Not now" never takes out someone who is in it
      throw new BrickPeopleError('not_found');
    }
    const offer = await teamOffer(tx, botId, userId, row, blocked);
    if (!offer) {
      // Turned down already, and nothing newer to turn down. A newer offer is turned down in its own right, below
      if (!join && row?.state === 'declined') return;
      throw new BrickPeopleError('not_found');
    }
    if (join && shown && shown !== 'uses') throw new BrickPeopleError('changed');
    const through = { part: 'uses', universeId: offer.universeId, invitedById: offer.addedById, invitedAt: offer.createdAt, aiKeyId: null, ...answer };
    await tx.brickMember.upsert({ where: { botId_userId: { botId, userId } }, create: { botId, userId, ...through }, update: through });
    await markShared();
  });
}

/**
 * The universe through which this Brick is offered to this person now, if any. Someone who answered, left, or was taken
 * out with the universe itself is offered it again only when it is shared with a universe of theirs after that; someone a
 * person removed is only ever added back by name.
 */
async function teamOffer(
  db: Db,
  botId: string,
  userId: string,
  row: { state: string; universeId: string | null; endedAt: Date | null } | null,
  blocked: ReadonlySet<string> = new Set(),
): Promise<{ universeId: string; addedById: string | null; createdAt: Date } | null> {
  if (row && (row.state === 'removed' || row.state === 'invited')) return null;
  if (await takenOff(db, botId, userId)) return null;
  const mine = (await universesOf(userId, db)).map((universe) => universe.id);
  if (mine.length === 0) return null;
  const teams = await db.brickTeam.findMany({
    where: { botId, universeId: { in: mine } },
    select: { universeId: true, addedById: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { universeId: 'asc' }],
  });
  const open = !row
    ? teams
    : // Joined but no longer counting (they left the universe they came through): another of theirs may still offer it
      row.state === 'joined'
      ? teams.filter((team) => team.universeId !== row.universeId)
      : teams.filter((team) => !row.endedAt || team.createdAt > row.endedAt);
  // The oldest from someone they have not blocked; a blocked person's only when there is no other
  return open.find((team) => !team.addedById || !blocked.has(team.addedById)) ?? open[0] ?? null;
}

/** Someone who runs it changes another person's part. The holder's own place is only theirs to give up. */
export async function changePart(botId: string, actorId: string, personUuid: string, part: BrickPart): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const brick = await heldBrick(tx, botId);
    if (!runsIt(await actorOn(tx, brick, actorId))) throw new BrickPeopleError('not_allowed');
    const target = await accountByUuid(tx, personUuid);
    if (target.id === brick.ownerId) throw new BrickPeopleError('holder');
    const row = await tx.brickMember.findUnique({ where: { botId_userId: { botId, userId: target.id } }, select: { state: true, part: true } });
    // Only someone asked, or in it now: a part change never brings back someone whose place has lapsed
    if (!row || (row.state !== 'invited' && !(row.state === 'joined' && (await activeMember(botId, target.id, tx))))) throw new BrickPeopleError('not_found');
    if (row.part === 'runs' && part === 'uses') await releaseTeamMember(tx, botId, target.id);
    // Someone who runs it is in it by name: their place no longer hangs on the universe they came in through
    await tx.brickMember.update({ where: { botId_userId: { botId, userId: target.id } }, data: { part, ...(part === 'runs' ? { universeId: null } : {}) } });
  });
}

/**
 * Someone who runs it removes a person, or a person leaves. Access ends at once; what they shared stays, and their own
 * chat stays theirs to read. The holder leaves only through `leaveAsHolder`.
 */
export async function removePerson(botId: string, actorId: string, personUuid: string, now: Date = new Date()): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const brick = await heldBrick(tx, botId);
    const target = await accountByUuid(tx, personUuid);
    const self = target.id === actorId;
    if (!self && !runsIt(await actorOn(tx, brick, actorId))) throw new BrickPeopleError('not_allowed');
    if (target.id === brick.ownerId) throw new BrickPeopleError('holder');
    const row = await tx.brickMember.findUnique({ where: { botId_userId: { botId, userId: target.id } }, select: { state: true } });
    if (!row || (row.state !== 'joined' && row.state !== 'invited')) return;
    await tx.brickMember.update({ where: { botId_userId: { botId, userId: target.id } }, data: { state: self ? 'left' : 'removed', endedAt: now, handOverAt: null } });
    await releaseTeamMember(tx, botId, target.id);
    await forgetMeetings(tx, botId, [target.id]);
  });
}

/**
 * Someone taken out of a Brick keeps no standing from having walked past it: having met it would let them go on writing to it
 * (lib/brick-met.ts). One its holder took off stays taken off.
 */
async function forgetMeetings(tx: Prisma.TransactionClient, botId: string, userIds: string[]): Promise<void> {
  if (userIds.length > 0) await tx.brickMet.deleteMany({ where: { botId, userId: { in: userIds }, revokedAt: null } });
}

/** Someone who runs it stops sharing with everyone in a universe. Those who came in through it are out; the others stay. */
export async function removeTeam(botId: string, actorId: string, universeId: string, now: Date = new Date()): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const brick = await heldBrick(tx, botId);
    if (!runsIt(await actorOn(tx, brick, actorId))) throw new BrickPeopleError('not_allowed');
    await tx.brickTeam.deleteMany({ where: { botId, universeId } });
    const out = await tx.brickMember.findMany({ where: { botId, universeId, state: { in: ['joined', 'invited'] } }, select: { userId: true } });
    await releaseTeamMember(tx, botId, out.map((row) => row.userId));
    await forgetMeetings(tx, botId, out.map((row) => row.userId));
    await tx.brickMember.updateMany({ where: { botId, universeId, state: { in: ['joined', 'invited'] } }, data: { state: 'left', endedAt: now, handOverAt: null } });
  });
}

/**
 * The holder leaves and someone else holds it: the person they name (someone joined), else whoever has run it longest.
 * Someone who only uses it did not take that on when they joined, so they are asked first: the holder stays until they say
 * yes (`answerHandOver`), and `asked` names them. Everything of the leaver's comes off the Brick in the same step as the
 * hand-over, so the next holder never gets an App, a sign-in, a task, a key or a home of theirs. Their own chat and what it
 * remembers about them stay theirs: memory and chats are kept per person, and nobody else reads them.
 */
export async function leaveAsHolder(
  botId: string,
  holderId: string,
  handToUuid?: string | null,
  options: { accepting?: boolean; ask?: boolean } = {},
  now: Date = new Date(),
): Promise<{ asked: string | null }> {
  let asked: string | null = null;
  let handedOn = false;
  await whileKeyMoves(botId, (lockRef) =>
    prisma.$transaction(async (tx) => {
      asked = null;
      handedOn = false;
      // The keys holding this Brick's run are taken before its row, the order a key edit takes them in
      await lockKeysOfRun(botId, tx, lockRef, holderId);
      // The lock a Pick and a new share of its template take, as a delete does
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-template:${botId}`}))`;
      const brick = await heldBrick(tx, botId);
      if (brick.ownerId !== holderId) throw new BrickPeopleError('not_found');
      const successor = await pickSuccessor(tx, botId, handToUuid);
      const successorId = successor.userId;
      if (await tx.brickComputer.findUnique({ where: { botId }, select: { botId: true } })) throw new BrickPeopleError('has_computer');
      if (options.accepting) {
        // The holder may have changed their mind while the question stood
        if (!successor.handOverAt) throw new BrickPeopleError('changed');
      } else if (options.ask || successor.part !== 'runs') {
        // Never handed over at once on a yes that only said "ask them", nor asked on one that said it goes to them now
        if (options.ask === false) throw new BrickPeopleError('changed');
        await tx.brickMember.updateMany({ where: { botId, handOverAt: { not: null } }, data: { handOverAt: null } });
        await tx.brickMember.update({ where: { botId_userId: { botId, userId: successorId } }, data: { handOverAt: now } });
        asked = (await tx.user.findUnique({ where: { id: successorId }, select: { name: true } }))?.name ?? '';
        return;
      }
      const bot = await tx.bot.findUniqueOrThrow({ where: { id: botId }, select: { aiProviderRef: true, behaviorConfig: true, sharedAt: true } });
      if (bot.aiProviderRef !== lockRef) throw new KeyMoved(bot.aiProviderRef);

      // Approvals first, while the Apps they were for are still there to be named
      await endAllApprovals(tx, botId, now);
      await pauseTeamPosts(tx, botId);
      await releaseTeamMember(tx, botId, holderId);
      await tx.botMcpServer.deleteMany({ where: { botId } });
      await tx.spendRule.deleteMany({ where: { botId, createdById: holderId } });
      await forgetKeyForms(tx, botId, holderId);
      await tx.brickItem.updateMany({ where: { botId, ownerId: holderId, state: { not: 'deleted' } }, data: { state: 'deleted', nextDueAt: null, revision: { increment: 1 } } });
      await tx.brickHome.deleteMany({ where: { botId } });
      await tx.brickVisit.deleteMany({ where: { botId } });
      // Who met it is forgotten; who was taken off stays taken off
      await tx.brickMet.deleteMany({ where: { botId, OR: [{ revokedAt: null }, { userId: successorId }] } });
      // If it was the leaver's everyday Brick, they get a new one the next time the game asks
      await tx.defaultBrick.deleteMany({ where: { userId: holderId, botId } });
      const template = await tx.brickTemplate.findUnique({ where: { botId }, select: { id: true } });
      if (template) {
        await tx.brickTemplate.update({ where: { id: template.id }, data: { stoppedAt: now, pickedAt: null, pickedById: null } });
        await reconcileDiscover(tx, { kind: 'brick_template', id: template.id }, { now });
      }

      // It runs on Universe AI from here: the leaver's key is theirs, and so is any key they picked for images
      const config = await dropOthersVisionKey(bot.behaviorConfig, successorId, tx);
      await clearBrickRefusals(botId, tx);
      await tx.brickMember.deleteMany({ where: { botId, userId: successorId } });
      await tx.brickMember.updateMany({ where: { botId, handOverAt: { not: null } }, data: { handOverAt: null } });
      await tx.brickMember.upsert({
        where: { botId_userId: { botId, userId: holderId } },
        create: { botId, userId: holderId, part: 'runs', state: 'left', joinedAt: now, endedAt: now, invitedAt: now },
        update: { part: 'runs', state: 'left', universeId: null, joinedAt: now, endedAt: now },
      });
      await tx.bot.update({
        where: { id: botId },
        data: {
          ownerId: successorId,
          sharedAt: bot.sharedAt ?? now,
          createRequestKey: null,
          createRequestName: null,
          madeByBrickId: null,
          aiProviderRef: UNIVERSE_AI_REF,
          aiModel: null,
          aiAssignmentRev: { increment: 1 },
          ...(config ? { behaviorConfig: config as Prisma.InputJsonValue } : {}),
          updatedById: holderId,
        },
      });
      handedOn = true;
    }),
  );
  if (!handedOn) return { asked };
  // Outside the change and never failing it: the cards that pointed at the leaver's Apps and key are now out of date
  for (const tidy of [() => syncToolSignInNotices(botId), () => clearBotRunsOnNotices(botId)]) {
    await tidy().catch((error: unknown) => Sentry.captureException(error, { tags: { area: 'brick-people' } }));
  }
  return { asked: null };
}

async function pickSuccessor(tx: Prisma.TransactionClient, botId: string, handToUuid?: string | null): Promise<{ userId: string; part: BrickPart; handOverAt: Date | null }> {
  const offerOf = async (userId: string) => (await tx.brickMember.findUnique({ where: { botId_userId: { botId, userId } }, select: { handOverAt: true } }))?.handOverAt ?? null;
  if (handToUuid) {
    const target = await accountByUuid(tx, handToUuid);
    const member = await activeMember(botId, target.id, tx);
    if (!member) throw new BrickPeopleError('unknown_person');
    return { userId: target.id, part: member.part, handOverAt: await offerOf(target.id) };
  }
  const runners = await tx.brickMember.findMany({
    where: { botId, part: 'runs', state: 'joined' },
    select: { userId: true },
    orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
  });
  for (const runner of runners) if (await activeMember(botId, runner.userId, tx)) return { userId: runner.userId, part: 'runs', handOverAt: await offerOf(runner.userId) };
  throw new BrickPeopleError('needs_successor');
}

/** The person the holder asked answers: they take it over, or the holder keeps it. */
export async function answerHandOver(botId: string, userId: string, take: boolean): Promise<void> {
  if (!take) {
    await prisma.$transaction(async (tx) => {
      const brick = await heldBrick(tx, botId);
      // Already theirs: there is nothing left to turn down, and they are told so
      if (brick.ownerId === userId) throw new BrickPeopleError('changed');
      await tx.brickMember.updateMany({ where: { botId, userId, handOverAt: { not: null } }, data: { handOverAt: null } });
    });
    return;
  }
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  if (!bot || bot.roomId !== null || bot.deletedAt !== null || !bot.ownerId) throw new BrickPeopleError('not_found');
  if (bot.ownerId === userId) return;
  if (!(await activeMember(botId, userId))) throw new BrickPeopleError('not_found');
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { uuid: true } });
  await leaveAsHolder(botId, bot.ownerId, user.uuid, { accepting: true });
}

/** The holder stays after all: nobody is being asked to take it over any more. */
export async function keepHolding(botId: string, userId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // The row is held, so a hand-over being taken this moment is either before this (and this says so) or finds no question
    const brick = await heldBrick(tx, botId);
    if (brick.ownerId !== userId) {
      const theirs = await tx.brickMember.findUnique({ where: { botId_userId: { botId, userId } }, select: { state: true } });
      throw new BrickPeopleError(theirs ? 'changed' : 'not_found');
    }
    await tx.brickMember.updateMany({ where: { botId, handOverAt: { not: null } }, data: { handOverAt: null } });
  });
}

export interface PersonView {
  uuid: string;
  name: string | null;
  characterTextures: { id: string; url: string }[];
  part: BrickPart;
  /** The holder: they run it, and only they give that up. */
  holder: boolean;
  you: boolean;
  /** Asked and not yet answered. Only people who run it see who these are. */
  invited: boolean;
  /** The holder asked them to take it over. Only the holder and that person are told. */
  askedToHold: boolean;
}

export interface PeopleView {
  brick: { id: string; name: string; description: string | null; characterTextureId: string | null };
  you: BrickStanding | 'invited';
  people: PersonView[];
  teams: { universeId: string; name: string }[];
  /** The holder leaving must pick who holds it next. */
  needsSuccessor: boolean;
  /** The AI key it runs on is lent somewhere: there, everyone it talks to is answered on it (lib/brick-lend.ts). */
  keyLent: boolean;
  /** What the viewer's own chats with it use, for someone it is shared with; null for its holder and for an invitation. */
  myKey: MemberKeyChoice | null;
}

/**
 * Who is in a Brick, for someone in it or asked to join it (they see who is in it before they accept). Anyone else is told
 * it is not there, a super admin included.
 */
export async function peopleView(botId: string, viewerId: string): Promise<PeopleView> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: {
      id: true,
      name: true,
      description: true,
      characterTextureId: true,
      roomId: true,
      ownerId: true,
      deletedAt: true,
      aiProviderRef: true,
      members: { select: { userId: true, part: true, state: true, universeId: true, joinedAt: true, invitedAt: true, endedAt: true, handOverAt: true } },
      teams: { select: { universeId: true, universe: { select: { name: true } } }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!bot || bot.roomId !== null || bot.deletedAt !== null || !bot.ownerId) throw new BrickPeopleError('not_found');
  const standing = await standingOf(botId, viewerId);
  const mine = bot.members.find((member) => member.userId === viewerId) ?? null;
  const you = standing ?? ((mine?.state === 'invited' && !(await takenOff(prisma, botId, viewerId))) || (await teamOffer(prisma, botId, viewerId, mine)) ? 'invited' : null);
  if (!you) throw new BrickPeopleError('not_found');

  const listed: { userId: string; part: BrickPart; holder: boolean; invited: boolean; askedToHold: boolean }[] = [{ userId: bot.ownerId, part: 'runs', holder: true, invited: false, askedToHold: false }];
  const members = [...bot.members].sort((a, b) => (a.joinedAt ?? a.invitedAt).getTime() - (b.joinedAt ?? b.invitedAt).getTime() || a.userId.localeCompare(b.userId));
  for (const member of members) {
    if (member.userId === bot.ownerId) continue;
    const invited = member.state === 'invited';
    if (invited ? !runsIt(standing) : member.state !== 'joined' || !(await activeMember(botId, member.userId))) continue;
    const askedToHold = !!member.handOverAt && !invited && (standing === 'holder' || member.userId === viewerId);
    listed.push({ userId: member.userId, part: member.part as BrickPart, holder: false, invited, askedToHold });
  }
  const ids = listed.map((one) => one.userId);
  const [users, wokas] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, uuid: true, name: true } }),
    wokaTexturesForMany(ids).catch(() => new Map<string, { id: string; url: string }[]>()),
  ]);
  const byId = new Map(users.map((user) => [user.id, user]));
  const people = listed.flatMap((one) => {
    const user = byId.get(one.userId);
    return user ? [{ uuid: user.uuid, name: user.name, characterTextures: wokas.get(one.userId) ?? [], part: one.part, holder: one.holder, you: one.userId === viewerId, invited: one.invited, askedToHold: one.askedToHold }] : [];
  });
  return {
    brick: { id: bot.id, name: bot.name, description: bot.description, characterTextureId: bot.characterTextureId },
    you,
    people,
    teams: bot.teams.map((team) => ({ universeId: team.universeId, name: team.universe.name })),
    needsSuccessor: !people.some((person) => !person.holder && !person.invited && person.part === 'runs'),
    keyLent: await isKeyLent(bot.aiProviderRef),
    myKey: (you === 'runs' || you === 'uses') && takesMyKey(bot.aiProviderRef) ? await memberKeyChoice(botId, viewerId) : null,
  };
}

/**
 * Someone it is shared with picks what their own chats with it use: an AI key of theirs, or (null) the usual. Never the
 * holder, whose choice is the Brick's own AI setting, and never a key that is not theirs.
 */
export async function setMyKey(botId: string, userId: string, keyId: string | null): Promise<PeopleView> {
  const standing = await standingOf(botId, userId);
  if (standing === 'holder') throw new BrickPeopleError('holder');
  if (!standing) throw new BrickPeopleError('not_found');
  if (keyId !== null) {
    if (!(await prisma.botsAiProvider.findFirst({ where: { providerId: keyId, ownerId: userId }, select: { providerId: true } }))) throw new BrickPeopleError('unknown_key');
    const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { aiProviderRef: true } });
    if (!takesMyKey(bot?.aiProviderRef ?? null)) throw new BrickPeopleError('fixed_provider');
  }
  await prisma.brickMember.update({ where: { botId_userId: { botId, userId } }, data: { aiKeyId: keyId } });
  return peopleView(botId, userId);
}

/** Whether what runs a Brick is a person's own key that is lent to a universe. */
async function isKeyLent(ref: string | null): Promise<boolean> {
  if (!ref) return false;
  return !!(await prisma.aiKeyLend.findFirst({ where: { providerId: ref, provider: { ownerId: { not: null } } }, select: { id: true } }));
}

export interface Candidate {
  uuid: string;
  name: string | null;
  characterTextures: { id: string; url: string }[];
  friend: boolean;
  /** A universe you are both in, for the line under their name. */
  universe: string | null;
}

export const CANDIDATE_LIMIT = 30;
/** With a name to look for, this many are read before the closest matches are picked. */
const NAMED_SCAN = 200;

/** 0: the name is exactly what was asked for; 1: it holds it as whole words; 2: only as part of a word. */
function closeness(name: string | null, query: string): number {
  const have = (name ?? '').trim().toLowerCase();
  const want = query.toLowerCase();
  if (have === want) return 0;
  return ` ${have.split(/\s+/).join(' ')} `.includes(` ${want.split(/\s+/).join(' ')} `) ? 1 : 2;
}

/**
 * Who someone who runs it could add: their friends first, then people in their universes, less those already in it. With
 * `query`, only names that hold it. `universes` are the ones "everyone in" can name. Without a Brick (null), who the person
 * could add to one they are about to make.
 */
export async function candidates(botId: string | null, viewerId: string, query = ''): Promise<{ people: Candidate[]; universes: { universeId: string; name: string }[]; more: boolean }> {
  if (botId !== null && !runsIt(await standingOf(botId, viewerId))) throw new BrickPeopleError('not_allowed');
  // No Brick yet (one about to be made): nobody is in it
  const bot =
    botId === null
      ? { ownerId: viewerId, members: [], teams: [] }
      : await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { ownerId: true, members: { select: { userId: true, state: true } }, teams: { select: { universeId: true } } } });
  // Asked already, or in it now: someone whose place lapsed can be added again
  const inIt = botId === null ? [] : await Promise.all(bot.members.map(async (member) => (member.state === 'invited' || (member.state === 'joined' && (await activeMember(botId, member.userId))) ? member.userId : null)));
  const universes = await universesOf(viewerId);
  const friendRows = await prisma.friendship.findMany({
    where: { OR: [{ user1Id: viewerId }, { user2Id: viewerId }], status: { in: ['accepted', 'blocked'] } },
    select: { user1Id: true, user2Id: true, status: true },
  });
  const other = (row: { user1Id: string; user2Id: string }) => (row.user1Id === viewerId ? row.user2Id : row.user1Id);
  const friends = new Set(friendRows.filter((row) => row.status === 'accepted').map(other));
  const blocked = friendRows.filter((row) => row.status === 'blocked').map(other);
  const taken = [viewerId, ...(bot.ownerId ? [bot.ownerId] : []), ...inIt.filter((id): id is string => id !== null), ...blocked];
  const universeIds = universes.map((universe) => universe.id);
  const named = query.trim();
  const base: Prisma.UserWhereInput = { isGuest: false, ...(named ? { name: { contains: named, mode: 'insensitive' } } : {}) };
  const select = {
    id: true,
    uuid: true,
    name: true,
    universeMemberships: { where: { universeId: { in: universeIds } }, select: { universeId: true } },
    ownedUniverses: { where: { id: { in: universeIds } }, select: { id: true } },
  } satisfies Prisma.UserSelect;
  const order: Prisma.UserOrderByWithRelationInput[] = [{ name: 'asc' }, { id: 'asc' }];
  const take = named ? NAMED_SCAN : CANDIDATE_LIMIT;
  const [fromFriends, fromUniverses] = await Promise.all([
    prisma.user.findMany({ where: { ...base, id: { in: [...friends], notIn: taken } }, select, orderBy: order, take }),
    universeIds.length === 0
      ? Promise.resolve([])
      : prisma.user.findMany({
          where: { ...base, id: { notIn: [...taken, ...friends] }, OR: [{ universeMemberships: { some: { universeId: { in: universeIds } } } }, { ownedUniverses: { some: { id: { in: universeIds } } } }] },
          select,
          orderBy: order,
          take,
        }),
  ]);
  const all = [...fromFriends, ...fromUniverses];
  // The closest names first, so a full list never leaves out the person asked for while showing looser matches
  if (named) all.sort((a, b) => closeness(a.name, named) - closeness(b.name, named));
  const found = all.slice(0, CANDIDATE_LIMIT);
  const more = !!named && (all.slice(CANDIDATE_LIMIT).some((user) => closeness(user.name, named) < 2) || fromFriends.length === NAMED_SCAN || fromUniverses.length === NAMED_SCAN);
  const wokas = await wokaTexturesForMany(found.map((user) => user.id)).catch(() => new Map<string, { id: string; url: string }[]>());
  const nameOf = new Map(universes.map((universe) => [universe.id, universe.name]));
  const shared = new Set(bot.teams.map((team) => team.universeId));
  return {
    people: found.map((user) => ({
      uuid: user.uuid,
      name: user.name,
      characterTextures: wokas.get(user.id) ?? [],
      friend: friends.has(user.id),
      universe: nameOf.get(user.universeMemberships[0]?.universeId ?? user.ownedUniverses[0]?.id ?? '') ?? null,
    })),
    universes: universes.filter((universe) => !shared.has(universe.id)).map((universe) => ({ universeId: universe.id, name: universe.name })),
    more,
  };
}

/** A Brick shared with this person that they are in, as their Bricks page shows it. */
export interface SharedBrickCard {
  id: string;
  name: string;
  description: string | null;
  characterTextureId: string | null;
  enabled: boolean;
  isDefault: false;
  hello: string | null;
  createdAt: string;
  part: BrickPart;
  /** The holder, the person it came from. */
  holderName: string | null;
  /** How many people are in it, its holder included. */
  people: number;
}

/** A Brick this person is asked to join, with who is in it, so they see that before they answer. */
export interface BrickInviteCard {
  id: string;
  name: string;
  description: string | null;
  characterTextureId: string | null;
  part: BrickPart;
  invitedBy: string | null;
  /** The names of the others in it. */
  with: string[];
  /** Offered to everyone in this universe, rather than to them by name. */
  universe: string | null;
  /** They are in it, and the person leaving asks them to take it over. */
  handOver: boolean;
  /** The AI key it runs on is lent somewhere, so their chats there would use it. */
  keyLent: boolean;
}

/** A Brick this person was in and no longer is: their chat with it stays theirs to read, under its name and look. */
export interface FormerBrickCard {
  id: string;
  name: string;
  characterTextureId: string | null;
}

export interface SharedWithMe {
  former: FormerBrickCard[];
  shared: SharedBrickCard[];
  invites: BrickInviteCard[];
  /** How many people are in each of the person's own Bricks that is shared, by Brick id. */
  ownShared: Record<string, number>;
}

async function peopleCount(botId: string): Promise<number> {
  const rows = await prisma.brickMember.findMany({ where: { botId, state: 'joined' }, select: { userId: true } });
  let count = 1;
  for (const row of rows) if (await activeMember(botId, row.userId)) count++;
  return count;
}

/** Who this person has blocked: the People list Block, or the everyday one from a card or a chat. */
async function blockedBy(userId: string): Promise<Set<string>> {
  const [everyday, listed] = await Promise.all([
    prisma.playerBlock.findMany({ where: { blockerId: userId }, select: { blockedId: true } }),
    prisma.friendship.findMany({ where: { status: 'blocked', requestedById: userId }, select: { user1Id: true, user2Id: true } }),
  ]);
  return new Set([...everyday.map((row) => row.blockedId), ...listed.map((row) => (row.user1Id === userId ? row.user2Id : row.user1Id))]);
}

/** The Bricks others share with this person, the invitations waiting for them, and how shared their own Bricks are. */
export async function sharedWithMe(userId: string): Promise<SharedWithMe> {
  const universes = await universesOf(userId);
  const universeName = new Map(universes.map((universe) => [universe.id, universe.name]));
  const alive = { roomId: null, deletedAt: null } satisfies Prisma.BotWhereInput;
  const select = {
    id: true,
    name: true,
    description: true,
    characterTextureId: true,
    enabled: true,
    hello: true,
    createdAt: true,
    ownerId: true,
    aiProviderRef: true,
    owner: { select: { name: true } },
  } satisfies Prisma.BotSelect;

  const [rows, offered, own] = await Promise.all([
    prisma.brickMember.findMany({
      where: { userId, OR: [{ state: { in: ['invited', 'joined'] } }, { joinedAt: { not: null } }], bot: alive },
      select: { part: true, state: true, universeId: true, joinedAt: true, handOverAt: true, invitedById: true, invitedBy: { select: { name: true } }, bot: { select } },
      orderBy: [{ invitedAt: 'asc' }, { botId: 'asc' }],
    }),
    universes.length === 0
      ? Promise.resolve([])
      : prisma.brickTeam.findMany({
          where: { universeId: { in: universes.map((universe) => universe.id) }, bot: { ...alive, NOT: { ownerId: userId } } },
          select: { botId: true, universeId: true, addedById: true, addedBy: { select: { name: true } }, bot: { select } },
          orderBy: [{ createdAt: 'asc' }, { botId: 'asc' }],
        }),
    prisma.bot.findMany({
      where: { ...alive, ownerId: userId, OR: [{ members: { some: { state: 'joined' } } }, { teams: { some: {} } }] },
      select: { id: true },
    }),
  ]);

  // Someone they blocked (either Block) puts no invitation in front of them. Nobody is told: it looks sent, as a friend
  // request does, and shows again once the Block is lifted
  const blocked = await blockedBy(userId);

  const result: SharedWithMe = { shared: [], invites: [], ownShared: {}, former: [] };
  const seen = new Set<string>();
  const others = async (botId: string, ownerId: string): Promise<string[]> => {
    const members = await prisma.brickMember.findMany({ where: { botId, state: 'joined' }, select: { userId: true, user: { select: { name: true } } }, orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }] });
    const names: string[] = [];
    const holder = await prisma.user.findUnique({ where: { id: ownerId }, select: { name: true } });
    if (holder?.name) names.push(holder.name);
    for (const member of members) if (member.user.name && member.userId !== userId && (await activeMember(botId, member.userId))) names.push(member.user.name);
    return names;
  };
  const card = (bot: (typeof rows)[number]['bot']) => ({ id: bot.id, name: bot.name, description: bot.description, characterTextureId: bot.characterTextureId });

  for (const row of rows) {
    if (row.bot.ownerId === userId) continue;
    const active = row.state === 'joined' && !!(await activeMember(row.bot.id, userId));
    // Was in it and is not now: the old chat stays theirs to read, also while they are asked back
    if (row.joinedAt && !active) result.former.push({ id: row.bot.id, name: row.bot.name, characterTextureId: row.bot.characterTextureId });
    if (active) {
      seen.add(row.bot.id);
      result.shared.push({
        ...card(row.bot),
        enabled: row.bot.enabled,
        isDefault: false,
        hello: row.bot.hello,
        createdAt: row.bot.createdAt.toISOString(),
        part: row.part as BrickPart,
        holderName: row.bot.owner?.name ?? null,
        people: await peopleCount(row.bot.id),
      });
      if (row.handOverAt) {
        result.invites.push({ ...card(row.bot), part: 'runs', invitedBy: row.bot.owner?.name ?? null, with: await others(row.bot.id, row.bot.ownerId!), universe: null, handOver: true, keyLent: await isKeyLent(row.bot.aiProviderRef) });
      }
    } else if (row.state === 'invited' && !(row.invitedById && blocked.has(row.invitedById)) && !(await takenOff(prisma, row.bot.id, userId))) {
      seen.add(row.bot.id);
      result.invites.push({ ...card(row.bot), part: row.part as BrickPart, invitedBy: row.invitedBy?.name ?? null, with: await others(row.bot.id, row.bot.ownerId!), universe: null, handOver: false, keyLent: await isKeyLent(row.bot.aiProviderRef) });
    }
  }
  for (const team of offered) {
    if (seen.has(team.botId)) continue;
    const row = await prisma.brickMember.findUnique({ where: { botId_userId: { botId: team.botId, userId } }, select: { state: true, universeId: true, endedAt: true } });
    const offer = await teamOffer(prisma, team.botId, userId, row, blocked);
    if (!offer || (offer.addedById && blocked.has(offer.addedById))) continue;
    seen.add(team.botId);
    // Who asked and through which universe are read from the same offer: a Brick can be offered through several
    const from = offered.find((one) => one.botId === team.botId && one.universeId === offer.universeId);
    result.invites.push({ ...card(team.bot), part: 'uses', invitedBy: from?.addedBy?.name ?? null, with: await others(team.botId, team.bot.ownerId!), universe: universeName.get(offer.universeId) ?? null, handOver: false, keyLent: await isKeyLent(team.bot.aiProviderRef) });
  }
  for (const bot of own) result.ownShared[bot.id] = await peopleCount(bot.id);
  return result;
}

/**
 * The person leaves. The holder hands it on on the way out (`leaveAsHolder`); anyone else is simply out. `asHolder` is
 * what the card they said yes to took them for: a leave that would mean something else by now is refused.
 */
export async function leaveBrick(botId: string, userId: string, handTo?: string | null, asHolder?: boolean, ask?: boolean): Promise<{ asked: string | null }> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  const holds = !!bot && ownsBrick(bot, userId);
  if (asHolder !== undefined && asHolder !== holds) throw new BrickPeopleError('changed');
  if (holds) return leaveAsHolder(botId, userId, handTo, { ask });
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { uuid: true } });
  if (!user) throw new BrickPeopleError('not_found');
  await removePerson(botId, userId, user.uuid);
  return { asked: null };
}

/** What everyone who runs a Brick can change about it; what it runs on, its switch, its companion and how it moves stay its holder's. */
export interface SharedSettings {
  name?: string;
  description?: string | null;
  chatInstructions?: string | null;
  characterTextureId?: string;
  /** Stands for the instructions the person was shown as the ones being replaced (`asSeen`): refused when they are not those any more. */
  instructionsSeen?: string;
}

export interface BrickSettings {
  id: string;
  name: string;
  description: string | null;
  chatInstructions: string | null;
  characterTextureId: string | null;
}

const SETTINGS = { id: true, name: true, description: true, chatInstructions: true, characterTextureId: true } satisfies Prisma.BotSelect;

/** What someone who runs it reads to change it. Anyone else is told it is not there. */
export async function readSettings(botId: string, userId: string): Promise<BrickSettings> {
  if (!runsIt(await standingOf(botId, userId))) throw new BrickPeopleError('not_found');
  return prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: SETTINGS });
}

/** Instructions as one short value, line ends and outer space aside. The bot server works out the same of what it read. */
const asSeen = (instructions: string | null): string => createHash('sha256').update((instructions ?? '').replace(/\r\n/g, '\n').trim()).digest('hex');

export { INSTRUCTIONS_MAX };

/** Whether saving `next` over `current` would write longer instructions than a Brick takes. Saving back what is there already is fine. */
export function instructionsTooLong(next: string | null | undefined, current: string | null): boolean {
  const words = next?.trim() ?? '';
  return words.length > INSTRUCTIONS_MAX && asSeen(words) !== asSeen(current);
}

/** What to write beside new instructions so the others in the Brick are told; nothing when they are what was there. */
export function instructionsChange(next: string | null | undefined, current: string | null, actorId: string) {
  if (next === undefined || asSeen(next) === asSeen(current)) return {};
  return { instructionsChangedAt: new Date(), instructionsChangedById: actorId };
}

const clip = (text: string | null) => {
  const words = text?.trim() || 'nothing';
  return words.length > 440 ? `${words.slice(0, 440)}…` : words;
};

/** Tells whoever holds the Brick that someone else changed what it is told to do, with what was there and what is there now. */
async function tellHolder(botId: string, holderId: string, actorId: string, name: string, before: string | null, after: string | null, at: Date) {
  const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
  await addNotice({
    userId: holderId,
    kind: 'brick-instructions',
    dedupeKey: `brick-instructions:${botId}:${at.toISOString()}`,
    title: `${actor?.name || 'Someone'} changed what ${name} is told to do`,
    body: `Was: ${clip(before)}\n\nNow: ${clip(after)}`,
  });
}

/**
 * The line a Brick says once to someone in it, when someone else changed its instructions since they joined or were last told.
 * `at` is what to hand back once it was said (`instructionsTold`).
 */
export async function instructionsNote(botId: string, userId: string): Promise<{ line: string; at: string } | null> {
  const member = await prisma.brickMember.findUnique({
    where: { botId_userId: { botId, userId } },
    select: { joinedAt: true, instructionsToldAt: true, bot: { select: { instructionsChangedAt: true, instructionsChangedById: true } } },
  });
  const at = member?.bot.instructionsChangedAt;
  const by = member?.bot.instructionsChangedById;
  if (!at || by === userId || !member.joinedAt || at <= member.joinedAt || (member.instructionsToldAt && at <= member.instructionsToldAt)) return null;
  const changer = by ? await prisma.user.findUnique({ where: { id: by }, select: { name: true } }) : null;
  return { line: `${changer?.name || 'Someone'} changed my instructions since we last talked.`, at: at.toISOString() };
}

/** The line was said to them. */
export async function instructionsTold(botId: string, userId: string, at: Date): Promise<void> {
  await prisma.brickMember.updateMany({ where: { botId, userId }, data: { instructionsToldAt: at } });
}

export async function changeSettings(botId: string, userId: string, change: SharedSettings): Promise<BrickSettings> {
  const done = await prisma.$transaction(async (tx) => {
    const brick = await heldBrick(tx, botId);
    if (!runsIt(await actorOn(tx, brick, userId))) throw new BrickPeopleError('not_allowed');
    const before = await tx.bot.findUniqueOrThrow({ where: { id: botId }, select: { chatInstructions: true } });
    if (change.chatInstructions !== undefined && change.instructionsSeen !== undefined && asSeen(before.chatInstructions) !== change.instructionsSeen) {
      throw new BrickPeopleError('changed');
    }
    if (instructionsTooLong(change.chatInstructions, before.chatInstructions)) throw new BrickPeopleError('too_long');
    const marked = instructionsChange(change.chatInstructions, before.chatInstructions, userId);
    const saved = await tx.bot.update({
      where: { id: botId },
      data: {
        ...marked,
        ...(change.name !== undefined ? { name: change.name } : {}),
        ...(change.description !== undefined ? { description: change.description?.trim() || null } : {}),
        ...(change.chatInstructions !== undefined ? { chatInstructions: change.chatInstructions?.trim() || null } : {}),
        ...(change.characterTextureId !== undefined ? { characterTextureId: change.characterTextureId } : {}),
        updatedById: userId,
      },
      select: SETTINGS,
    });
    return { saved, holderId: brick.ownerId, before: before.chatInstructions, at: marked.instructionsChangedAt };
  });
  // Told after the save: a notice that fails never undoes what was saved
  if (done.at && done.holderId !== userId) {
    await tellHolder(botId, done.holderId, userId, done.saved.name, done.before, done.saved.chatInstructions, done.at).catch((error: unknown) =>
      console.error('Error telling a holder their Brick’s instructions changed:', error instanceof Error ? error.message : 'unknown'));
  }
  return done.saved;
}

/**
 * The first time someone else is in a Brick, its holder's Apps are set to ask before they change or send anything: the
 * people who run it write what it is told to be like, and that is what it follows in the holder's own chat too, where the
 * holder's Apps are. It is the holder's ordinary App setting, written once: they see it on each App and can set it back,
 * and nothing in the code holds it there.
 */
async function setAppsToAskFirst(tx: Prisma.TransactionClient, botId: string): Promise<void> {
  const grants = (await tx.botMcpServer.findMany({ where: { botId }, select: { id: true } })).map((grant) => grant.id);
  if (grants.length === 0) return;
  await tx.botMcpServer.updateMany({ where: { id: { in: grants }, changeSetting: 'rightAway' }, data: { changeSetting: 'asksFirst' } });
  await tx.botMcpServer.updateMany({ where: { id: { in: grants }, deleteSendSetting: 'rightAway' }, data: { deleteSendSetting: 'asksFirst' } });
  // A choice made for one action says more than its heading's, so it is set the same way
  await tx.botMcpTool.updateMany({
    where: { serverId: { in: grants }, setting: 'rightAway', OR: [{ heading: null }, { heading: { in: ['changesThings', 'deletesOrSends'] } }] },
    data: { setting: 'asksFirst' },
  });
  // The bot server reads a grant again when its number moves
  await tx.botMcpServer.updateMany({ where: { id: { in: grants } }, data: { policyRevision: { increment: 1 } } });
}
