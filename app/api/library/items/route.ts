import { artifactRoute, gameZone } from '@/lib/artifact-http';
import { libraryAddSchema } from '@/lib/library-http';
import { addTeamCopy } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/items
 * Add a team copy: an independent copy of ONE exact version of the person's own artifact, owned by the Universe and credited
 * to them. The other versions, drafts, secrets and grants are not carried; how the artifact is shared is not touched.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { universeId, person, artifactId, version?, shelfId? } (a shelf needs Organize)
 * Response: { item, version, you }. 409 already_in_library (with itemId) when it is there already; 403 no_authority for a copy
 * of someone else's work.
 */
export const POST = artifactRoute('POST /api/library/items', 'game', libraryAddSchema, (body, _params, _media, headers) =>
  addTeamCopy({ ...body, timeZone: gameZone(headers) }),
);
