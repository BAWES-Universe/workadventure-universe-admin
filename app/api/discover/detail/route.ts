import { z } from 'zod';
import { discoverRoute, viewerSchema, discoverId, targetFields } from '@/lib/discover-http';
import { discoverDetail } from '@/lib/discover-browse';

export const runtime = 'nodejs';
export const POST = discoverRoute(
  z.union([z.object({ viewer: viewerSchema, listingId: discoverId }).strict(), z.object({ viewer: viewerSchema, ...targetFields }).strict()]),
  (body, userId) => discoverDetail('listingId' in body ? body.listingId : body, userId),
);
