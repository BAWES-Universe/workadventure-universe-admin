import { artifactRoute } from '@/lib/artifact-http';
import { clearTeamCopyReports } from '@/lib/library-game';
import { libraryPersonSchema } from '@/lib/library-http';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/report/clear
 * Clears the reports of a copy once someone has looked. Needs Organize or Manage.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { cleared: true }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/report/clear', 'game', libraryPersonSchema, (body, params) => clearTeamCopyReports(params.id, body.person));
