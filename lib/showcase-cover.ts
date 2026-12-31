import { publicShowcase, type ShowcaseAddress } from '@/lib/discover-page';
import { coverImage, format } from '@/lib/discover-cover-image';

/** The four covers a shared Showcase or collection link previews with. Only while it is open to anyone. */
export async function showcaseCover(page: ShowcaseAddress) {
  try {
    const { items } = await publicShowcase(page);
    if (items.length) return coverImage(items.map(item => ({ title: item.title, format: format(item.artifactKind ?? item.kind) })));
  } catch {
    // Closed or gone: no picture either way
  }
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
