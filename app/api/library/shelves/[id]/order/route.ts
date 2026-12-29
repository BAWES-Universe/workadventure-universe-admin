import { artifactRoute } from '@/lib/artifact-http';
import { libraryShelfOrderSchema } from '@/lib/library-http';
import { reorderShelf } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/shelves/:id/order
 * Put the copies on a shelf in the order given (exactly the ones on it). Needs Organize.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person, itemIds }. Response: { ordered: true }.
 */
export const POST = artifactRoute('POST /api/library/shelves/:id/order', 'game', libraryShelfOrderSchema, (body, params) =>
  reorderShelf({ shelfId: params.id, itemIds: body.itemIds, person: body.person }),
);
