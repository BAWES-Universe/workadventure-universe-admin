import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getViewer, isPrivileged, unauthorizedResponse, forbiddenResponse } from '@/lib/access-scope';
import { corsHeaders } from '@/lib/cors';
import { isSetAsideId } from '@/lib/player-id';

export const runtime = 'nodejs';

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
    // may hold someone it has not saved), and holds back every write to the table until it is done: a save that arrives
    // meanwhile lands afterwards, sees the Forget and takes its row out again.
    const { deletedCount, botsAffected } = await prisma.$transaction(
      async (tx) => {
        if (!cutoff) await tx.$executeRaw`LOCK TABLE "bots_memory" IN EXCLUSIVE MODE`;
        const gone = cutoff
          ? await tx.$queryRaw<{ bot_id: string; user_uuid: string }[]>`DELETE FROM "bots_memory" WHERE "updated_at" < (${cutoff}::timestamptz AT TIME ZONE 'UTC') RETURNING "bot_id", "user_uuid"`
          : await tx.$queryRaw<{ bot_id: string; user_uuid: string }[]>`DELETE FROM "bots_memory" RETURNING "bot_id", "user_uuid"`;
        const botIds = [...new Set(gone.map((row) => row.bot_id))];
        // A row left over from a deleted bot needs no Forget: nothing holds it
        const standing = new Set((await tx.bot.findMany({ where: deleteAll ? {} : { id: { in: botIds } }, select: { id: true } })).map((bot) => bot.id));
        const forgets = deleteAll
          ? [...standing].map((botId) => ({ botId, userUuid: null }))
          // No bot server holds a row kept as history or set apart, so none is handed its id
          : gone.filter((row) => standing.has(row.bot_id) && !isSetAsideId(row.user_uuid)).map((row) => ({ botId: row.bot_id, userUuid: row.user_uuid }));
        if (forgets.length > 0) await tx.botMemoryForget.createMany({ data: forgets });
        return { deletedCount: gone.length, botsAffected: botIds.length };
      },
      { timeout: 60_000 },
    );

    return NextResponse.json(
      {
        deletedCount,
        botsAffected,
      },
      { headers: corsHeaders(request) }
    );
  } catch (error: any) {
    if (error.message === 'Unauthorized: Admin authentication required') {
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
