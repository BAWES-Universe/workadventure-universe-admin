import { artifactRoute, mineSchema } from '@/lib/artifact-http';
import { makerOpens } from '@/lib/artifact-analytics/open-counts';

export const runtime = 'nodejs';

// A fixed, non-cacheable answer for the game's authenticated maker. No date or viewer queries.
export const POST = artifactRoute('POST /api/artifacts/[id]/opens', 'game', mineSchema,
  (body, { id }) => makerOpens(id, body.person));
