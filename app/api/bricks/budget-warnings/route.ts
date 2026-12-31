import { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, preflight, readBody, serviceRoute } from '@/lib/bot-action-api';
import { claimMessages, messageSent } from '@/lib/budget/chat';

export const runtime = 'nodejs';

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }).strict(),
  z.object({ action: z.literal('sent'), key: z.string().min(1).max(80) }).strict(),
]);

/**
 * POST /api/bricks/budget-warnings
 * The bot server asks which budget warnings are waiting to be said in a super admin's chat ({ action: 'claim' } answers
 * { messages: [{ key, botId, address, text }] }), says each in that Brick's direct chat with them, and reports it sent.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  return serviceRoute(request, 'telling budget warnings', async () => {
    const body = await readBody(request, schema);
    if (body.response) return body.response;
    if (body.data.action === 'claim') return json(request, { messages: await claimMessages() });
    return json(request, { ok: await messageSent(body.data.key) });
  });
}

export const OPTIONS = preflight;
