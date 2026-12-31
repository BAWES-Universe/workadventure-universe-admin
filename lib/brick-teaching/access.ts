import type { Prisma } from '@prisma/client';
import { ASK_LIMIT, WEEK, askAbout, fold, match, original, plainQuestion, repeats, skillName, type Topic } from './rules';

export type Db = Prisma.TransactionClient;
const live = { enabled: true, deletedAt: null, roomId: null, owner: { isGuest: false } } as const;
const publicName = { id: true, name: true, ownerId: true, owner: { select: { name: true } } } as const;

export async function brick(db: Db, id: string) {
  const row = await db.bot.findFirst({ where: { id, ...live }, select: publicName });
  return row && row.ownerId && row.owner ? { id, name: row.name, ownerId: row.ownerId, person: row.owner.name ?? '' } : null;
}

export type Brick = NonNullable<Awaited<ReturnType<typeof brick>>>;

export async function lock(db: Db, key: string) {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

// PR 1 owns these tables, while this PR is stacked on Skills. Never guess someone's choice if the dependency is unavailable.
export async function allowsTeaching(db: Db, id: string) {
  const rows = await db.$queryRaw<{ visibility: string }[]>`SELECT visibility FROM brick_page_settings WHERE bot_id = ${id}`;
  return !rows.length || rows[0].visibility === 'visible' || rows[0].visibility === 'friends';
}

export async function canMeet(db: Db, learner: Brick, teacher: Brick, sending = false) {
  const [a, b] = [learner.ownerId, teacher.ownerId].sort();
  if (a === b) return false;
  // Same pair lock as applyFriendAction. A withdrawal which got there first wins.
  if (sending) await lock(db, `friends:${a}:${b}`);
  if (!(await db.friendship.findFirst({ where: { user1Id: a, user2Id: b, status: 'accepted' }, select: { id: true } }))) return false;
  if (await db.playerBlock.findFirst({ where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] } })) return false;
  return await allowsTeaching(db, learner.id) && await allowsTeaching(db, teacher.id);
}

export async function muted(db: Db, userId: string) {
  return !!(await db.brickTeachingMute.findUnique({ where: { userId } }));
}

export async function atLimit(db: Db, personId: string, now: Date) {
  const count = await db.brickTeachingInvite.count({ where: { personId, askedAt: { gt: new Date(now.getTime() - WEEK) } } });
  return count >= ASK_LIMIT;
}

/** Only labels, never chat text, file contents or a model summary. Fail closed on a missing dependency.
 * The owner approves the question after this check. Run it again before an invite is delivered.
 */
export async function checkedQuestion(db: Db, ownerId: string, topic: Topic, lang: 'en' | 'ar', proposed?: string) {
  const fallback = askAbout(topic, lang);
  if (!proposed || proposed === fallback || !plainQuestion(proposed, lang)) return fallback;
  if (topic !== 'custom' && !match(topic, { title: proposed, description: '' })) return fallback;
  const [friends, works, versions, files, results, shared] = await Promise.all([
    db.friendship.findMany({
      where: { status: 'accepted', OR: [{ user1Id: ownerId }, { user2Id: ownerId }] },
      select: { user1: { select: { name: true } }, user2: { select: { name: true } } },
    }),
    db.artifact.findMany({ where: { ownerId }, select: { title: true, publishedTitle: true } }),
    db.artifactVersion.findMany({ where: { artifact: { ownerId }, title: { not: null } }, select: { title: true } }),
    db.botFile.findMany({ where: { ownerId }, select: { name: true } }),
    db.computerJobFile.findMany({ where: { ownerId }, select: { name: true } }),
    db.nearbySharedItem.findMany({ where: { userId: ownerId, kind: 'file' }, select: { name: true } }),
  ]);
  for (const pair of friends) {
    for (const name of [pair.user1.name, pair.user2.name]) {
      if (name && fold(name).split(' ').some(part => repeats(proposed, part))) return fallback;
    }
  }
  if (works.some(w => repeats(proposed, w.title) || repeats(proposed, w.publishedTitle ?? '')) ||
      versions.some(v => repeats(proposed, v.title ?? ''))) return fallback;
  for (const file of [...files, ...results, ...shared]) {
    if (repeats(proposed, file.name) || repeats(proposed, file.name.replace(/\.[^.]+$/, ''))) return fallback;
  }
  return proposed;
}

