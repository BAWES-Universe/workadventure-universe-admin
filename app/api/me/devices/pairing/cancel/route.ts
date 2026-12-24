import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { answerOf, failed, linker, refuse } from '@/lib/brick-device/http';
import { badCode } from '@/lib/brick-device/errors';
import { cancelPairing } from '@/lib/brick-device/pairing';

export const runtime = 'nodejs';

const bodySchema = z.object({ secret: z.string().max(100) });

/** POST { secret }: the person changes their mind. Nothing is linked. */
export async function POST(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return refuse(badCode);
    return answerOf(await cancelPairing(owner.who, parsed.data.secret));
  } catch (error) {
    return failed('cancel', error);
  }
}
