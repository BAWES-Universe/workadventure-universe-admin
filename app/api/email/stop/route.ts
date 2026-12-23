import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { signedLink } from '@/lib/email-invitations';

// POST /api/email/stop?h=<keyed hash of the address>&s=<signature> - "Don't email me again", from the page the email links to and from
// a mail app's own unsubscribe button (RFC 8058). No sign-in: the signature says the address got one of our emails.
// Only a POST does it, because mail scanners open links.
export async function POST(request: NextRequest) {
  const hash = request.nextUrl.searchParams.get('h') ?? '';
  const signature = request.nextUrl.searchParams.get('s') ?? '';
  if (!hash || !signedLink('opt-out', hash, signature)) return NextResponse.json({ error: 'This link doesn’t work' }, { status: 400 });
  await prisma.emailOptOut.upsert({ where: { emailHash: hash }, create: { emailHash: hash, source: 'link' }, update: {} });
  return NextResponse.json({ success: true });
}
