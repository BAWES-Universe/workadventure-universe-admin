import { z } from 'zod';
import { discoverRoute, viewerSchema, targetFields } from '@/lib/discover-http';
import { setDiscoverStar } from '@/lib/discover-stars';
import { recordStar } from '@/lib/discover-measure';

export const runtime = 'nodejs';
export const POST = discoverRoute(
  z.object({ viewer: viewerSchema, ...targetFields, starred: z.boolean() }).strict(),
  async ({ kind, subjectId, starred }, userId, _params, request) => {
    const result = await setDiscoverStar({ kind, subjectId }, userId, starred);
    if (result.savedVersion) {
      try {
        await recordStar({ kind, subjectId, version: result.savedVersion }, userId, request.headers);
      } catch {
        // Measurement failure cannot undo a save or change the answer.
      }
    }
    return { starred: result.starred };
  },
  'member',
);
