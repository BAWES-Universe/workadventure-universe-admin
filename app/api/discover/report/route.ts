import { z } from 'zod';
import { MAX_SUMMARY_LENGTH } from '@/lib/artifacts';
import { REPORT_REASONS } from '@/lib/discover-case-words';
import { reportListing } from '@/lib/discover-cases';
import { discoverId, discoverRoute, viewerSchema } from '@/lib/discover-http';

export const runtime = 'nodejs';

const report = z.object({
  viewer: viewerSchema,
  listingId: discoverId,
  reason: z.enum(REPORT_REASONS),
  text: z.string().trim().max(MAX_SUMMARY_LENGTH).refine((value) => !value.includes('\0')).optional(),
}).strict();

export const POST = discoverRoute(report, (body, userId) => reportListing(body.listingId, userId, body.reason, body.text), 'member');
