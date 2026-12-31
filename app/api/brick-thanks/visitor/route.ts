import { type NextRequest, NextResponse } from 'next/server';
import { validateServiceToken } from '@/lib/service-tokens';
import { prisma } from '@/lib/db';
import { completed, receipt } from '@/lib/brick-thanks/service';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  if (!validateServiceToken(request)) return NextResponse.json({ ok: false }, { status: 401 });
  const body = completed.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ ok: false }, { status: 400 });
  try {
    await prisma.$executeRaw(receipt(body.data));
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false, retry: true }, { status: 503 });
  }
}
