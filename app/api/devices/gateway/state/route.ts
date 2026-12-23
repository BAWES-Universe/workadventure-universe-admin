import type { NextRequest } from 'next/server';
import { answer, gatewayRoute } from '@/lib/brick-device/http';
import { pairingState } from '@/lib/brick-device/pairing';

export const runtime = 'nodejs';

/** POST { deviceCode } → { state: 'show_code' | 'confirm' | 'linked' | 'ended', ... }. What the device shows now. Gateway only. */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'state', async (body) => answer(await pairingState(body.deviceCode)));
}
