import { galleryRoute } from '@/lib/discover-gallery';
import { showcases } from '@/lib/showcase';

export const runtime = 'nodejs';
export const POST = galleryRoute((viewer, input) => showcases(viewer, input));
