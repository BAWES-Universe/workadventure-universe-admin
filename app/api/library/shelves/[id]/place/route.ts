import { artifactRoute } from '@/lib/artifact-http';
import { libraryShelfItemSchema } from '@/lib/library-http';
import { placeOnShelf } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/shelves/:id/place
 * Show a team copy on a shelf (last place). Only where it is shown: who may open it does not change. Needs Organize.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person, itemId }. Response: { placed: true }.
 */
export const POST = artifactRoute('POST /api/library/shelves/:id/place', 'game', libraryShelfItemSchema, (body, params) =>
  placeOnShelf({ shelfId: params.id, itemId: body.itemId, person: body.person }),
);
