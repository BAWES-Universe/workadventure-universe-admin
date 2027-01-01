import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { takeSignIn } from '@/lib/brick-device/fresh-sign-in';
import { answer, failed, linker, signInAgain } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

const bodySchema = z.object({ proof: z.string().max(100) });

/** POST { proof }: the session that asked brings back what the sign-in window was handed. */
export async function POST(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !(await takeSignIn(request, owner.who.id, parsed.data.proof))) return signInAgain();
    return answer({});
  } catch (error) {
    return failed('sign-in finish', error);
  }
}
