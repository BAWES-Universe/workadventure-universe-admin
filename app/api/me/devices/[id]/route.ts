import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { answer, answerOf, failed, linker } from '@/lib/brick-device/http';
import { changeDevice, disconnectDevice } from '@/lib/brick-device/devices';
import { MAX_SEATS, NAME_MAX } from '@/lib/brick-device/values';

export const runtime = 'nodejs';

const changeSchema = z
  .object({
    name: z.string().trim().min(1).max(NAME_MAX).optional(),
    /** The Bricks on the device, in order. */
    botIds: z.array(z.string().min(1).max(64)).max(MAX_SEATS).optional(),
  })
  .strict();

/** PATCH { name?, botIds? }: rename it, or set which Bricks live on it and in what order. Only its owner. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    const parsed = changeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return answer({ error: 'Invalid input data' }, 400);
    return answerOf(await changeDevice(owner.who.id, (await params).id, parsed.data));
  } catch (error) {
    return failed('change', error);
  }
}

/** DELETE: disconnect it, at once. Only its owner. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    return answerOf(await disconnectDevice(owner.who.id, (await params).id));
  } catch (error) {
    return failed('disconnect', error);
  }
}
