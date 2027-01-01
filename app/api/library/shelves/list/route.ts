import { artifactRoute } from '@/lib/artifact-http';
import { libraryShelvesSchema } from '@/lib/library-http';
import { listShelves } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/shelves/list
 * The shelves of a Library: "Start here" first, then the named collections in order, with how many copies each shows.
 *
 * Auth: ADMIN_API_TOKEN. Body: { universeId, person }. Response: { shelves, you }.
 */
export const POST = artifactRoute('POST /api/library/shelves/list', 'game', libraryShelvesSchema, (body) => listShelves(body.universeId, body.person));
