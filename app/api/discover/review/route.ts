import { z } from 'zod';
import { askForReview } from '@/lib/discover-cases';
import { discoverId, discoverRoute, viewerSchema } from '@/lib/discover-http';

export const runtime = 'nodejs';

const review = z.object({ viewer: viewerSchema, itemId: discoverId }).strict();

export const POST = discoverRoute(review, (body, userId) => askForReview(body.itemId, userId), 'member');
