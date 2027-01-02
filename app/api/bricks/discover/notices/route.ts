import { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, preflight, readBody, serviceRoute } from '@/lib/bot-action-api';
import { claimDiscoverNotice, discoverNoticeDone } from '@/lib/discover-notices';

export const runtime = 'nodejs';
export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }).strict(),
  z.object({ action: z.literal('done'), key: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);

/** For the bot server only: the next Brick message about a page a check said no to, and that it was dealt with. */
export async function POST(request: NextRequest) {
  return serviceRoute(request, 'Discover notice delivery', async () => {
    const body = await readBody(request, schema);
    if (body.response) return body.response;
    // Never hand database errors, which may contain query parameters, to global exception capture.
    try {
      if (body.data.action === 'claim') return json(request, { notice: await claimDiscoverNotice() });
      await discoverNoticeDone(body.data.key);
      return json(request, { ok: true });
    } catch {
      return json(request, { error: 'unavailable' }, 503);
    }
  });
}
