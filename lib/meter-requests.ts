import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * A member's "Ask for more" (game #1999). It is only a request: it is not a debt and not a grant, and nothing is charged for
 * asking. One is open for a person at a time, so a second tap (or a second device) finds the first. Giving extra usage answers
 * it. Nothing the person said is kept, only that they asked and when.
 */

/**
 * What a person can ask for more of: computer time, Instant Apps credit, Universe AI replies, Drive space, or the replies goals and
 * tasks may use (`tasks`: chat still has room then, so a chat reply must not close this ask as it closes one for `replies`).
 */
export type AskedFor = 'computer' | 'apps' | 'replies' | 'storage' | 'tasks';

export interface OpenRequest {
  id: string;
  personId: string;
  what: string;
  createdAt: Date;
  askedByBrickId?: string | null;
}

export class BrickAskDenied extends Error {}

/** Where an ask was made, so an answer of "no" is said in that chat and names a time in their own time zone. Either may be unknown. */
export interface AskedFrom {
  chatBotId?: string;
  timeZone?: string;
}

/** Asks for more. Returns the open request and whether this call made it (a second ask while one waits makes nothing new). */
export async function askForMore(personId: string, now: Date = new Date(), what: AskedFor = 'computer', viaBrickId: string | null = null, from: AskedFrom = {}): Promise<{ request: OpenRequest; created: boolean }> {
  // One request is open per person. Asks from the same person take turns (a lock held for the length of this one write), so two
  // taps at the same moment make one request on any database, also one built from the schema alone, where the partial unique
  // index (made by the migration) does not exist. If an admin answers the open one between the insert finding it and our read of
  // it, the next round simply asks again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await prisma.$transaction(async (tx) => {
      if (viaBrickId !== null) {
        // A transfer, switch-off or deletion between reading usage and writing the ask cannot act for a former owner.
        const owner = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT b.id FROM bots b JOIN users u ON u.id = b.owner_id
          WHERE b.id = ${viaBrickId} AND b.owner_id = ${personId} AND b.room_id IS NULL
            AND b.enabled AND b.deleted_at IS NULL AND NOT u.is_guest
          FOR SHARE OF b, u`);
        if (!owner.length) throw new BrickAskDenied();
      }
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`meter_request:${personId}:${what}`}))`);
      const made = await tx.$queryRaw<{ id: string; person_id: string; what: string; created_at: Date }[]>(Prisma.sql`
        INSERT INTO "meter_requests" ("id", "person_id", "what", "created_at", "asked_by_brick_id", "chat_bot_id", "time_zone")
        SELECT ${randomUUID()}::text, ${personId}::text, ${what}::text, ${now}::timestamp, ${viaBrickId}::text, ${from.chatBotId ?? null}::text, ${from.timeZone ?? null}::text
        WHERE NOT EXISTS (SELECT 1 FROM "meter_requests" WHERE "person_id" = ${personId} AND "what" = ${what} AND "answered_at" IS NULL)
        ON CONFLICT DO NOTHING
        RETURNING "id", "person_id", "what", "created_at"`);
      if (made[0]) return { request: { id: made[0].id, personId: made[0].person_id, what: made[0].what, createdAt: made[0].created_at }, created: true };
      const open = await tx.meterRequest.findFirst({ where: { personId, what, answeredAt: null } });
      // The latest chat they asked in is the one the answer goes to
      if (open && (from.chatBotId || from.timeZone)) await tx.meterRequest.update({ where: { id: open.id }, data: from });
      return open ? { request: { id: open.id, personId: open.personId, what: open.what, createdAt: open.createdAt }, created: false } : null;
    });
    if (result) return result;
  }
  throw new Error('Could not record the ask for more');
}

