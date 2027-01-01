import { NextRequest, NextResponse } from 'next/server';
import { corsHeaders } from '@/lib/cors';
import { asOwner } from '@/lib/website-http';
import { carryOn, readChat } from '@/lib/website-brick';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** GET /api/bricks/:id/website/chats/:visitorId - one visitor's chat. Auth: the Brick's owner. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string; visitorId: string }> }) {
  const { id, visitorId } = await params;
  return asOwner(request, (userId) => readChat(id, userId, visitorId));
}

/** POST - "Let <Brick> carry on": the request for a person is dealt with. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; visitorId: string }> }) {
  const { id, visitorId } = await params;
  return asOwner(request, (userId) => carryOn(id, userId, visitorId));
}
