import { NextRequest } from 'next/server';
import { checkAppUse, useCheckSchema } from '@/lib/app-connections';
import { json, preflight, readBody, serviceRoute } from '@/lib/bot-action-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

/**
 * POST /api/bots/:id/mcp-servers/:serverId/use { requesterKey?, forOwner?, callId?, heading?, tool?, argumentNames? }
 * An empty body is the same as {}; a body that is not valid JSON is a 400, before anything about the app is looked at.
 * May this app be used right now, for this request? The bot server asks on EVERY use of an app (not once per chat or goal), so a
 * grant taken away, a disconnected app or a switch turned off stops it at once, also in a chat that is already open (game
 * #2001, checks 32 and 38). `requesterKey` is who is asking (their WorkAdventure uuid or email); `forOwner` says the Brick is
 * working for its owner on its own. Auth: BOT_SERVICE_TOKEN.
 * Send the tool name and a stable callId before executing a tool. An approved own connection returns ownUse: true.
 * Report that call's outcome to /use/settle. A second request for the same call cannot start another execution.
 * A check without a tool name reserves no meter line. A universe or lent app still needs a callId for the daily count.
 * A lent app also needs its heading. Missing required fields give incomplete.
 * Response: { allowed } and, when not, { reason: gone | off | not_owner | ... }, never anything about what the app holds.
 * With `canAsk`, an owner who has two ways into one App and has not picked gets reason `choose` and `choose`, the card to show.
 * 404 when this Brick has no such app: the use is refused too.
 *
 * Someone else asking a Brick for a job its owner shared (game #2006) sends `tool` and `argumentNames` (the names of the inputs, never
 * their values) as well as `callId`: it is allowed only for a picked job with picked inputs, inside the owner's two daily limits and the
 * quiet ceilings. Then `shared: { returns }` says which fields of the answer may be given back (null: the whole answer). A refusal can
 * be `not_shared` (not a job the owner picked), `limit_reached` (with `resetsAt`, when it is back), `busy` (try again soon),
 * `already_asked` (this call id was asked before: the job is never run twice, `earlier` says what it came to) or `incomplete`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; serverId: string }> }) {
  return serviceRoute(request, 'checking an app', async () => {
    const { id, serverId } = await params;
    const body = await readBody(request, useCheckSchema, true);
    if (body.response) return body.response;
    const verdict = await checkAppUse(id, serverId, body.data);
    if (!verdict) return json(request, { allowed: false, reason: 'gone' }, 404);
    return json(request, {
      allowed: verdict.allowed,
      ...(verdict.allowed ? {} : { reason: verdict.reason }),
      viaConnection: verdict.viaConnection,
      ...(verdict.hold ? { hold: verdict.hold } : {}),
      ...(verdict.choose ? { choose: verdict.choose } : {}),
      ...(verdict.allowed && verdict.readyMade ? { readyMade: true } : {}),
      ...(verdict.allowed && verdict.ownUse ? { ownUse: true } : {}),
      ...(verdict.allowed && verdict.paidBy ? { paidBy: verdict.paidBy } : {}),
      ...(verdict.allowed && verdict.shared ? { shared: verdict.shared } : {}),
      // Once a day, on the ask that made the owner's note: the bot server says it in the owner's own chat with the Brick (game #2006)
      ...(verdict.ownerNote ? { ownerNote: verdict.ownerNote } : {}),
      ...(!verdict.allowed && verdict.resetsAt ? { resetsAt: verdict.resetsAt.toISOString() } : {}),
      ...(!verdict.allowed && verdict.earlier ? { earlier: verdict.earlier } : {}),
    });
  });
}
