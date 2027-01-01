import type { NextRequest } from 'next/server';
import { addressFrom, answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { startPairing } from '@/lib/brick-device/pairing';

export const runtime = 'nodejs';

/**
 * POST { publicKey, algorithm: 'ES256' | 'PS256', model, firmwareVersion, challenge, signature, address? }
 * → { deviceCode, secret, code, link, expiresAt, interval }. Ends an earlier open link of the same key. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'start', async (body) =>
    answerOf(
      await startPairing({
        publicKey: body.publicKey,
        algorithm: body.algorithm,
        model: body.model,
        firmwareVersion: body.firmwareVersion,
        challenge: body.challenge,
        signature: body.signature,
        address: addressFrom(body),
      }),
    ),
  );
}
