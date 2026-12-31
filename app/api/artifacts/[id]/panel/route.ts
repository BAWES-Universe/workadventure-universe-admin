import { artifactRoute, viewerOnlySchema } from '@/lib/artifact-http';
import { readArtifactDiscover, readOwnArtifact } from '@/lib/artifact-service';
import { listLibraryTeams } from '@/lib/library-game';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/panel
 * The one answer the Share panel is drawn from, for the artifact's owner: who can open it and when it was published, its
 * latest version, where it stands on Discover (with the reason and the category), and each team Library: whether it is in
 * it, whether that copy is behind, and whether the next publish updates it.
 *
 * Auth: ADMIN_API_TOKEN. Body: { viewer }. Only the owner: someone else who can open it gets 403, anyone else 404.
 */
export const POST = artifactRoute('POST /api/artifacts/:id/panel', 'game', viewerOnlySchema, async (body, params) => {
  // Asked first: it refuses everyone but the owner before anything else is read
  const own = await readOwnArtifact(params.id, body.viewer);
  const [{ discover }, { teams }] = await Promise.all([
    readArtifactDiscover(params.id, body.viewer),
    listLibraryTeams({ person: body.viewer.person, artifactId: params.id }),
  ]);
  return { ...own, discover, teams };
});