export async function alreadyKnows(db: Db, botId: string, topic: Topic, question: string) {
  const rows = await db.brickSkill.findMany({ where: { botId, status: 'added' }, select: { name: true, title: true, description: true } });
  return rows.some(row => row.name === skillName(topic, question) || match(topic, row, question) > 0);
}

/** Rank entirely on the server. Do not fetch files until the candidate's title or description fits. */
export async function shortlist(db: Db, learner: Brick, topic: Topic, question: string, now: Date, slots: number) {
  const user = learner.ownerId;
  const friends = await db.friendship.findMany({
    where: { OR: [{ user1Id: user }, { user2Id: user }], status: 'accepted' },
    select: { user1Id: true, user2Id: true },
  });
  const ids = friends.map(f => f.user1Id === user ? f.user2Id : f.user1Id);
  const skills = await db.brickSkill.findMany({
    where: { source: 'taught', status: 'added', programs: 0, on: true, origin: null, bot: { ...live, ownerId: { in: ids } } },
    select: { id: true, botId: true, title: true, description: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  const ranked = skills.map(skill => ({ skill, score: match(topic, skill, question) })).filter(c => c.score > 0).sort((a, b) => b.score - a.score);
  const choices = [];
  const chosen = new Set<string>();
  for (const { skill } of ranked) {
    const teacher = await brick(db, skill.botId);
    if (!teacher || chosen.has(teacher.ownerId) || !await canMeet(db, learner, teacher)) continue;
    if (await muted(db, teacher.ownerId) || await atLimit(db, teacher.ownerId, now)) continue;
    const row = await db.brickSkill.findUnique({ where: { id: skill.id } });
    if (!row || !original(row)) continue;
    choices.push({ teacherId: teacher.id, personId: teacher.ownerId, skillId: skill.id });
    chosen.add(teacher.ownerId);
    if (chosen.size === slots) break;
  }
  return choices;
}

/** The owner's own credit card, at the time it is read. Never return a count or a name to a different person. */
export async function credit(db: Db, teacher: Brick, id: string) {
  const [counts] = await db.$queryRaw<{ brick: number; person: number; credited: boolean }[]>`
    SELECT count(*) FILTER (WHERE b.id = ${teacher.id})::int AS brick,
           count(*)::int AS person, bool_or(h.id = ${id}) AS credited
    FROM brick_help h
    JOIN bots b ON b.id = h.bot_id
    JOIN users g ON g.id = h.giver_id AND NOT g.is_guest
    LEFT JOIN bots l ON l.id = h.learner_id
    WHERE b.owner_id = ${teacher.ownerId} AND b.deleted_at IS NULL AND b.enabled AND b.room_id IS NULL
      AND g.id <> b.owner_id AND h.thanked_at IS NOT NULL AND h.revoked_at IS NULL
      AND (h.kind <> 'skill' OR (l.owner_id = g.id AND l.deleted_at IS NULL AND l.enabled AND l.room_id IS NULL))
      AND NOT EXISTS (SELECT 1 FROM player_blocks p WHERE
        (p.blocker_id = b.owner_id AND p.blocked_id = g.id) OR (p.blocker_id = g.id AND p.blocked_id = b.owner_id))
      AND NOT EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'blocked' AND
        ((f.user1_id = g.id AND f.user2_id = b.owner_id) OR (f.user1_id = b.owner_id AND f.user2_id = g.id)))`;
  return counts;
}
