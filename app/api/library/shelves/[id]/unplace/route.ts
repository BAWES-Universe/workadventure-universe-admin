import { artifactRoute } from '@/lib/artifact-http';
import { libraryShelfItemSchema } from '@/lib/library-http';
import { removeFromShelf } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/shelves/:id/unplace
 * Take a team copy off a shelf. Placement only: members can still open it. Withdrawing access is /api/library/items/:id/withdraw.
 * Needs Organize.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person, itemId }. Response: { removed: true }.
 */
export const POST = artifactRoute('POST /api/library/shelves/:id/unplace', 'game', libraryShelfItemSchema, (body, params) =>
  removeFromShelf({ shelfId: params.id, itemId: body.itemId, person: body.person }),
);
