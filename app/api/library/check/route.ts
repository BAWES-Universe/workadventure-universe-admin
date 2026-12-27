import { artifactRoute } from '@/lib/artifact-http';
import { libraryCheckSchema } from '@/lib/library-http';
import { checkTeamCopy } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/check
 * What Share may offer for ONE exact version of the person's own artifact before they confirm: Add, Update, or nothing (with the
 * reason). Read-only: nothing is written, no file is read and no address is made. For Update it names the team copy and its
 * latest version, so the person can preview that exact change.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { universeId, person, artifactId, version? }
 * Response: { action: "add" | "update" | "none", reason?, message?, version, itemId?, teamVersion?, you }. A guest hears 403
 * sign_in_required; anyone who is not in the Library hears 404, as for a Universe that does not exist; an artifact that is not
 * theirs is 404 No such artifact.
 */
export const POST = artifactRoute('POST /api/library/check', 'game', libraryCheckSchema, (body) => checkTeamCopy(body));
