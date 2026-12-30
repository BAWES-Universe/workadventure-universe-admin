import type { NextRequest } from 'next/server';
import { addressFrom, answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { issueChallenge } from '@/lib/brick-device/tokens';

export const runtime = 'nodejs';

/** POST { publicKey, address? } → { challenge, expiresAt }. A number for the device to sign, good once. Gateway only. */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'challenge', async (body) => answerOf(await issueChallenge(body.publicKey, addressFrom(body))));
}
