import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, readBody, serviceRoute } from '@/lib/bot-action-api';
import { claimReplies, confirmReply } from '@/lib/goal-requests';

export const runtime = 'nodejs';
const input = z.object({ told: z.string().uuid().optional() }).strict();

/** POST {} claims team replies. Send by stable reply id and POST { told: id } only after delivery. */
export async function POST(request: NextRequest) {
  return serviceRoute(request, 'delivering goal replies', async () => {
    const body = await readBody(request, input);
    if (body.response) return body.response;
    if (body.data.told) {
      await confirmReply(body.data.told);
      return json(request, { ok: true });
    }
    return json(request, { replies: await claimReplies() });
  });
}
