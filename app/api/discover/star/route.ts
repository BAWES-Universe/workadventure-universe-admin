import { z } from 'zod';
import { discoverRoute, viewerSchema, targetFields } from '@/lib/discover-http';
import { publicStars, setDiscoverStar } from '@/lib/discover-stars';
import { recordStar } from '@/lib/discover-measure';

export const runtime = 'nodejs';
export const POST = discoverRoute(
  z.object({ viewer: viewerSchema, ...targetFields, starred: z.boolean(), public: z.boolean().optional() }).strict(),
  async ({ kind, subjectId, starred, public: counted }, userId, _params, request) => {
    const result = await setDiscoverStar({ kind, subjectId }, userId, starred, counted);
    if (result.savedVersion) {
      try {
        await recordStar({ kind, subjectId, version: result.savedVersion }, userId, request.headers);
      } catch {
        // Measurement failure cannot undo a save or change the answer.
      }
    }
    // An older game sends no `public` and is answered as it always was
    if (counted === undefined) return { starred: result.starred };
    const stars = await publicStars({ kind, subjectId });
    return { starred: result.starred, starCounted: result.starCounted, ...(stars === undefined ? {} : { stars }) };
  },
  'member',
);
