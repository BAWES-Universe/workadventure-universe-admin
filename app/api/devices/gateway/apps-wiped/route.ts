import type { NextRequest } from 'next/server';
import { appsWiped } from '@/lib/brick-device/apps';
import { addressFrom, answerOf, gatewayRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/** POST { publicKey, challenge, signature, address? } → {}. A signed-out device says it erased its apps. Gateway only. */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'apps wiped', async (body) =>
    answerOf(await appsWiped({ publicKey: body.publicKey, challenge: body.challenge, signature: body.signature, address: addressFrom(body) })),
  );
}
