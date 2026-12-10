import { artifactRoute, viewerOnlySchema } from '@/lib/artifact-http';
import { readArtifactDiscover } from '@/lib/artifact-service';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/discover/status
 * Where an artifact stands on Discover, for its owner only: { discover: { on, state, version, reason, shelf } }. Writes nothing.
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { viewer }.
 */
export const POST = artifactRoute('POST /api/artifacts/:id/discover/status', 'game', viewerOnlySchema, (body, params) => readArtifactDiscover(params.id, body.viewer));
