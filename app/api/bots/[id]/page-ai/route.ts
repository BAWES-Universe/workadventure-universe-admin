import { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, preflight, readBody, serviceRoute } from '@/lib/bot-action-api';
import { askSchema, setPageAiJob } from '@/lib/page-ai';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

const bodySchema = z
  .object({ requesterKey: z.string().trim().min(1).max(400).optional(), forOwner: z.boolean().optional(), artifactId: z.string().trim().min(1).max(100), ask: askSchema })
  .strict();

/**
 * POST /api/bots/:id/page-ai { requesterKey? | forOwner?, artifactId, ask: { job, sends: [{ name, label }], returns } } - a Brick writes down
 * the one AI job of its person's page (item 45). Nothing runs until the person allows it on the page. Auth: BOT_SERVICE_TOKEN.
 * 200 { state: waiting | on | stopped, hash } · 404 not their page · 400 bad terms.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return serviceRoute(request, 'giving a page its AI job', async () => {
    const { id } = await params;
    const body = await readBody(request, bodySchema);
    if (body.response) return body.response;
    const outcome = await setPageAiJob({ botId: id, ...body.data });
    if (outcome.status === 'ok') return json(request, { state: outcome.state, hash: outcome.hash });
    if (outcome.status === 'bad') return json(request, { error: outcome.message, code: 'bad_terms' }, 400);
    return json(request, { error: 'Not found', code: 'not_found' }, 404);
  });
}
