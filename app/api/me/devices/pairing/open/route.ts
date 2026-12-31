import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { mayLinkDevice } from '@/lib/brick-device/allowed';
import { answerOf, failed, linker, refuse, signInAgain, signedInLately } from '@/lib/brick-device/http';
import { badCode } from '@/lib/brick-device/errors';
import { openPairing } from '@/lib/brick-device/pairing';

export const runtime = 'nodejs';

const bodySchema = z.object({ secret: z.string().max(100) });

/**
 * POST { secret }: the link was opened. Answers the model and when it started, never a name the device gave itself.
 * A sign-in older than a day is asked to sign in again here, before anything is typed (and again at approve).
 */
export async function POST(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return refuse(badCode);
    // Someone who may not link at all is told that, not sent to sign in
    if (mayLinkDevice(owner.who) && !(await signedInLately(request))) return signInAgain();
    return answerOf(await openPairing(owner.who, parsed.data.secret));
  } catch (error) {
    return failed('open', error);
  }
}
