import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { emailHash, signedLink } from '@/lib/email-invitations';
import { failed } from '@/lib/universe-route';

const bodySchema = z.object({ reason: z.string().trim().max(500).optional() });

// POST /api/email/report?i=<invitation>&s=<signature> - "Report this invitation": it is withdrawn, the address gets no
// more invitation emails, and super admins see the report. No sign-in, and only a POST does it.
export async function POST(request: NextRequest) {
  try {
    const id = request.nextUrl.searchParams.get('i') ?? '';
    if (!signedLink('report', id, request.nextUrl.searchParams.get('s') ?? '')) {
      return NextResponse.json({ error: 'This link doesn’t work' }, { status: 400 });
    }
    const { reason } = bodySchema.parse(await request.json().catch(() => ({})));
    const invitation = await prisma.emailInvitation.findUnique({ where: { id }, select: { email: true, status: true, reportedAt: true } });
    // Gone with its universe: nothing left to report, and nothing more will be sent from it
    if (!invitation) return NextResponse.json({ success: true });
    const hash = emailHash(invitation.email);
    await prisma.$transaction([
      prisma.emailOptOut.upsert({ where: { emailHash: hash }, create: { emailHash: hash, source: 'report' }, update: { source: 'report' } }),
      prisma.emailInvitation.update({
        where: { id },
        data: {
          reportedAt: invitation.reportedAt ?? new Date(),
          ...(reason ? { reportReason: reason } : {}),
          ...(invitation.status === 'pending' ? { status: 'cancelled', respondedAt: new Date() } : {}),
        },
      }),
    ]);
    return NextResponse.json({ success: true });
  } catch (error) {
    return failed(error, 'report the invitation');
  }
}
