import { artifactRoute } from '@/lib/artifact-http';
import { libraryShelfCreateSchema } from '@/lib/library-http';
import { createShelf } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/shelves
 * Make a named collection. Needs Organize.
 *
 * Auth: ADMIN_API_TOKEN. Body: { universeId, person, name }. Response: { shelf }.
 */
export const POST = artifactRoute('POST /api/library/shelves', 'game', libraryShelfCreateSchema, (body) => createShelf(body));
