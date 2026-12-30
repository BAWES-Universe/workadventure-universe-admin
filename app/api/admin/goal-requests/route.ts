import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { chatLinkProofSetup } from '@/lib/chat-link-proof';
import { answerRequest, pendingRequests } from '@/lib/goal-requests';

export const runtime = 'nodejs';

const answer = z.object({ id: z.string().uuid(), body: z.string().trim().min(1).max(1000) }).strict();
const send = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

/** Same authority as /api/admin/bot-limits. Team replies do not change the share or grant anything. */
export async function GET(request: NextRequest) {
  if (!(await getSessionUser(request))?.isSuperAdmin) return send({ error: 'Forbidden' }, 403);
  // `setup` is a machine code (no screen yet): null, or why no chat link can be verified on this Orbit (see chatLinkProofSetup).
  return send({ requests: await pendingRequests(), setup: chatLinkProofSetup() });
}

export async function POST(request: NextRequest) {
  if (!(await getSessionUser(request))?.isSuperAdmin) return send({ error: 'Forbidden' }, 403);
  if (!request.headers.get('content-type')?.startsWith('application/json')) return send({ error: 'Expected JSON' }, 415);
  const read = answer.safeParse(await request.json().catch(() => null));
  if (!read.success) return send({ error: 'Expected a request id and plain text reply.' }, 400);
  const taken = await answerRequest(read.data.id, read.data.body);
  if (!taken) return send({ error: 'Request is no longer open.' }, 409);
  // `waiting` is a code: null (nothing stops it, Game tells it on its next poll), chat_link, brick_undo or switched_off. The answer is kept either way.
  return send({ queued: true, waiting: taken.waiting, setup: chatLinkProofSetup() });
}
