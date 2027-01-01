import { z } from 'zod';
import { discoverRoute, viewerSchema, pageFields, discoverId } from '@/lib/discover-http';
import { discoverPage } from '@/lib/discover-browse';

export const runtime = 'nodejs';
export const POST = discoverRoute(
  z
    .object({
      viewer: viewerSchema,
      ...pageFields,
      shelf: discoverId.default('new'),
      format: z.enum(['app', 'page', 'svg', 'markdown', 'brick_template']).optional(),
      search: z
        .string()
        .trim()
        .max(500)
        .refine((value) => !value.includes('\0'))
        .optional(), // artifact-http.makeSchema title input
    })
    .strict(),
  (body, userId) => discoverPage(body, userId),
);
