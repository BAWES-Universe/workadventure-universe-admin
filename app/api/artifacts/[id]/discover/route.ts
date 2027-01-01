import { artifactRoute, discoverSchema } from '@/lib/artifact-http';
import { setArtifactDiscover } from '@/lib/artifact-service';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/discover
 * The owner's "On Discover" setting and shelf for an artifact (Discover listing core). Body: { viewer, on?, shelf?, second?, tags? }: `on` turns the setting
 * on or off; `shelf` and `second` are "auto" (Universe chooses), "none" or a shelf id; `tags` is "auto" or up to five tags. Setting it on sends nothing anywhere: the version that is
 * published now becomes a candidate and waits as Checking until a check answers. A new version takes the old listing off at once.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Only the owner: someone else who can open it gets 403, someone who cannot gets 404.
 * Response: { discover: { on, state, version, reason, shelf, second, tags } }.
 */
export const POST = artifactRoute('POST /api/artifacts/:id/discover', 'game', discoverSchema, (body, params) =>
  setArtifactDiscover(params.id, body.viewer, { on: body.on, shelf: body.shelf, second: body.second, tags: body.tags }),
);
