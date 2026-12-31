import { galleryPage } from '@/lib/discover-page';

export const runtime = 'nodejs';
export function GET(request: Request, { params }: { params: Promise<{ universeId: string }> }) {
  return params.then(({ universeId }) => galleryPage(request, { showcase: universeId }));
}
