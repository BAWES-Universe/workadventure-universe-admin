import { Prisma } from '@prisma/client';
import { lockForgetNumbers } from '@/lib/bot-memory-person';
import { isSetAsideId } from '@/lib/player-id';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { dropNightNotes } from '@/lib/overnight-notes';
import { getViewer, isPrivileged, unauthorizedResponse, forbiddenResponse } from '@/lib/access-scope';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

/** How many bots one transaction of the clean-up takes: each costs a lock in Postgres's lock table until it ends. */
const BOTS_AT_ONCE = 1000;

/**
 * OPTIONS /api/bots/memory/cleanup
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * DELETE /api/bots/memory/cleanup
 * Cleanup memory data
 * 
 * Auth: Admin
 * 
 * Query params:
 * - deleteAll: Delete all memory (true/false)
 * - olderThanDays: Delete memory not written for X days
 */
export async function DELETE(request: NextRequest) {
  try {
    // Operates on every bot's data: admin token or super admin only.
    const viewer = await getViewer(request);
    if (!viewer) {
      return unauthorizedResponse(corsHeaders(request));
    }
    if (!isPrivileged(viewer)) {
      return forbiddenResponse(corsHeaders(request));
    }

    const { searchParams } = new URL(request.url);

    const deleteAll = searchParams.get('deleteAll') === 'true';
    const olderThanDays = searchParams.get('olderThanDays');

    if (!deleteAll && !olderThanDays) {
      return NextResponse.json(
        { error: 'Must provide either deleteAll or olderThanDays' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // By when a row was last written, not when it was made: a person the bot talked to yesterday is not old (#511)
    let cutoff: string | null = null;
    if (!deleteAll) {
      const date = new Date();
      date.setDate(date.getDate() - parseInt(olderThanDays!, 10));
      cutoff = date.toISOString();
    }

    // The bot server holds these people in memory and would save them back, so each delete leaves a Forget for it (#511), as a
    // manager's Forget does: saves skip them until it reports it dropped them. Deleting and saying which rows went is one step, so
    // no row is deleted without its Forget. "Delete all" leaves one for every bot, also one with nothing saved yet (the bot server
    // may hold someone it has not saved), and holds back every write to the table while it works on a group: a save that arrives
    // meanwhile lands afterwards, and either sees the Forget and takes its row out again or is taken by its own Brick's group.
    const old = Prisma.sql`"updated_at" < (${cutoff}::timestamptz AT TIME ZONE 'UTC')`;
    const named = cutoff
      ? (await prisma.$queryRaw<{ bot_id: string }[]>(Prisma.sql`SELECT DISTINCT "bot_id" FROM "bots_memory" WHERE ${old}`)).map((row) => row.bot_id)
      : // Every bot, and what a deleted one left in the table
        [
          ...(await prisma.bot.findMany({ select: { id: true } })).map((bot) => bot.id),
          ...(await prisma.$queryRaw<{ bot_id: string }[]>`SELECT DISTINCT "bot_id" FROM "bots_memory"`).map((row) => row.bot_id),
        ];
    const inOrder = [...new Set(named)].sort();

    let deletedCount = 0;
    let botsAffected = 0;
    // A group of bots at a time, each in its own transaction: one holds a lock for every Brick it leaves a Forget for, and
    // Postgres runs out of them well before every bot there can be. A group that fails leaves the ones before it done, each
    // with its Forgets, and pressing again does the rest.
    for (let from = 0; from < inOrder.length; from += BOTS_AT_ONCE) {
      const group = inOrder.slice(from, from + BOTS_AT_ONCE);
      const run = prisma.$transaction(
        async (tx) => {
          // Every Brick that gets a Forget has its Forget numbers locked before any row or table lock, as each Forget does
          // (lockForgetNumbers): one pressed at the same moment then waits here, and neither waits for the other. In one order,
          // so two clean-ups take turns.
          for (const botId of group) await lockForgetNumbers(tx, botId);
          if (!cutoff) await tx.$executeRaw`LOCK TABLE "bots_memory" IN EXCLUSIVE MODE`;
          const gone = await tx.$queryRaw<{ bot_id: string; user_uuid: string; user_id: string | null }[]>(
            cutoff
              ? Prisma.sql`DELETE FROM "bots_memory" WHERE ${old} AND "bot_id" = ANY(${group}) RETURNING "bot_id", "user_uuid", "user_id"`
              : Prisma.sql`DELETE FROM "bots_memory" WHERE "bot_id" = ANY(${group}) RETURNING "bot_id", "user_uuid", "user_id"`,
          );
          const botIds = [...new Set(gone.map((row) => row.bot_id))];
          // A row left over from a deleted bot needs no Forget: nothing holds it
          const standing = new Set((await tx.bot.findMany({ where: { id: { in: deleteAll ? group : botIds } }, select: { id: true } })).map((bot) => bot.id));
          const forgets = deleteAll
            ? [...standing].map((botId) => ({ botId, userUuid: null }))
            : // None for a row set aside: no bot server holds it (#1212)
              gone.filter((row) => standing.has(row.bot_id) && !isSetAsideId(row.user_uuid)).map((row) => ({ botId: row.bot_id, userUuid: row.user_uuid }));
          if (forgets.length > 0) await tx.botMemoryForget.createMany({ data: forgets });
          // How an owner likes things done, and the notes of their Brick's nights, are memory too (universe-ux #135): all of the
          // group's with "Delete all", otherwise those of each person whose row went
          if (!cutoff) {
            await tx.brickCorrection.deleteMany({ where: { botId: { in: group } } });
            const nights = await tx.brickItem.findMany({ where: { kind: 'dream', botId: { in: group } }, select: { botId: true }, distinct: ['botId'] });
            for (const { botId } of nights) await dropNightNotes(tx, botId, 'everyone');
          } else {
            for (const botId of botIds) {
              const rows = gone.filter((row) => row.bot_id === botId);
              const accounts = rows.flatMap((row) => row.user_id !== null ? [row.user_id] : []);
              const legacy = rows.filter((row) => row.user_id === null).map((row) => row.user_uuid);
              await tx.brickCorrection.deleteMany({
                where: { botId, owner: { OR: [{ id: { in: accounts } }, { uuid: { in: legacy } }, { email: { in: legacy } }] } },
              });
              const people = rows.flatMap((row) => (row.user_id ? [row.user_uuid, row.user_id] : [row.user_uuid]));
              await dropNightNotes(tx, botId, people);
            }
          }
          return { deletedCount: gone.length, botsAffected: botIds.length };
        },
        { timeout: 60_000 },
      );
      const done = await run.catch((error: unknown) => {
        if (from === 0) throw error;
        console.error('Error cleaning up memory after some of it:', error);
        return null;
      });
      // The groups before this one are done and stay done, and the admin is told. Run again, "Delete all" is a new one, of
      // everything there then, and an age clean-up counts its days from that moment
      if (!done) {
        return NextResponse.json(
          {
            error: cutoff
              ? 'The clean-up stopped. Check the number of days before trying again.'
              : '“Delete all” stopped before it finished. If you try again, you’ll also delete anything saved since the last attempt.',
          },
          { status: 500, headers: corsHeaders(request) },
        );
      }
      deletedCount += done.deletedCount;
      botsAffected += done.botsAffected;
    }

    return NextResponse.json(
      {
        deletedCount,
        botsAffected,
      },
      { headers: corsHeaders(request) }
    );
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'message' in error && error.message === 'Unauthorized: Admin authentication required') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(request) }
      );
    }

    console.error('Error cleaning up memory:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}
