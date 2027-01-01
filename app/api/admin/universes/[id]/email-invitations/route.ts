import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { canSend, getEmailSettings } from '@/lib/email-settings';
import { LIMIT_WORDS, LimitReached, createEmailInvitation, emailAddress, normalizeEmail, signInConfirmsAddresses } from '@/lib/email-invitations';
import { inviteRefusal } from '@/lib/invite-grant';
import { badRequest, failed, scopeSchema, universeContext } from '@/lib/universe-route';

const inviteSchema = z.object({
  email: emailAddress,
  /** Roles on top of Member, which everyone who joins has. */
  roleIds: z.array(z.string().uuid()).max(50).default([]),
  worlds: scopeSchema,
  message: z.string().trim().max(500).optional(),
});

const ALREADY = 'That address already has an invitation. Send it again from the list.';

// POST /api/admin/universes/[id]/email-invitations - Invite an email address. The answer is the same whether or not
// the address has an account: nothing here looks.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const { access, user } = context;

    const data = inviteSchema.parse(await request.json());
    const roleIds = [...new Set(data.roleIds)];
    const refusal = await inviteRefusal(prisma, id, access, roleIds, data.worlds);
    if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });
    if (user.email && normalizeEmail(user.email) === data.email) return badRequest('That’s your own address.');

    const settings = await getEmailSettings();
    if (!canSend(settings) || !(await signInConfirmsAddresses())) return badRequest('Invitations by email aren’t set up yet.');

    const waiting = await prisma.emailInvitation.findFirst({
      where: { universeId: id, email: data.email, status: 'pending', expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (waiting) return badRequest(ALREADY);

    const invitation = await createEmailInvitation(
      { universeId: id, email: data.email, inviterId: user.id, roleIds, worlds: data.worlds, message: data.message || null },
      settings,
      request.headers?.get('accept-language')?.toLowerCase().startsWith('ar'),
    );
    return NextResponse.json({ invitation: { id: invitation.id, expiresAt: invitation.expiresAt } }, { status: 201 });
  } catch (error) {
    if (error instanceof LimitReached) return NextResponse.json({ error: LIMIT_WORDS[error.limit] }, { status: 429 });
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') return badRequest(ALREADY);
    return failed(error, 'invite by email');
  }
}
