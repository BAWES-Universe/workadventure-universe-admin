import { z } from 'zod';
import { discoverRoute, viewerSchema } from '@/lib/discover-http';
import { discoverRows } from '@/lib/discover-browse';

export const runtime = 'nodejs';

/** The front page's Trending, Fresh finds and Popular rows. A row with too little to show comes empty. */
export const POST = discoverRoute(z.object({ viewer: viewerSchema, language: z.enum(['en', 'ar']).optional() }).strict(), (body, userId) =>
  discoverRows(userId, body.language),
);
