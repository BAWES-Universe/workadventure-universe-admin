import * as Sentry from '@sentry/nextjs';
import { artifactRoute, viewerOnlySchema } from '@/lib/artifact-http';
import { readArtifactDiscover, readOwnArtifact } from '@/lib/artifact-service';
import { listLibraryTeams } from '@/lib/library-game';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/panel
 * The one answer the Share panel is drawn from, for the artifact's owner: who can open it and when it was published, its
 * latest version, where it stands on Discover (with the reason and the category), and each team Library: whether it is in
 * it, whether that copy is behind, and whether the next publish updates it. `discover` is null when it could not be read.
 *
 * Auth: ADMIN_API_TOKEN. Body: { viewer }. Only the owner: someone else who can open it gets 403, anyone else 404.
 */
export const POST = artifactRoute('POST /api/artifacts/:id/panel', 'game', viewerOnlySchema, async (body, params) => {
  // Asked first: it refuses everyone but the owner before anything else is read
  const own = await readOwnArtifact(params.id, body.viewer);
  const [discover, { teams }] = await Promise.all([
    // Discover failing takes nothing else down with it. Null says "not known", which is never the same as "not listed"
    readArtifactDiscover(params.id, body.viewer).then(
      (answer) => answer.discover,
      (error) => {
        Sentry.captureException(error, { tags: { area: 'discover', route: 'artifactPanel' } });
        return null;
      },
    ),
    listLibraryTeams({ person: body.viewer.person, artifactId: params.id }),
  ]);
  return { ...own, discover, teams };
});
