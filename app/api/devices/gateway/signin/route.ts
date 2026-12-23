import type { NextRequest } from 'next/server';
import { addressFrom, answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { signIn } from '@/lib/brick-device/tokens';

export const runtime = 'nodejs';

/**
 * POST { publicKey, challenge, firmwareVersion, secret, nextDigest, signature, address? } →
 * { token, expiresAt, linkNumber, name, seats }. A linked device signs in again. Disconnected, unknown, copied and
 * wrong all get the same refusal. Gateway only.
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
