import { z } from 'zod';
import { discoverRoute, discoverId, viewerSchema } from '@/lib/discover-http';
import { discoverRanked } from '@/lib/discover-browse';
import { isTag } from '@/lib/discover-tags';

export const runtime = 'nodejs';

/** A row's "See all" (no shelf), or a category as Popular, Trending or Fresh. New stays /api/discover/page. */
export const POST = discoverRoute(
  z
    .object({
      viewer: viewerSchema,
      sort: z.enum(['popular', 'trending', 'fresh']),
      shelf: discoverId.default('new'),
      tag: z.string().refine(isTag).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).max(10_000).optional(),
      language: z.enum(['en', 'ar']).optional(),
    })
    .strict(),
  (body, userId) => discoverRanked(body, userId),
);
