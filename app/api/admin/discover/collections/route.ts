import type { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { GalleryError, galleryResponse, readGallery } from '@/lib/discover-gallery';
import { adminCollections } from '@/lib/discover-collections';

export const runtime = 'nodejs';
export function POST(request: NextRequest) {
  return galleryResponse(async () => {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) throw new GalleryError('forbidden', 403);
    return adminCollections(user.id, await readGallery(request));
  });
}
