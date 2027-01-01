import type { NextRequest } from 'next/server';
import { addressFrom, answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { bye } from '@/lib/brick-device/tokens';

export const runtime = 'nodejs';

/**
 * POST { publicKey, challenge, link, signature, address? } → {}. A sealed device says the link whose secret has this
 * digest is over. The same answer whether or not there was one. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'bye', async (body) =>
    answerOf(await bye({ publicKey: body.publicKey, challenge: body.challenge, link: body.link, signature: body.signature, address: addressFrom(body) })),
  );
}
