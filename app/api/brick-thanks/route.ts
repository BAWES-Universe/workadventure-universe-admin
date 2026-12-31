import type { NextRequest } from 'next/server';
import { preflight, reply, signedIn } from '@/lib/brick-page/http';
import { choice, decide, offers } from '@/lib/brick-thanks/service';

export const runtime = 'nodejs';
export const OPTIONS = preflight;

export function GET(request: NextRequest) {
  return signedIn(request, async viewer => {
    const id = request.nextUrl.searchParams.get('botId');
    return reply(request, { offers: id ? await offers(viewer, id) : [] });
  });
}

export function POST(request: NextRequest) {
  return signedIn(request, async viewer => {
    const parsed = choice.safeParse(await request.json().catch(() => null));
    const ok = parsed.success && await decide(viewer, parsed.data);
    return reply(request, { ok }, ok ? 200 : 404);
  });
}
