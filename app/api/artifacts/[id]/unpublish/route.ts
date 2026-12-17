import { measuredRoute } from '@/lib/artifact-analytics/routes';
import { viewerOnlySchema } from '@/lib/artifact-http';
import { unpublishArtifact } from '@/lib/artifact-service';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/unpublish
 * The owner takes the page back from everyone who has its link (Publish round 2): from the next look, a visitor is told it is not
 * there, one who has it open too, and nobody is shown the latest version in its place. The owner and the people in its chat still
 * open it as before. It stays shared by link, and may be published again at any time; for an older page whose link showed every
 * change, it ends that. It may be asked for again and again.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { viewer: { person, inChat, chat } }. There is no bot route: only the owner, in the
 * game, unpublishes.
 * Response: { artifact } with `published: null`. Only the owner: someone else who can open it gets 403, someone who cannot gets 404.
 * 409 not_shared: it is "Just you" or only for its chat, so there is nothing to unpublish.
 */
export const POST = measuredRoute('unpublish', 'POST /api/artifacts/:id/unpublish', 'game', viewerOnlySchema, (body, params) => unpublishArtifact(params.id, body.viewer));
