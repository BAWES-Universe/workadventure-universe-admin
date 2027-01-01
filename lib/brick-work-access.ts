import { Prisma } from '@prisma/client';
import { getServerLimitsOrThrow } from '@/lib/bot-limits';

type Tx = Prisma.TransactionClient;
type WorkOwner = { id: string; uuid: string; matrixUserId: string };
type Target = { id: string } | { name: string };
type Limits = Awaited<ReturnType<typeof getServerLimitsOrThrow>>;

// The DM bridge hands us the uuid Orbit matched to the Matrix sender. Never
// reinterpret that uuid as an email, database id, visitor or creator. As in
// checkBotAccess, even a guest also claiming this chat id makes it ambiguous.
async function signedOwner(tx: Tx, match: Prisma.Sql, held = Prisma.sql`FOR SHARE OF u`) {
  const [owner] = await tx.$queryRaw<WorkOwner[]>(Prisma.sql`
    SELECT u.id, u.uuid, u.matrix_chat_id AS "matrixUserId"
      FROM users u WHERE ${match} AND NOT u.is_guest
       AND u.matrix_chat_id ~ '^@[^[:space:]:]+:[^[:space:]]+$'
       AND NOT EXISTS (SELECT FROM users other WHERE other.id <> u.id AND other.matrix_chat_id = u.matrix_chat_id)
     ${held}`);
  return owner ?? null;
}

export function workOwner(tx: Tx, userId: string): Promise<WorkOwner | null> {
  return signedOwner(tx, Prisma.sql`u.uuid = ${userId}`);
}

// The room-bot privateBot flag does not control a personal Brick. The default
// Brick is private until other people can reach it (bot-access.ts). Sharing
// a template creates independent copies and never opens this Brick's DM. A Brick
// shared with a team (lib/brick-members.ts) is one others can reach: its team
// writes its instructions, so it never passes work to or from the holder's others.
//
// `read` answers for a screen that only shows jobs: it takes no lock, and the
// caller reads the limits once for the whole list. Never use it to permit work.
async function eligible(tx: Tx, ownerId: string, fromId: string, target?: Target, read?: Limits) {
  const held = (lock: Prisma.Sql) => (read ? Prisma.empty : lock);
  if (!(await signedOwner(tx, Prisma.sql`u.id = ${ownerId}`, held(Prisma.sql`FOR SHARE OF u`)))) return null;
  const match = !target ? Prisma.sql`false` : 'id' in target ? Prisma.sql`id = ${target.id}` : Prisma.sql`name = ${target.name}`;

  // Lock both ends in id order, even when two asks point in opposite
  // directions. Placing, visiting or deleting a Brick takes this lock too.
  // Resolve the exact name before filtering out disabled or shared peers so
  // a duplicate name can never silently direct the job to a different Brick.
  const rows = await tx.$queryRaw<{ id: string; name: string; enabled: boolean; matched: boolean }[]>(Prisma.sql`
    SELECT id, name, enabled, (${match}) AS matched FROM bots
     WHERE owner_id = ${ownerId} AND room_id IS NULL AND deleted_at IS NULL
       AND (id = ${fromId} OR ${match})
     ORDER BY id ${held(Prisma.sql`FOR UPDATE`)}`);
  const starter = rows.find(row => row.id === fromId);
  if (!starter?.enabled) return null;
  const peers = rows.filter(row => row.matched);
  if (target && (peers.length !== 1 || !peers[0].enabled || peers[0].id === fromId)) return null;

  // Use the same expiry rules as liveVisit and standingMeeting, including
  // lasting DMs after a visit. A limits read failure must abort the check.
  // The bot locks fence new FK rows. Hold existing visits and meetings too,
  // including revoked rows that the owner could restore while work starts.
  const ids = Prisma.join(rows.map(row => row.id));
  const { bricks } = read ?? await getServerLimitsOrThrow(tx);
  const now = Date.now();
  const visiting = new Date(now - bricks.visitEndsMinutes * 60_000);
  const met = new Date(now - bricks.metExpiresDays * 86_400_000);
  const [access] = await tx.$queryRaw<{ shared: boolean }[]>(Prisma.sql`
    WITH visits AS MATERIALIZED (
      SELECT seen_at FROM brick_visits WHERE bot_id IN (${ids}) ${held(Prisma.sql`FOR SHARE`)}
    ), meetings AS MATERIALIZED (
      SELECT revoked_at, dm_at, last_met_at FROM brick_met WHERE bot_id IN (${ids}) ${held(Prisma.sql`FOR SHARE`)}
    ), members AS MATERIALIZED (
      SELECT state FROM brick_members WHERE bot_id IN (${ids}) ${held(Prisma.sql`FOR SHARE`)}
    ), teams AS MATERIALIZED (
      SELECT bot_id FROM brick_teams WHERE bot_id IN (${ids}) ${held(Prisma.sql`FOR SHARE`)}
    )
    SELECT EXISTS (SELECT FROM brick_homes WHERE bot_id IN (${ids}))
        OR EXISTS (SELECT FROM members WHERE state = 'joined')
        OR EXISTS (SELECT FROM teams)
        OR EXISTS (SELECT FROM visits WHERE seen_at >= ${visiting})
        OR EXISTS (SELECT FROM meetings WHERE revoked_at IS NULL
                    AND (dm_at IS NOT NULL OR last_met_at >= ${met})) AS shared`);
  if (access?.shared !== false) return null;
  return target ? peers[0] : starter;
}

export async function privatePeers(tx: Tx, ownerId: string, fromId: string, target: Target, read?: Limits) {
  const peer = await eligible(tx, ownerId, fromId, target, read);
  return peer ? { fromId, toId: peer.id, toName: peer.name } : null;
}

/** A reason for ending can still go to the original owner if only the helper lost access. */
export async function privateStarter(tx: Tx, ownerId: string, fromId: string): Promise<boolean> {
  return (await eligible(tx, ownerId, fromId)) !== null;
}
