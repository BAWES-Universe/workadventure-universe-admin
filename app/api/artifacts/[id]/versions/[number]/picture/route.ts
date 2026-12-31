import { z } from 'zod';
import { artifactRoute, versionParam, viewerOnlySchema, publicLine } from '@/lib/artifact-http';
import { readVersionPicture, editVersionPicture } from '@/lib/artifact-service';

export const runtime = 'nodejs';

const ask = viewerOnlySchema.extend({locale:z.enum(['ar','en']).optional()});
export const POST = artifactRoute('POST /api/artifacts/:id/versions/:number/picture', 'game', ask, (body, params) =>
  readVersionPicture(params.id, versionParam(params.number), body.viewer,undefined,body.locale),
);
const edit = ask.extend({
  line: publicLine, choice:z.enum(['auto','moment1','moment2','moment3','own']).optional(),image:z.string().optional(),
  // The Brick's offered description that Share has now shown
  seenSuggestion: z.string().max(4096).optional(),
}).strict();
export const PUT = artifactRoute('PUT /api/artifacts/:id/versions/:number/picture', 'game', edit, (body, params) =>
  editVersionPicture(params.id, versionParam(params.number), body.viewer, body), {bodyBytes:14*1024*1024},
);
