import type { Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { authorizeBotManager, json } from '@/lib/bot-access-api';
import { isBotHidden } from '@/lib/bot-privacy';
import { purgeTrash } from '@/lib/drive-trash';
import { forgetFilesWhere } from '@/lib/bot-files';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

const bodySchema = z.union([
  /** One person, by the id the privacy list gave. */
  z.object({ memoryId: z.number().int().positive() }).strict(),
  z.object({ everyone: z.literal(true) }).strict(),
]);

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bots/:id/forget
 * Hide bot conversations (#435): make a hidden bot forget one person or everyone. Body: { memoryId } or { everyone: true }.
 *
 * The saved rows go now. The bot server also holds what it remembers in memory and saves a person again whenever they
 * talk to the bot, so a forget row is left too: the bot server hears it within 30 seconds (its privacy check, see
 * app/api/bots/[id]/privacy/route.ts) and drops these people, and a save that still carries one is skipped (see the
 * memory save in app/api/bots/memory/[id]/route.ts). The bot has truly forgotten within about 30 seconds. The row
 * stays until the bot server reports it dropped these people (app/api/bots/memory/[id]/forgotten/route.ts, #493).
 *
 * The files the bot kept for these people go too (game #1508): what they sent it and what it sent them, with the text kept
 * from them, and that they were there when someone else's file was put in a chat (game #1993). Their artifacts stay:
 * those have their own delete.
 *
 * Only for a bot that hides its conversations: a manager who can read them uses the usual cleanup.
 *
 * Auth: whoever manages the bot.
 */
/** Forget leaves nothing to put back: the matching deleted files are removed for good. */
async function forgetTrash(where: Prisma.DriveTrashWhereInput): Promise<void> {
  while ((await purgeTrash(where)) > 0);
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await authorizeBotManager(request, id, { adminTokenReads: false });
    if (auth.response) return auth.response;

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json(request, { error: 'Invalid request data', details: parsed.error.issues }, 400);

    if (!(await isBotHidden(id))) {
      return json(request, { error: 'Forget is for Bricks whose chat telemetry is off.' }, 409);
    }

    if ('everyone' in parsed.data) {
      // Before the rest, so a try that stops here can be made again; and after it, for what was deleted meanwhile
      await forgetTrash({ botId: id });
      const [, deleted] = await prisma.$transaction([
        prisma.botMemoryForget.create({ data: { botId: id, userUuid: null } }),
        prisma.botsMemory.deleteMany({ where: { botId: id } }),
        prisma.botFile.deleteMany({ where: forgetFilesWhere(id, 'everyone') }),
      ]);
      await forgetTrash({ botId: id });
      return json(request, { forgotten: deleted.count, everyone: true });
    }

    const person = await prisma.botsMemory.findFirst({ where: { id: parsed.data.memoryId, botId: id }, select: { id: true, userUuid: true, userId: true } });
    if (!person) return json(request, { error: 'The Brick does not remember that person.' }, 404);
    const theirs: Prisma.DriveTrashWhereInput[] = [
      ...(person.userId ? [{ ownerId: person.userId }] : []),
      ...(person.userUuid ? [{ row: { path: ['personRef'], equals: person.userUuid } }] : []),
    ];
    // Before the memory goes (a try that stops here can be made again: the person is still listed)
    if (theirs.length) await forgetTrash({ botId: id, OR: theirs });
    // deleteMany, not delete: two managers pressing Forget on the same person at once must both succeed.
    const [, deleted] = await prisma.$transaction([
      prisma.botMemoryForget.create({ data: { botId: id, userUuid: person.userUuid } }),
      prisma.botsMemory.deleteMany({ where: { id: person.id } }),
      prisma.botFile.deleteMany({ where: forgetFilesWhere(id, { userUuid: person.userUuid, userId: person.userId }) }),
      // Nor that they were there when someone else's file was put in a chat (game #1993): that file stays with the
      // people still named on it
      ...(person.userUuid
        ? [
            prisma.$executeRaw`UPDATE "bot_files" SET "seen_by" = array_remove("seen_by", ${person.userUuid}) WHERE "bot_id" = ${id} AND ${person.userUuid} = ANY("seen_by")`,
            // Also in what waits in Deleted files, so putting one back never brings them back
            prisma.$executeRaw`UPDATE "drive_trash" SET "row" = jsonb_set("row", '{seenBy}', ("row"->'seenBy') - ${person.userUuid}::text) WHERE "bot_id" = ${id} AND jsonb_exists("row"->'seenBy', ${person.userUuid}::text)`,
          ]
        : []),
    ]);
    // Their deleted files of this Brick go too, for good, with any deleted while this ran
    if (theirs.length) await forgetTrash({ botId: id, OR: theirs });
    return json(request, { forgotten: deleted.count, everyone: false });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bot-privacy' } });
    console.error('Error forgetting bot memory:', error);
    return json(request, { error: 'Failed to forget' }, 500);
  }
}
