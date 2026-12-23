import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { emailSettingsChange, getEmailSettings, saveEmailSettings } from '@/lib/email-settings';
import { orbitUrl, signInConfirmsAddresses } from '@/lib/email-invitations';
import { failed } from '@/lib/universe-route';

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) return { response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  if (!user.isSuperAdmin) return { response: NextResponse.json({ error: 'Only a super admin sets invitation emails' }, { status: 403 }) };
  return { user };
}

/** What the screen shows. The keys never leave: only whether each is saved. */
async function view() {
  const { apiKey, webhookSecret, ...settings } = await getEmailSettings();
  const reports = await prisma.emailInvitation.findMany({
    where: { reportedAt: { not: null } },
    orderBy: { reportedAt: 'desc' },
    take: 50,
    select: {
      id: true,
      reportedAt: true,
      reportReason: true,
      message: true,
      universe: { select: { id: true, name: true } },
      invitedBy: { select: { id: true, name: true } },
    },
  });
  return {
    ...settings,
    signInConfirms: await signInConfirmsAddresses(),
    hasApiKey: !!apiKey,
    hasWebhookSecret: !!webhookSecret,
    webhookUrl: `${orbitUrl()}/api/email/events`,
    reports,
  };
}

// GET /api/admin/invitation-emails - How invitation emails are set, and what was reported. Super admins only.
export async function GET(request: NextRequest) {
  try {
    const caller = await superAdmin(request);
    if (caller.response) return caller.response;
    return NextResponse.json(await view(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failed(error, 'load invitation emails');
  }
}

// PUT /api/admin/invitation-emails - Change some of it. A key left out stays as it is.
export async function PUT(request: NextRequest) {
  try {
    const caller = await superAdmin(request);
    if (caller.response) return caller.response;
    const change = emailSettingsChange.parse(await request.json());
    await saveEmailSettings(change, caller.user.id);
    return NextResponse.json(await view());
  } catch (error) {
    return failed(error, 'save invitation emails');
  }
}
