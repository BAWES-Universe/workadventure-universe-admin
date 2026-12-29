import { artifactRoute, versionParam, viewerOnlySchema } from '@/lib/artifact-http';
import { readVersionPicture } from '@/lib/artifact-service';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/versions/:number/picture
 * The picture of one version for its chat card, taken the first time it is asked for. Not counted as opening it.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { viewer: { person, inChat, chat } }
 * Response: { createdAt, picture: url | null }. Only for someone who may open it.
 */
export const POST = artifactRoute('POST /api/artifacts/:id/versions/:number/picture', 'game', viewerOnlySchema, (body, params) =>
  readVersionPicture(params.id, versionParam(params.number), body.viewer),
);
