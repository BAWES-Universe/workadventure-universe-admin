import { publicCollection } from '@/lib/discover-collections';
import { coverImage } from '@/lib/discover-cover-image';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /collections/:id/cover.png — the four covers a shared collection previews with. Only while the collection is public. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const {id}=await params;
    const {entries,title}=await publicCollection(id);
    if (entries.length) {
      const response=await coverImage(entries,title);
      const fresh=await publicCollection(id);
      const signature=(rows:typeof entries)=>JSON.stringify(rows.slice(0,4).map(e=>[e.subjectId,e.version,e.pictures?.card]));
      if (fresh.title===title && signature(fresh.entries)===signature(entries)) return response;
    }
  } catch {
    // Gone or private: no picture either way
  }
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
