import type { NextRequest } from 'next/server';
import { preflight, reply, signedIn } from '@/lib/brick-page/http';
import { forViewer } from '@/lib/brick-page/read';
import { change, edit } from '@/lib/brick-page/write';

export const runtime = 'nodejs';
export const OPTIONS = preflight;

export function GET(request: NextRequest) {
  return signedIn(request, async viewer => {
    const id = request.nextUrl.searchParams.get('id');
    return reply(request, { page: id ? await forViewer(viewer).page(id) : null });
  });
}

export function POST(request: NextRequest) {
  return signedIn(request, async viewer => {
    const body = edit.safeParse(await request.json().catch(() => null));
    if (!body.success || !(await change(viewer, body.data))) return reply(request, { page: null }, 404);
    return reply(request, { page: await forViewer(viewer).page(body.data.id) });
  });
}