/** The lock an ask holds until it is saved. A grant takes it before it reads the clock, so it never skips an ask that was saved meanwhile. */
export const lockRequests = (tx: Prisma.TransactionClient, personId: string, what: AskedFor) => tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`meter_request:${personId}:${what}`}))`);

/** The request a person has open, if any. */
export async function openRequestFor(personId: string, what?: AskedFor, db: Pick<typeof prisma, 'meterRequest'> = prisma): Promise<OpenRequest | null> {
  const open = await db.meterRequest.findFirst({ where: { personId, answeredAt: null, ...(what ? { what } : {}) }, orderBy: { createdAt: 'desc' } });
  return open ? { id: open.id, personId: open.personId, what: open.what, createdAt: open.createdAt, askedByBrickId: open.askedByBrickId } : null;
}

/** Everyone waiting, each with the ask they have waited on longest, oldest first. All of them: a page's counts and search are over everyone. */
export async function everyoneWaiting(): Promise<{ personId: string; what: string; createdAt: Date }[]> {
  return prisma.meterRequest.findMany({ where: { answeredAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], distinct: ['personId'], select: { personId: true, what: true, createdAt: true } });
}

/** The longest waiting, oldest first. */
export async function openRequests(): Promise<OpenRequest[]> {
  const rows = await prisma.meterRequest.findMany({ where: { answeredAt: null }, orderBy: { createdAt: 'asc' }, take: 200 });
  return rows.map((row) => ({ id: row.id, personId: row.personId, what: row.what, createdAt: row.createdAt }));
}

/**
 * The team answered these asks: what their people had written back about them no longer waits. Only the asks this answer closed
 * (`by`: its grant keys, or the one ask said "no" to), never an older one that closed by itself, as when replies return: nobody read
 * what was written on that. A note written after the answer, or still being saved while it was given, goes on waiting.
 */
export async function closeAnsweredAskNotes(personIds: readonly string[], by: { grantKeys: readonly string[] } | { askId: string }, within: Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>): Promise<void> {
  if (personIds.length === 0 || ('grantKeys' in by && by.grantKeys.length === 0)) return;
  const answered = 'askId' in by ? Prisma.sql`m.id = ${by.askId}` : Prisma.sql`m.grant_key = ANY(${[...by.grantKeys]}::text[])`;
  const theirs = Prisma.sql`a.person_id = ANY(${[...personIds]}::text[]) AND a.waiting_since IS NOT NULL
      AND a.ref = 'ask:' || m.id AND m.person_id = a.person_id AND m.answered_at IS NOT NULL AND ${answered}`;
  // What is written by now. A note saved after this was not there when the answer was given, whatever time it carries
  const written = await within.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT s.id FROM assistance_messages AS s JOIN assistance_requests AS a ON a.id = s.request_id, meter_requests AS m
    WHERE NOT s.from_team AND ${theirs}`);
  if (written.length === 0) return;
  // Held first, in one order, then closed in a statement of its own: writing back holds its row until the note is saved, and only a
  // statement begun after that wait sees the note
  await within.$queryRaw(Prisma.sql`SELECT a.id FROM assistance_requests AS a, meter_requests AS m WHERE ${theirs} ORDER BY a.id FOR UPDATE OF a`);
  await within.$executeRaw(Prisma.sql`
    UPDATE assistance_requests AS a SET waiting_since = NULL
    FROM meter_requests AS m
    WHERE ${theirs}
      AND NOT EXISTS (SELECT 1 FROM assistance_messages AS s WHERE s.request_id = a.id AND NOT s.from_team
        AND (s.created_at > m.answered_at OR s.id <> ALL(${written.map((message) => message.id)}::text[])))`);
}

/**
 * Extra usage was given: what the person asked for before it began is answered. Safe to say twice, and a replay of an old grant
 * (`askedUntil` is when that grant began) leaves a newer ask open, since that grant never answered it.
 */
export async function answerRequests(personId: string, grantKey: string, now: Date = new Date(), askedUntil: Date = now, what: AskedFor = 'computer', within?: Prisma.TransactionClient): Promise<number> {
  // Only what this grant is for: extra computer usage never closes an ask for Instant Apps credit, which it did not give
  // Under the lock an ask holds until it is saved: a grant that answers while an ask is being written waits for it, so it never misses one
  // that was already asked for before the grant began
  const answer = async (tx: Prisma.TransactionClient) => {
    await lockRequests(tx, personId, what);
    const { count } = await tx.meterRequest.updateMany({ where: { personId, what, answeredAt: null, createdAt: { lte: askedUntil } }, data: { answeredAt: now, grantKey } });
    await closeAnsweredAskNotes([personId], { grantKeys: [grantKey] }, tx);
    return count;
  };
  // Inside the grant's own transaction the answer is saved with the grant or not at all, so a grant that is saved never leaves an ask it answered open
  return within ? answer(within) : prisma.$transaction(answer);
}

