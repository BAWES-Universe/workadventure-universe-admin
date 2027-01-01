import { artifactRoute, gameZone } from '@/lib/artifact-http';
import { followTeamCopy } from '@/lib/library-follow';
import { libraryPersonSchema } from '@/lib/library-http';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/follow
 * "Keep it updated": the person who added it has it take their published version now (their latest while nothing is
 * published), and each version they publish from then on. There is no way back to a fixed copy, only taking it out.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { follows: true }. A rule that refuses the version answers as Update
 * does, and the item stays as it was.
 */
export const POST = artifactRoute('POST /api/library/items/:id/follow', 'game', libraryPersonSchema, (body, params, _media, headers) =>
  followTeamCopy(params.id, body.person, gameZone(headers)),
);
