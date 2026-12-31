import type { NextRequest } from 'next/server';
import { addressFrom, answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { signIn } from '@/lib/brick-device/tokens';

export const runtime = 'nodejs';

/**
 * POST { publicKey, challenge, firmwareVersion, secret, nextDigest, signature, address? } →
 * { token, expiresAt, linkNumber, name, seats }. A linked device signs in again. 401 only when the link is over, the
 * key is unknown or the signature is wrong; 409 for a challenge run out or used; 426 for firmware too old. A sealed
 * (PS256) device sends an empty nextDigest, is told its link is over by 410 alone, and gets 401 for a bad signature or a
 * key that isn't allowed. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'sign-in', async (body) =>
    answerOf(
      await signIn({
        publicKey: body.publicKey,
        challenge: body.challenge,
        firmwareVersion: body.firmwareVersion,
        secret: body.secret,
        nextDigest: body.nextDigest,
        signature: body.signature,
        address: addressFrom(body),
      }),
    ),
  );
}
