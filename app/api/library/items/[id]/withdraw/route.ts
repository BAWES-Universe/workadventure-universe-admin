import { artifactRoute } from '@/lib/artifact-http';
import { libraryPersonSchema } from '@/lib/library-http';
import { withdrawTeamCopy } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/withdraw
 * Withdraw access to a team copy: nobody opens it until it is restored, and every open address stops. Needs Manage (the owner or an Administrator). This is
 * not taking it off a shelf, which never changes who may open it.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { item }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/withdraw', 'game', libraryPersonSchema, (body, params) => withdrawTeamCopy(params.id, body.person));
