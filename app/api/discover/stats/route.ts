import { z } from 'zod';
import { discoverRoute, viewerSchema } from '@/lib/discover-http';
import { makerStats } from '@/lib/discover-stats';

export const runtime = 'nodejs';

/**
 * How the viewer's own work on Discover is doing. It takes no id on purpose: what comes back is the signed-in viewer's and nobody
 * else's, so there is nothing another person could ask for.
 */
export const POST = discoverRoute(z.object({ viewer: viewerSchema }).strict(), (_body, userId) => makerStats(userId), 'member');
