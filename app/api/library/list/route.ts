import { artifactRoute } from '@/lib/artifact-http';
import { libraryListSchema } from '@/lib/library-http';
import { listTeamLibrary } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/list
 * The team Library of one Universe, for a member: newest first, one shelf in its order, or a search of this Library only.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { universeId, person, query?, shelfId?, offset?, includeWithdrawn? }
 * Response: { items, next, you }. Anyone who is not in the Library (a guest, a removed or banned member, someone who only
 * joined a world) hears 404, the same as for a Universe that does not exist.
 */
export const POST = artifactRoute('POST /api/library/list', 'game', libraryListSchema, (body) => listTeamLibrary(body));
