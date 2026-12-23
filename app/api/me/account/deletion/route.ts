import { NextRequest } from 'next/server';
import { getAccountSession, getSessionUser } from '@/lib/auth-session';
import { takeProof } from '@/lib/account/fresh-sign-in';
import { keepAccount, MESSAGE_CHOICES, requestDeletion, sharedThings, type MessageChoice } from '@/lib/account/leaving';
import { isSuperAdmin } from '@/lib/super-admin';
import { fromOrbit, readBody, reply, SIGN_IN_AGAIN } from '@/lib/account/route';

export const runtime = 'nodejs';

/**
 * POST /api/me/account/deletion {proof, messages: 'keep' | 'erase'} - "Delete my account" (Orbit #509). The person has to
 * choose what happens to their messages: there is no default.
 */
export async function POST(request: NextRequest) {
  if (!fromOrbit(request)) return reply({ error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return reply({ error: 'Unauthorized' }, 401);
  const { proof, messages } = await readBody(request);
  if (!MESSAGE_CHOICES.includes(messages as MessageChoice)) return reply({ error: 'Choose what happens to your messages: keep or erase.', code: 'choose_messages' }, 400);
  // An address on the administrator list runs Orbit for whoever signs in with it: its account stays until it is taken off
  if (isSuperAdmin(user.email)) return reply({ error: 'This account is an Orbit administrator. Take its email off the administrator list first.', code: 'administrator' }, 409);
  // Looked at first, so a sign-in is not used up on a request that cannot be taken
  const shared = await sharedThings(user.id);
  if (shared.length > 0) return reply({ error: 'Hand these on or delete them first.', code: 'shared', blocked: shared }, 409);
  if (!(await takeProof(request, user.id, 'delete', proof))) return reply(SIGN_IN_AGAIN, 403);
  const done = await requestDeletion(user.id, messages as MessageChoice);
  if (!done.ok) return reply({ error: 'Hand these on or delete them first.', code: 'shared', blocked: done.shared }, 409);
  return reply({ goneOn: done.dueAt });
}

/** DELETE /api/me/account/deletion - "Keep my account". Only this undoes a request; signing in alone never does. */
export async function DELETE(request: NextRequest) {
  if (!fromOrbit(request)) return reply({ error: 'Origin not allowed' }, 403);
  const user = await getAccountSession(request);
  if (!user) return reply({ error: 'Unauthorized' }, 401);
  if (!(await keepAccount(user.id))) return reply({ error: 'There is nothing to take back any more.' }, 409);
  return reply({ kept: true });
}
