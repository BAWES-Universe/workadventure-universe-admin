import { galleryRoute } from '@/lib/discover-gallery';
import { collections } from '@/lib/discover-collections';

export const runtime = 'nodejs';
export const POST = galleryRoute(collections);
