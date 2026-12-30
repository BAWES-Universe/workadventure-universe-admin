import { coverImage, format } from '@/lib/discover-cover-image';
import { askedVersion } from '@/lib/public-artifact-page';
import { openByLink } from '@/lib/artifact-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /a/:id/cover.png — the picture a pasted link previews with. It is made from the title and kind alone, and only for what the link itself
 * would show right now: anything else answers as if nothing is there. `?v=` asks for the version a versioned page shows.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const version = askedVersion(new URL(request.url).searchParams.get('v') ?? undefined);
  const { id } = await params;
  if (version >= 0) {
    try {
      const view = version === 0 ? await openByLink(id) : await openByLink(id, undefined, version);
      return coverImage([{ title: view.title, format: format(view.kind) }]);
    } catch {
      // Gone, private or broken: no picture either way
    }
  }
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
