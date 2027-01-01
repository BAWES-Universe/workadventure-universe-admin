import { galleryRoute } from '@/lib/discover-gallery';
import { makers } from '@/lib/discover-makers';

export const runtime = 'nodejs';
export const POST = galleryRoute(makers);
