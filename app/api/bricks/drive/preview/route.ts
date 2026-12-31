import { NextRequest, NextResponse } from 'next/server';
import { brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { previewFile, previewForm } from '@/lib/file-preview';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// A signed-in sender or the Drive owner. Readers of chat files never ask Orbit to convert.
export async function POST(request: NextRequest) {
  const headers = { ...corsHeaders(request), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const input = await previewForm(request);
    const image = input && await previewFile(owner.userId, input, request.signal);
    if (image) return new NextResponse(new Uint8Array(image), { headers: { ...headers, 'Content-Type': 'image/webp' } });
  } catch {
    // Names, contents, service URLs and conversion details never belong to request logs.
  }
  return new NextResponse(null, { status: 204, headers });
}
