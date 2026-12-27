import { artifactRoute } from '@/lib/artifact-http';
import { libraryPersonSchema } from '@/lib/library-http';
import { deleteShelf } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/shelves/:id/delete
 * Remove a collection. What was on it stays in the Library and stays open to every member. Needs Organize.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person }. Response: { deleted: true }.
 */
export const POST = artifactRoute('POST /api/library/shelves/:id/delete', 'game', libraryPersonSchema, (body, params) => deleteShelf({ shelfId: params.id, person: body.person }));
