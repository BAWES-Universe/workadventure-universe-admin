import { artifactRoute } from '@/lib/artifact-http';
import { reportTeamCopy } from '@/lib/library-game';
import { libraryPersonSchema } from '@/lib/library-http';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/report
 * A member tells the team's admins about a copy. It changes nothing about who can open it, and nothing goes outside the team.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { reported: true }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/report', 'game', libraryPersonSchema, (body, params) => reportTeamCopy(params.id, body.person));
