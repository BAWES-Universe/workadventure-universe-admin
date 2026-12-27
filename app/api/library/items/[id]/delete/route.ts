import { artifactRoute } from '@/lib/artifact-http';
import { libraryPersonSchema } from '@/lib/library-http';
import { deleteTeamCopy } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/delete
 * Remove a team copy for good, with its versions and files. The personal artifact it was copied from is not touched. Needs Manage (the owner or an Administrator).
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { deleted: true }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/delete', 'game', libraryPersonSchema, (body, params) => deleteTeamCopy(params.id, body.person));
