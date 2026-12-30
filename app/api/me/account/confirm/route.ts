import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { CONFIRM_PURPOSES, startConfirmation, type ConfirmPurpose } from '@/lib/account/fresh-sign-in';
import { fromOrbit, readBody, reply } from '@/lib/account/route';

export const runtime = 'nodejs';

/** POST /api/me/account/confirm {purpose} - the address of the window the person signs in again in. */
export async function POST(request: NextRequest) {
  if (!fromOrbit(request)) return reply({ error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return reply({ error: 'Unauthorized' }, 401);
  const { purpose } = await readBody(request);
  if (!CONFIRM_PURPOSES.includes(purpose as ConfirmPurpose)) return reply({ error: 'purpose must be file, download or delete' }, 400);
  try {
    return reply({ url: await startConfirmation(request, user.id, purpose as ConfirmPurpose) });
  } catch (error) {
    console.error('[Account] Could not start a sign-in:', error instanceof Error ? error.message : 'unknown');
    return reply({ error: 'Sign-in is not available right now. Try again.' }, 503);
  }
}
