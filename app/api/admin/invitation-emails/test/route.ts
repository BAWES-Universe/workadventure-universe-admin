import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { sendEmail } from '@/lib/email-send';
import { canSend, getEmailSettings } from '@/lib/email-settings';
import { badRequest, failed } from '@/lib/universe-route';

// POST /api/admin/invitation-emails/test - One plain email to the super admin's own address, to prove the key and
// the sending address work.
export async function POST(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!user.isSuperAdmin) return NextResponse.json({ error: 'Only a super admin sets invitation emails' }, { status: 403 });
    const settings = await getEmailSettings();
    if (!canSend(settings)) return badRequest('Save the key and the sending address first.');
    if (!user.email) return badRequest('Your account has no email address.');
    const ar = request.headers?.get('accept-language')?.toLowerCase().startsWith('ar');
    const text = ar ? 'رسائل الدعوة تعمل.' : 'Invitation emails work.';
    const sent = await sendEmail(settings.apiKey, {
      from: settings.from,
      to: user.email,
      subject: ar ? 'رسالة تجريبية من Universe' : 'Universe test email',
      html: ar ? `<p dir="rtl">${text}</p>` : `<p>${text}</p>`,
      text,
      key: `test/${randomUUID()}`,
    });
    if (!sent.ok) return NextResponse.json({ error: `Not sent: ${sent.reason}` }, { status: 502 });
    return NextResponse.json({ to: user.email });
  } catch (error) {
    return failed(error, 'send a test email');
  }
}
