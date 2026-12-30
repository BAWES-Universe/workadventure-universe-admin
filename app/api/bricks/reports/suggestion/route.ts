import { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, preflight, readBody, serviceRoute } from '@/lib/bot-action-api';
import { REPORT_AREAS } from '@/lib/brick-reports';
import { previewSuggestion } from '@/lib/brick-suggestions';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

const bodySchema = z
  .object({
    botId: z.string().trim().min(1).max(100),
    personKey: z.string().trim().regex(/^(person|guest):[A-Za-z0-9_.:-]{1,255}$/).optional(),
    ref: z.string().regex(/^[a-f0-9]{64}$/),
    area: z.enum(REPORT_AREAS),
    title: z.string().max(400),
    change: z.string().max(1200),
    words: z.string().max(1200).optional(),
    context: z.object({ ownKey: z.boolean().optional(), gameVersion: z.string().trim().regex(/^[A-Za-z0-9._+-]{1,40}$/).optional() }).strict().optional(),
  })
  .strict();

/**
 * POST /api/bricks/reports/suggestion - a Brick drafted a suggestion with someone: answers the cleaned text they will be shown and the
 * sealed token their chat sends it with. Keeps nothing. Auth: BOT_SERVICE_TOKEN.
 */
export async function POST(request: NextRequest) {
  return serviceRoute(request, 'drafting a suggestion', async () => {
    const body = await readBody(request, bodySchema);
    if (body.response) return body.response;
    const { personKey, context, ...rest } = body.data;
    return json(request, await previewSuggestion({ ...rest, personKey: personKey ?? null, context: context ?? null }));
  });
}
