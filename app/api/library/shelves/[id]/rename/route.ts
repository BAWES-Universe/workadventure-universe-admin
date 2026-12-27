import { artifactRoute } from '@/lib/artifact-http';
import { libraryShelfRenameSchema } from '@/lib/library-http';
import { renameShelf } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/shelves/:id/rename
 * Rename a collection ("Start here" keeps its name). Needs Organize.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person, name }. Response: { shelf }.
 */
export const POST = artifactRoute('POST /api/library/shelves/:id/rename', 'game', libraryShelfRenameSchema, (body, params) =>
  renameShelf({ shelfId: params.id, person: body.person, name: body.name }),
);
