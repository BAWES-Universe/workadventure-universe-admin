import { artifactRoute } from '@/lib/artifact-http';
import { libraryItemSchema } from '@/lib/library-http';
import { openTeamCopy } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/open
 * Open a team copy for a member: its newest version (or the one asked for) and, for a page, an address for this one opening
 * served by Orbit (GET /af/...), which keeps asking whether the person is still in the Library.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person, version? }. Response: { item, version: { ..., url, urlExpiresAt?, content }, you }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/open', 'game', libraryItemSchema, (body, params) => openTeamCopy(params.id, body.person, body.version));
