import { artifactRoute } from '@/lib/artifact-http';
import { libraryPersonSchema } from '@/lib/library-http';
import { listTeamCopyVersions } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/versions
 * The versions of a team copy, newest first. Members only.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { versions }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/versions', 'game', libraryPersonSchema, (body, params) => listTeamCopyVersions(params.id, body.person));