/** `answerRequests` for many people at once, inside the caller's transaction: two round trips however long the list is. */
export async function answerRequestsOfMany(personIds: readonly string[], grantKey: string, now: Date, what: AskedFor, within: Prisma.TransactionClient): Promise<void> {
  if (personIds.length === 0) return;
  // The same lock per person as `answerRequests`, taken in the order given
  await within.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('meter_request:' || person.id || ${`:${what}`}::text)) FROM unnest(${[...personIds]}::text[]) AS person(id)`);
  await within.meterRequest.updateMany({ where: { personId: { in: [...personIds] }, what, answeredAt: null, createdAt: { lte: now } }, data: { answeredAt: now, grantKey } });
  await closeAnsweredAskNotes(personIds, { grantKeys: [grantKey] }, within);
}

/**
 * A gift was ended: an Instant Apps request it answered (the only kind a gift answers) is open again for anyone it has written no credit
 * for. Not one they have asked again since, one other credit for Apps has met since, nor one the gift's shared amount already holds credit for.
 * One lock query and one update, however many there are. Answers with the people whose ask was opened again.
 */
export async function reopenRequests(grantKey: string, programId: string, within: Prisma.TransactionClient, now: Date = new Date()): Promise<string[]> {
  await within.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('meter_request:' || one.person_id || ':apps')) FROM (SELECT person_id FROM meter_requests WHERE grant_key = ${grantKey} AND what = 'apps' ORDER BY person_id) AS one`);
  // A later gift to the same person, still active, also answers what this one did without having paid for it: the request moves to that gift,
  // and ending that one asks again in turn
  await within.$executeRaw(Prisma.sql`
    WITH held AS (
      -- Held until the move is kept, so ending one of them waits and then asks again. One being ended or changed right now is passed over
      -- (waiting for it could wait on each other): the request is then simply open again
      SELECT id, request_key, created_at FROM grant_programs
      WHERE kind = 'gift' AND status = 'active' AND id <> ${programId} AND request_key IS NOT NULL
        AND EXISTS (SELECT 1 FROM grant_rules g JOIN grant_recipients gr ON gr.rule_id = g.id JOIN meter_requests r ON r.person_id = gr.user_id
          WHERE g.program_id = grant_programs.id AND r.grant_key = ${grantKey} AND r.what = 'apps')
      FOR SHARE SKIP LOCKED
    ), later AS (
      SELECT r.id, (array_agg('gift:' || p.request_key ORDER BY p.created_at DESC))[1] AS grant_key
      FROM meter_requests r
      JOIN held p ON p.created_at >= r.created_at
      JOIN grant_rules g ON g.program_id = p.id AND g.state = 'current' AND g.recipient_type = 'people' AND 'instant_apps' = ANY(g.covers)
        AND (g.claim_ends_at IS NULL OR g.claim_ends_at > (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'))
      JOIN grant_recipients gr ON gr.rule_id = g.id AND gr.user_id = r.person_id
      WHERE r.grant_key = ${grantKey} AND r.what = 'apps'
        AND NOT EXISTS (SELECT 1 FROM credit_lots l WHERE l.program_id = ${programId} AND (l.person_id = r.person_id OR l.person_id IS NULL))
      GROUP BY r.id
    )
    UPDATE meter_requests AS r SET grant_key = later.grant_key FROM later WHERE r.id = later.id`);
  const opened = await within.$queryRaw<{ person_id: string }[]>(Prisma.sql`
    UPDATE meter_requests AS r SET answered_at = NULL, grant_key = NULL
    WHERE r.grant_key = ${grantKey} AND r.what = 'apps'
      AND NOT EXISTS (SELECT 1 FROM credit_lots l WHERE l.program_id = ${programId} AND (l.person_id = r.person_id OR l.person_id IS NULL))
      AND NOT EXISTS (SELECT 1 FROM meter_requests o WHERE o.person_id = r.person_id AND o.what = r.what AND o.id <> r.id AND (o.created_at > r.created_at OR o.answered_at IS NULL))
      AND NOT EXISTS (SELECT 1 FROM credit_lots l WHERE l.person_id = r.person_id AND 'instant_apps' = ANY(l.covers) AND l.issued_at >= r.answered_at)
    RETURNING r.person_id`);
  return opened.map((row) => row.person_id);
}

/** The two team views name the Brick from its owner’s current list, never from words supplied by the caller. */
export async function askingBricks(rows: { personId: string; askedByBrickId?: string | null }[], db: Pick<typeof prisma, 'bot'> = prisma) {
  const ids = rows.flatMap((row) => row.askedByBrickId ? [row.askedByBrickId] : []);
  const found = ids.length ? await db.bot.findMany({
    where: { id: { in: ids }, roomId: null, deletedAt: null },
    select: { id: true, ownerId: true, name: true },
  }) : [];
  const byId = new Map(found.map((brick) => [brick.id, brick]));
  return (row: { personId: string; askedByBrickId?: string | null }) => {
    if (!row.askedByBrickId) return {};
    const brick = byId.get(row.askedByBrickId);
    return { askedByBrick: brick?.ownerId === row.personId ? brick.name : 'Brick' };
  };
}
