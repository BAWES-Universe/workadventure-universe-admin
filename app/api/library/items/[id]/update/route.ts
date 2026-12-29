import { artifactRoute, gameZone } from '@/lib/artifact-http';
import { libraryUpdateSchema } from '@/lib/library-http';
import { updateTeamCopy } from '@/lib/library-service';

export const runtime = 'nodejs';

/**
 * POST /api/library/items/:id/update
 * Update team copy: a new version of it from a version of the original that the person who added it picks (always named: never
 * "the latest at the moment the server looks"). Never automatic, and nobody else does it.
 *
 * Auth: ADMIN_API_TOKEN. Body: { person, version, teamVersion? } (teamVersion = the team copy's latest version that the person was shown; if it moved since, 409 stale_version). Response: { item, version, you }.
 */
export const POST = artifactRoute('POST /api/library/items/:id/update', 'game', libraryUpdateSchema, (body, params, _media, headers) =>
  updateTeamCopy({ itemId: params.id, person: body.person, version: body.version, teamVersion: body.teamVersion, timeZone: gameZone(headers) }),
);
