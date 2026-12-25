import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { takeProof } from '@/lib/account/fresh-sign-in';
import { requestFile } from '@/lib/account/file';
import { fromOrbit, readBody, reply, SIGN_IN_AGAIN } from '@/lib/account/route';

export const runtime = 'nodejs';

/** POST /api/me/account/file {proof} - "Make my file" (Orbit #508). The sweep makes it; a notice says when it is ready. */
export async function POST(request: NextRequest) {
  if (!fromOrbit(request)) return reply({ error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return reply({ error: 'Unauthorized' }, 401);
  const { proof } = await readBody(request);
  if (!(await takeProof(request, user.id, 'file', proof))) return reply(SIGN_IN_AGAIN, 403);
  await requestFile(user.id);
  return reply({ file: 'making' }, 202);
}
