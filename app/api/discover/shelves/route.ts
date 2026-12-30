import { z } from 'zod';
import { discoverRoute, viewerSchema } from '@/lib/discover-http';
import { playerShelves } from '@/lib/discover-browse';

export const runtime = 'nodejs';
export const POST = discoverRoute(z.object({ viewer: viewerSchema }).strict(), () => playerShelves());
