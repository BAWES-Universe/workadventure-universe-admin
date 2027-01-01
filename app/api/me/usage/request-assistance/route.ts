import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { ABOUT, MESSAGE_MOST, myRequests, requestAssistance, writeBack } from '@/lib/assistance';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, POST, OPTIONS');

const id = z.string().min(1).max(255);
// Too long is refused, never cut: what they wrote is sent whole or not at all
const note = z.string().max(4000).refine((text) => text.trim().length <= MESSAGE_MOST);
const askSchema = z
  .object({ about: z.enum(ABOUT), note: note.optional(), grantKey: id.optional(), lotId: id.optional(), botId: id.optional(), app: z.string().max(200).optional(), timeZone: z.string().max(64).optional() })
  .strict();
const replySchema = z.object({ about: z.literal('reply'), id, note: note.refine((text) => text.trim().length > 0) }).strict();

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/** GET /api/me/usage/request-assistance - the person's own requests: when each was asked, and whether it has been answered. */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  try {
    return respond(request, { requests: await myRequests(user.id) });
  } catch {
    console.error('[Assistance] Could not list');
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

/**
 * POST /api/me/usage/request-assistance - "Request assistance": `{ about: "apps" | "replies" | "computer" | "instant" }` sends what
 * stopped to the team, and `{ about: "bill", grantKey | lotId, note }` a question about one bill. `{ about: "reply", id, note }` is
 * "Write back" under an answer. Nothing from any chat goes with it, only a note the person wrote for it.
 */
export async function POST(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  const body = await request.json().catch(() => null);
  const reply = replySchema.safeParse(body);
  const ask = reply.success ? null : askSchema.safeParse(body);
  if (!reply.success && !ask?.success) return respond(request, { error: `Say what stopped; a message is at most ${MESSAGE_MOST} characters` }, 400);
  try {
    const result = reply.success ? await writeBack(user.id, reply.data.id, reply.data.note) : await requestAssistance(user.id, ask!.data!);
    if (result.status === 'too_many') return respond(request, { error: 'You have sent a lot today. Try again tomorrow.' }, 429);
    if (result.status === 'no_such_bill') return respond(request, { error: 'That bill was not found' }, 404);
    if (result.status === 'not_found') return respond(request, { error: 'That request was not found' }, 404);
    return respond(request, { sent: true, id: result.id, askedAt: result.askedAt }, result.created ? 201 : 200);
  } catch {
    console.error('[Assistance] Could not send');
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
