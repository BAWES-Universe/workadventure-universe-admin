import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { emailHash, normalizeEmail, signedLink } from '@/lib/email-invitations';

// POST /api/email/stop?a=<address>&s=<signature> - "Don't email me again", from the page the email links to and from
// a mail app's own unsubscribe button (RFC 8058). No sign-in: the signature says the address got one of our emails.
// Only a POST does it, because mail scanners open links.
export async function POST(request: NextRequest) {
  const address = normalizeEmail(Buffer.from(request.nextUrl.searchParams.get('a') ?? '', 'base64url').toString());
  const signature = request.nextUrl.searchParams.get('s') ?? '';
  if (!address || !signedLink('opt-out', address, signature)) return NextResponse.json({ error: 'This link doesn’t work' }, { status: 400 });
  const hash = emailHash(address);
  await prisma.emailOptOut.upsert({ where: { emailHash: hash }, create: { emailHash: hash, source: 'link' }, update: {} });
  return NextResponse.json({ success: true });
}
