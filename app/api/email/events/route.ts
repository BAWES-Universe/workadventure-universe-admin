import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { emailHash } from '@/lib/email-invitations';
import { signedByMailService } from '@/lib/email-send';
import { getEmailSettings } from '@/lib/email-settings';

// POST /api/email/events - The mail service's reports (its webhook). A bounce shows on the waiting invitation; a spam
// complaint also stops emails to that address. Nothing is done with a report that isn't signed with our secret.
export async function POST(request: NextRequest) {
  const { webhookSecret } = await getEmailSettings();
  const body = await request.text();
  if (!webhookSecret || !signedByMailService(webhookSecret, request.headers, body)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let event: { type?: unknown; data?: { email_id?: unknown } };
  try {
    event = JSON.parse(body);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const messageId = typeof event?.data?.email_id === 'string' ? event.data.email_id : null;
  const failed = event?.type === 'email.bounced' || event?.type === 'email.failed';
  const complained = event?.type === 'email.complained';
  if (messageId && (failed || complained)) {
    const invitation = await prisma.emailInvitation.findFirst({ where: { providerMessageId: messageId }, select: { id: true, email: true } });
    if (invitation && failed) await prisma.emailInvitation.update({ where: { id: invitation.id }, data: { deliveryFailedAt: new Date() } });
    if (invitation && complained) {
      const hash = emailHash(invitation.email);
      await prisma.emailOptOut.upsert({ where: { emailHash: hash }, create: { emailHash: hash, source: 'complaint' }, update: {} });
    }
  }
  return NextResponse.json({ success: true });
}
