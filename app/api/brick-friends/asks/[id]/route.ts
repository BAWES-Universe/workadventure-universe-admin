import { NextRequest, NextResponse } from 'next/server';
import { withOwner } from '@/lib/brick-friends/http';
import { askerStatus } from '@/lib/brick-friends/asks';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request, 'GET, OPTIONS') });
}
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withOwner(request, me => askerStatus(me, id));
}
