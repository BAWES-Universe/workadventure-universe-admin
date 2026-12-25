import { NextRequest, NextResponse } from 'next/server';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) });
}

/** Discovery now requires the owner's Check connection tap in Apps. Registration is separate. */
export async function GET(request: NextRequest) {
  return NextResponse.json({ error: 'Open Apps to check this connection.', check: '/apps/check' }, { status: 409, headers: corsHeaders(request) });
}
