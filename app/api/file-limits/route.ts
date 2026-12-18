import { NextResponse } from 'next/server';
import { fileValues } from '@/lib/file-limits';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };

// Anonymous numerical configuration for the Game, uploader and bot server, including guest chat.
export async function GET() {
  try {
    return NextResponse.json({ values: await fileValues() }, { headers });
  } catch {
    return NextResponse.json({ error: 'FILE_LIMITS_UNAVAILABLE' }, { status: 503, headers });
  }
}
