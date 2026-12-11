import { artifactRoute } from '@/lib/artifact-http';
import { libraryPersonSchema } from '@/lib/library-http';
import { restoreTeamCopy } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/restore
 * Give members access to a withdrawn team copy again. Needs Manage (the owner or an Administrator).
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { item }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/restore', 'game', libraryPersonSchema, (body, params) => restoreTeamCopy(params.id, body.person));
