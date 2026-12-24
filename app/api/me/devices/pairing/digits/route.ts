import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { answerOf, failed, linker, refuse } from '@/lib/brick-device/http';
import { badCode } from '@/lib/brick-device/errors';
import { sendDigits } from '@/lib/brick-device/pairing';

export const runtime = 'nodejs';

const bodySchema = z.object({ secret: z.string().max(100), code: z.string().max(12) });

/** POST { secret, code }: the six digits typed from the device's screen. Five wrong tries end the link being made. */
export async function POST(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return refuse(badCode);
    return answerOf(await sendDigits(owner.who, parsed.data.secret, parsed.data.code));
  } catch (error) {
    return failed('digits', error);
  }
}
