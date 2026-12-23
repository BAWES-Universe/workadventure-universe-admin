import { NextRequest, NextResponse } from 'next/server';
import { corsHeaders } from '@/lib/cors';
import { asOwner } from '@/lib/website-http';
import { listChats } from '@/lib/website-brick';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** GET /api/bricks/:id/website/chats?before= - the visitors' chats, newest first. Auth: the Brick's owner. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const before = new Date(request.nextUrl.searchParams.get('before') ?? '');
  return asOwner(request, (userId) => listChats(id, userId, Number.isNaN(before.getTime()) ? undefined : before));
}
