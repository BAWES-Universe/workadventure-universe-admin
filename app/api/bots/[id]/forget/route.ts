import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { authorizeBotManager, json } from '@/lib/bot-access-api';
import { isBotHidden } from '@/lib/bot-privacy';
import { forgetFilesWhere, nextFileNumber } from '@/lib/bot-files';
import { deleteFileRows, deleteFileRowsIn, inStoredDeletes } from '@/lib/brick-files';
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
 * A file that was being added while the Forget ran could not see its mark yet: take that one out too. Only one numbered
 * before the number the Forget took (nextFileNumber): the mark may be gone by now, and a file accepted after it stays.
 */
async function takeOutLateFiles(where: Prisma.BotFileWhereInput, before: number): Promise<void> {
  try {
    await deleteFileRows({ AND: [where, { number: { lt: before } }] });
  } catch (error) {
    // What was there when the manager pressed is already gone: this must not turn the answer into a failure
    Sentry.captureException(error, { tags: { area: 'bot-privacy' } });
    console.error('Error taking out a file added during a Forget:', error);
  }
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

    // The mark, the memory and the files go together or not at all: a step that fails leaves everything, the button too
    if ('everyone' in parsed.data) {
      const files = forgetFilesWhere(id, 'everyone');
      const { deleted, upTo } = await inStoredDeletes(async (tx) => {
        await tx.botMemoryForget.create({ data: { botId: id, userUuid: null } });
        const rows = await tx.botsMemory.deleteMany({ where: { botId: id } });
        await deleteFileRowsIn(tx, files);
        // Last: the counter is held from here until the Forget is done
        return { deleted: rows.count, upTo: await nextFileNumber(tx, id) };
      });
      await takeOutLateFiles(files, upTo);
      return json(request, { forgotten: deleted, everyone: true });
    }

    const person = await prisma.botsMemory.findFirst({ where: { id: parsed.data.memoryId, botId: id }, select: { id: true, userUuid: true, userId: true } });
    if (!person) return json(request, { error: 'The Brick does not remember that person.' }, 404);
    const files = forgetFilesWhere(id, { userUuid: person.userUuid, userId: person.userId });
    const { deleted, upTo } = await inStoredDeletes(async (tx) => {
      await tx.botMemoryForget.create({ data: { botId: id, userUuid: person.userUuid } });
      // deleteMany, not delete: two managers pressing Forget on the same person at once must both succeed.
      const rows = await tx.botsMemory.deleteMany({ where: { id: person.id } });
      await deleteFileRowsIn(tx, files);
      // Nor that they were there when someone else's file was put in a chat (game #1993): that file stays with the
      // people still named on it
      if (person.userUuid) await tx.$executeRaw`UPDATE "bot_files" SET "seen_by" = array_remove("seen_by", ${person.userUuid}) WHERE "bot_id" = ${id} AND ${person.userUuid} = ANY("seen_by")`;
      // Last: the counter is held from here until the Forget is done
      return { deleted: rows.count, upTo: await nextFileNumber(tx, id) };
    });
    await takeOutLateFiles(files, upTo);
    return json(request, { forgotten: deleted, everyone: false });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bot-privacy' } });
    console.error('Error forgetting bot memory:', error);
    return json(request, { error: 'Failed to forget' }, 500);
  }
}
