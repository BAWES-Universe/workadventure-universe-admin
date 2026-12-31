import { galleryPage } from '@/lib/discover-page';

export const runtime = 'nodejs';
export function GET(request: Request, { params }: { params: Promise<{ universeId: string; collectionId: string }> }) {
  return params.then(({ universeId, collectionId }) => galleryPage(request, { showcase: universeId, collectionId }));
}
