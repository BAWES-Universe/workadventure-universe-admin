import type { NextRequest } from 'next/server';
import { mayLinkDevice } from '@/lib/brick-device/allowed';
import { notAllowed, tooMany } from '@/lib/brick-device/errors';
import { startSignIn } from '@/lib/brick-device/fresh-sign-in';
import { answer, failed, linker, refuse } from '@/lib/brick-device/http';
import { withinLimits } from '@/lib/brick-device/limits';

export const runtime = 'nodejs';

/** POST: the address of the window the person signs in again in, before linking a device. */
export async function POST(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    if (!mayLinkDevice(owner.who)) return refuse(notAllowed);
    if (!(await withinLimits([['account', owner.who.id], ['ownerAddress', owner.who.address]]))) return refuse(tooMany);
    const url = await startSignIn(request, owner.who.id);
    return url ? answer({ url }) : answer({ error: 'Unauthorized' }, 401);
  } catch (error) {
    return failed('sign-in start', error);
  }
}
