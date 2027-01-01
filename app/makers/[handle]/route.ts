import { galleryPage } from '@/lib/discover-page';

export const runtime = 'nodejs';
export function GET(request: Request, { params }: { params: Promise<{ handle: string }> }) {
  return params.then(value => galleryPage(request, value));
}
