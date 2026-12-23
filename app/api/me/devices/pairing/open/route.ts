import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { answerOf, failed, linker, refuse } from '@/lib/brick-device/http';
import { badCode } from '@/lib/brick-device/errors';
import { openPairing } from '@/lib/brick-device/pairing';

export const runtime = 'nodejs';

const bodySchema = z.object({ secret: z.string().max(100) });

/** POST { secret }: the link was opened. Answers the model and when it started, never a name the device gave itself. */
export async function POST(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return refuse(badCode);
    return answerOf(await openPairing(owner.who, parsed.data.secret));
  } catch (error) {
    return failed('open', error);
  }
}
