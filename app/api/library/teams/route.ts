import { artifactRoute } from '@/lib/artifact-http';
import { listLibraryTeams } from '@/lib/library-game';
import { libraryTeamsSchema } from '@/lib/library-http';

export const runtime = 'nodejs';

/**
 * POST /api/library/teams
 * The Libraries this person is in, with how many people are in each, and the teams they left that keep copies they added.
 * With `artifactId` (their own), each team also says whether it has a team copy of it.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { person, artifactId? }
 * Response: { teams: [{ id, name, slug, members, copy? }], left: [{ id, name, items }] }. A guest hears 403 sign_in_required.
 */
export const POST = artifactRoute('POST /api/library/teams', 'game', libraryTeamsSchema, (body) => listLibraryTeams(body));
