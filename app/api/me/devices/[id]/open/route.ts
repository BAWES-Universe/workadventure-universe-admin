import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { answerOf, failed, linker, refuse } from '@/lib/brick-device/http';
import { badCode } from '@/lib/brick-device/errors';
import { letIn } from '@/lib/brick-device/sessions';

export const runtime = 'nodejs';

const bodySchema = z.object({ code: z.string().max(8) });

/** POST { code }: the four digits on the device's screen, typed by its signed-in owner. The device is let in for a day. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return refuse(badCode);
    return answerOf(await letIn(owner.who, (await params).id, parsed.data.code));
  } catch (error) {
    return failed('let in', error);
  }
}
