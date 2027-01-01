import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { canSend, getEmailSettings } from '@/lib/email-settings';
import { LIMIT_WORDS, LimitReached, sendAgain, stillThere } from '@/lib/email-invitations';
import { inviteRefusal } from '@/lib/invite-grant';
import { allows, reachOf, type Access } from '@/lib/role-access';
import { badRequest, failed, needs, universeContext } from '@/lib/universe-route';

type Params = { params: Promise<{ id: string; invitationId: string }> };

/** The waiting invitation, for someone who may invite and remove in every world it names. */
async function waitingInvitation(universeId: string, invitationId: string, access: Access) {
  const invitation = await prisma.emailInvitation.findFirst({ where: { id: invitationId, universeId } });
  if (!invitation) return { response: NextResponse.json({ error: 'Invitation not found' }, { status: 404 }) };
  if (invitation.status !== 'pending') return { response: badRequest('This invitation has been answered') };
  if (!allows(access, 'INVITE_AND_REMOVE', reachOf(invitation))) return { response: needs('Invite and remove people in every world it names') };
  return { invitation };
}

// DELETE /api/admin/universes/[id]/email-invitations/[invitationId] - Take it back: the emailed link stops working
export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    const { id, invitationId } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const found = await waitingInvitation(id, invitationId, context.access);
    if (found.response) return found.response;
    await prisma.emailInvitation.updateMany({
      where: { id: found.invitation.id, status: 'pending' },
      data: { status: 'cancelled', respondedAt: new Date() },
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    return failed(error, 'cancel invitation');
  }
}

// POST /api/admin/universes/[id]/email-invitations/[invitationId] - Send again: a new link and a new expiry
export async function POST(request: NextRequest, { params }: Params) {
  try {
    const { id, invitationId } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const found = await waitingInvitation(id, invitationId, context.access);
    if (found.response) return found.response;
    // It goes out in the sender's name, so they must be allowed to offer all of it
    const { invitation } = found;
    // A world deleted since is left out; the invitation stays good for the others
    const worlds = await stillThere(prisma, invitation);
    if (!worlds.allWorlds && worlds.worldIds.length === 0) return badRequest('The worlds it named are gone. Cancel it and invite again.');
    const refusal = await inviteRefusal(prisma, id, context.access, invitation.roleIds, worlds);
    if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });
    const settings = await getEmailSettings();
    if (!canSend(settings)) return badRequest('Invitations by email aren’t set up yet.');
    if (!(await sendAgain(invitation, context.user.id, settings, worlds, request.headers?.get('accept-language')?.toLowerCase().startsWith('ar')))) return badRequest('This invitation has been answered');
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof LimitReached) return NextResponse.json({ error: LIMIT_WORDS[error.limit] }, { status: 429 });
    return failed(error, 'send the invitation again');
  }
}
