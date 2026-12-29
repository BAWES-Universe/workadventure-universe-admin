import type { NextRequest } from 'next/server';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { confirmPairing } from '@/lib/brick-device/pairing';

export const runtime = 'nodejs';

/**
 * POST { deviceCode, answer: 'link' | 'refuse', approval, nextDigest, signature, sessionKey?, sessionSignature? } → the press on the device, signed by its key.
 * 'link' answers { linked: true, token, expiresAt, linkNumber, name, seats }. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'confirm', async (body) =>
    answerOf(
      await confirmPairing({
        deviceCode: body.deviceCode,
        answer: body.answer,
        approval: body.approval,
        nextDigest: body.nextDigest,
        signature: body.signature,
        sessionKey: body.sessionKey,
        sessionSignature: body.sessionSignature,
      }),
    ),
  );
}
