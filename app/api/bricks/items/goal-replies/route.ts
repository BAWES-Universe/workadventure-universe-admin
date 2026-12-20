import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, readBody, serviceRoute } from '@/lib/bot-action-api';
import { claimReplies, confirmReply, replyStillDeliverable } from '@/lib/goal-requests';

export const runtime = 'nodejs';
/** The destination a reply was claimed for, exactly as the claim returned it. */
const delivery = { ownerId: z.string().min(1).max(255), matrixUserId: z.string().min(1).max(255), lease: z.string().datetime() };
const checkInput = z.object({ check: z.string().uuid(), ...delivery }).strict();
/** The Matrix event the send returned (a retry of the same message returns the same one). */
const toldInput = z.object({ told: z.string().uuid(), ...delivery, eventId: z.string().startsWith('$').max(255) }).strict();
const input = z.union([z.object({}).strict(), checkInput, toldInput]);

/**
 * The contract with Game, one reply at a time:
 *  1. POST {} claims replies: [{ id, botId, ownerId, matrixUserId, body, lease }]. Nothing is claimed for an owner with no chat link, or
 *     whose Matrix id another Orbit account also holds. Like every route here it takes the bot server's service token, which already reads
 *     the Bricks' own data: it can claim any ready reply, but only a claim bound to its lease, owner and link can be checked or confirmed.
 *  2. POST { check: id, ownerId, matrixUserId, lease } right before sending: { ok: true } only if the reply is still this claim, for this
 *     owner, at this link. On { ok: false } do not send.
 *  3. Send to `matrixUserId` only, with the stable id of the reply (a retry is the same message).
 *  4. POST { told: id, ownerId, matrixUserId, lease, eventId } after sending, with the Matrix event the send returned: { ok: true } when
 *     recorded (or already told), { ok: false } when refused because this is not the current claim or its stored address, or the owner no longer owns the Brick. A send
 *     that really went to the claimed address is recorded even if the owner relinked since. A refused reply is claimed again after the lease and goes to the owner's current link.
 */
export async function POST(request: NextRequest) {
  return serviceRoute(request, 'delivering goal replies', async () => {
    const body = await readBody(request, input);
    if (body.response) return body.response;
    const check = checkInput.safeParse(body.data);
    if (check.success) {
      const { check: id, ownerId, matrixUserId, lease } = check.data;
      return json(request, { ok: await replyStillDeliverable({ id, ownerId, matrixUserId, lease }) });
    }
    const told = toldInput.safeParse(body.data);
    if (told.success) {
      const { told: id, ownerId, matrixUserId, lease, eventId } = told.data;
      return json(request, { ok: (await confirmReply({ id, ownerId, matrixUserId, lease }, eventId)) === 'told' });
    }
    return json(request, { replies: await claimReplies() });
  });
}
