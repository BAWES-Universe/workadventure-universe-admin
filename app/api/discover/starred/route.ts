import { z } from 'zod';
import { discoverRoute, viewerSchema, pageFields } from '@/lib/discover-http';
import { discoverStarred } from '@/lib/discover-stars';

export const runtime = 'nodejs';
export const POST = discoverRoute(z.object({ viewer: viewerSchema, ...pageFields }).strict(), (body, userId) => discoverStarred(body, userId), 'member');
