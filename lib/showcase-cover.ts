import { coverVersion, publicShowcase, type ShowcaseAddress } from '@/lib/discover-page';
import { coverImage } from '@/lib/discover-cover-image';

async function shown(page: ShowcaseAddress) {
  const { view, collection, items } = await publicShowcase(page);
  // A private universe's "Anyone" collection has no view, only its own title
  return { title: collection?.title ?? view!.universeName, items };
}

/** The four covers a shared Showcase or collection link previews with. Only while it is open to anyone, asked again after drawing. */
export async function showcaseCover(page: ShowcaseAddress) {
  try {
    const { title, items } = await shown(page);
    if (items.length) {
      const response = await coverImage(items, title);
      const fresh = await shown(page);
      if (fresh.title === title && coverVersion(fresh.items) === coverVersion(items)) return response;
    }
  } catch {
    // Closed or gone: no picture either way
  }
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
