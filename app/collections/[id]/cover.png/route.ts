import { publicCollection } from '@/lib/discover-collections';
import { coverImage, format } from '@/lib/discover-cover-image';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /collections/:id/cover.png — the four covers a shared collection previews with. Only while the collection is public. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { entries } = await publicCollection((await params).id);
    if (entries.length) return coverImage(entries.map(item => ({ title: item.title, format: format(item.artifactKind ?? item.kind) })));
  } catch {
    // Gone or private: no picture either way
  }
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
