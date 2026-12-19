import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, readBody, serviceRoute } from '@/lib/bot-action-api';
import { claimReplies, confirmReply, replyStillDeliverable } from '@/lib/goal-requests';

export const runtime = 'nodejs';
/** The destination a reply was claimed for, exactly as the claim returned it. */
const delivery = { ownerId: z.string().min(1).max(255), matrixUserId: z.string().min(1).max(255), lease: z.string().datetime() };
const checkInput = z.object({ check: z.string().uuid(), ...delivery }).strict();
const toldInput = z.object({ told: z.string().uuid(), ...delivery }).strict();
const input = z.union([z.object({}).strict(), checkInput, toldInput]);

/**
 * The contract with Game, one reply at a time:
 *  1. POST {} claims replies: [{ id, botId, ownerId, matrixUserId, body, lease }]. Nothing is claimed for an owner with no chat link.
 *  2. POST { check: id, ownerId, matrixUserId, lease } right before sending: { ok: true } only if the reply is still this claim, for this
 *     owner, at this link. On { ok: false } do not send.
 *  3. Send to `matrixUserId` only, with the stable id of the reply (a retry is the same message).
 *  4. POST { told: id, ownerId, matrixUserId, lease } after sending: { ok: true } when recorded (or already told), { ok: false } when
 *     refused because the link no longer belongs to that owner. A refused reply is claimed again after the lease and goes to the owner's current link.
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
      const { told: id, ownerId, matrixUserId, lease } = told.data;
      return json(request, { ok: (await confirmReply({ id, ownerId, matrixUserId, lease })) === 'told' });
    }
    return json(request, { replies: await claimReplies() });
  });
}
