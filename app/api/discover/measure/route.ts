import { z } from 'zod';
import { discoverRoute, viewerSchema } from '@/lib/discover-http';
import { discoverDetail } from '@/lib/discover-browse';
import { recordDiscovery } from '@/lib/discover-measure';

export const runtime = 'nodejs';

// A browser can report a visible tile or selection, never a save, completed creation, verified render or play.
const measurement = z.object({ viewer: viewerSchema, action: z.enum(['impression', 'open']), listingId: z.uuid() }).strict();
export const POST = discoverRoute(measurement, async (body, userId, _params, request) => {
  const { item } = await discoverDetail(body.listingId, userId);
  recordDiscovery(body.action, item, userId, request.headers);
  return { ok: true };
});
