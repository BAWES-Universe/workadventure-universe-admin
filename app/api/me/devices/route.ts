import type { NextRequest } from 'next/server';
import { answer, failed, linker } from '@/lib/brick-device/http';
import { listDevices } from '@/lib/brick-device/devices';

export const runtime = 'nodejs';

/** GET: the signed-in person's linked devices, their own Bricks for the switches, and whether they may link one. */
export async function GET(request: NextRequest) {
  try {
    const owner = await linker(request);
    if (owner.response) return owner.response;
    return answer(await listDevices(owner.who));
  } catch (error) {
    return failed('list', error);
  }
}
