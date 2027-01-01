import { z } from 'zod';
import { discoverRoute, viewerSchema, discoverId, targetFields } from '@/lib/discover-http';
import { discoverDetail, discoverPlace } from '@/lib/discover-browse';

export const runtime = 'nodejs';
export const POST = discoverRoute(
  z.union([z.object({ viewer: viewerSchema, listingId: discoverId }).strict(), z.object({ viewer: viewerSchema, ...targetFields }).strict()]),
  async (body, userId) => {
    const detail = await discoverDetail('listingId' in body ? body.listingId : body, userId);
    const place = detail.item.kind === 'artifact' ? await discoverPlace(detail.item.subjectId) : undefined;
    return { ...detail, ...(place ? { place } : {}) };
  },
);
