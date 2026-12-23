import { NextRequest, NextResponse } from 'next/server';
import { corsHeaders } from '@/lib/cors';
import { asOwner } from '@/lib/website-http';
import { askForReplies } from '@/lib/website-brick';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bricks/:id/website/ask-for-more { lang? } - "Ask for more" when the owner's Universe AI replies ran out and the
 * website can't answer (item 73). Only a request: the Universe team sees it with the other asks; no debt and no grant.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as { lang?: unknown } | null;
  return asOwner(request, (userId) => askForReplies(id, userId, body?.lang === 'ar' ? 'ar' : 'en'));
}
