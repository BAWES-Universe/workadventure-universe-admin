import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { confirmAddressUrl } from '@/lib/confirm-address';
import { claimByToken } from '@/lib/email-invitations';
import { failed } from '@/lib/universe-route';

const bodySchema = z.object({ token: z.string().min(20).max(100) });

// POST /api/memberships/email-invitations/claim - The person who opened an emailed link, signed in. Ties the
// invitation to them when their sign-in address is the invited one; accepting is a separate press.
export async function POST(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { token } = bodySchema.parse(await request.json());
    const claim = await claimByToken(token, user.id);
    if (claim.ok) return NextResponse.json({ id: claim.id });
    if (claim.why === 'other_address') return NextResponse.json({ why: claim.why, email: claim.email, signedInAs: user.email }, { status: 403 });
    if (claim.why === 'unverified') return NextResponse.json({ why: claim.why, email: claim.email, confirmUrl: confirmAddressUrl() }, { status: 403 });
    return NextResponse.json({ why: claim.why }, { status: claim.why === 'expired' ? 410 : 404 });
  } catch (error) {
    return failed(error, 'open the invitation');
  }
}
