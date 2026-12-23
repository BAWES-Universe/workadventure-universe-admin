import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { botAiOptions } from '@/lib/bot-ai-options';
import { resolveRoomIdFromPlayUri } from '@/lib/bot-config-helpers';
import { checkBotModel } from '@/lib/ai-provider-ref';
import { saveWorkChoice } from '@/lib/brick-work-save';
import { WORK_KINDS } from '@/lib/brick-work';
import { THINKING_LEVELS } from '@/lib/thinking-levels';
import { prisma } from '@/lib/db';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, PATCH, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/me/bot-ai?botId=… or ?roomId=… (a room id or its play address, for a bot not made yet) - what the game's bot
 * page offers under "Runs on" for that bot, for the person asking (#374). Needs Manage bots in the bot's room.
 */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  const botId = request.nextUrl.searchParams.get('botId');
  const room = request.nextUrl.searchParams.get('roomId');
  if (!botId && !room) return respond(request, { error: 'botId or roomId is required' }, 400);

  try {
    let roomId: string | null = null;
    if (!botId && room) {
      try {
        roomId = UUID.test(room) ? room : await resolveRoomIdFromPlayUri(room);
      } catch {
        return respond(request, { error: 'Room not found' }, 404);
      }
    }
    const result = await botAiOptions({ viewer: { id: user.id, isSuperAdmin: user.isSuperAdmin }, botId, roomId });
    if (!result.ok) return respond(request, { error: result.error }, result.status);
    return respond(request, result.options);
  } catch (error) {
    console.error('[BotAi] Options failed:', error instanceof Error ? error.message : 'unknown');
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

const changeSchema = z
  .object({
    botId: z.string().min(1).max(100),
    kind: z.enum(WORK_KINDS),
    /** Null: the same model as chat. Chat's own model is saved with the bot (`aiModel`), never here. */
    model: z.string().trim().min(1).max(255).nullable(),
    level: z.enum(THINKING_LEVELS),
  })
  .strict();

/**
 * PATCH /api/me/bot-ai { botId, kind, model, level } - the model and thinking level of one kind of work (lib/brick-work.ts).
 * Who may: the key's owner on their key, the same rule as picking its model; on Universe AI, anyone who manages the bot,
 * a level only, and none above what the super admin offers there. Answers as GET does.
 */
export async function PATCH(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  const parsed = changeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return respond(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
  const { botId, kind, model, level } = parsed.data;
  if (kind === 'chat' && model !== null) return respond(request, { error: 'Chat’s model is saved with the Brick.' }, 400);

  try {
    const viewer = { id: user.id, isSuperAdmin: user.isSuperAdmin };
    const before = await botAiOptions({ viewer, botId });
    if (!before.ok) return respond(request, { error: before.error }, before.status);
    const { work, current } = before.options;
    if (!work || !current) return respond(request, { error: 'Only the key’s owner can change this.' }, 403);
    if (!work.kinds.some((entry) => entry.kind === kind)) return respond(request, { error: 'This Brick doesn’t do that kind of work.' }, 400);
    const runs = model ?? work.chatModel;
    if (model !== null) {
      if (!work.pickModel) return respond(request, { error: 'Universe AI has one model. Only its thinking level can be changed.' }, 400);
      const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { createdById: true, roomId: true, ownerId: true, aiWork: true } });
      if (!bot) return respond(request, { error: 'Brick not found' }, 404);
      // The model it already has for this kind is fine as it is; a new one is checked as any pick of a model on a key is
      const saved = work.kinds.find((entry) => entry.kind === kind)?.model ?? null;
      const problem = await checkBotModel(model, { actorId: user.id, makerId: bot.createdById, roomId: bot.roomId, ownerId: bot.ownerId, botId, ref: current, currentRef: current, currentModel: saved });
      if (problem) return respond(request, { error: problem }, 400);
    }
    if (!runs || !(work.levels[runs] ?? ['own']).includes(level)) return respond(request, { error: 'That level isn’t offered for this model.' }, 400);

    const saved = await saveWorkChoice(botId, current, kind, { model, level });
    if (saved === 'moved') return respond(request, { error: 'What this Brick runs on just changed. Try again.' }, 409);
    if (saved === 'gone') return respond(request, { error: 'Brick not found' }, 404);
    const after = await botAiOptions({ viewer, botId });
    if (!after.ok) return respond(request, { error: after.error }, after.status);
    return respond(request, after.options);
  } catch (error) {
    console.error('[BotAi] Saving a kind of work failed:', error instanceof Error ? error.message : 'unknown');
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
