import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { answer, answerOf, failed, linker, signInAgain, signedInLately } from '@/lib/brick-device/http';
import { approvePairing } from '@/lib/brick-device/pairing';
import { DEFAULT_DEVICE_NAME, MAX_SEATS, NAME_MAX, ACT_CONSENT, SPEECH_CONSENT } from '@/lib/brick-device/values';

export const runtime = 'nodejs';

const bodySchema = z.object({
  secret: z.string().max(100),
  botIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_SEATS),
  name: z.string().trim().max(NAME_MAX),
  // What the screen said: that the device can talk, or that it can also do things. Without it the link is made and cannot talk.
  // A screen opened before the second warning sends the first, and its link only talks
  speech: z.union([z.literal(SPEECH_CONSENT), z.literal(ACT_CONSENT)]).optional(),
});

/**
 * POST { secret, botIds, name, speech }: the person picks their Bricks, in order, and names the device. The device then shows
 * their name and the Bricks and waits for a press. A sign-in older than a day is asked to sign in again.
 */
export async function POST(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return answer({ error: 'Invalid input data' }, 400);
    if (!(await signedInLately(request))) return signInAgain();
    const { secret, botIds, name, speech } = parsed.data;
    return answerOf(await approvePairing(owner.who, secret, botIds, name || DEFAULT_DEVICE_NAME, speech ?? 0));
  } catch (error) {
    return failed('approve', error);
  }
}
