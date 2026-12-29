import type { NextRequest } from 'next/server';
import { addressFrom, answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { askForOk } from '@/lib/brick-device/tokens';

export const runtime = 'nodejs';

/**
 * POST { token, address? } → a waiting device asks for its owner's OK: { open: false, code, expiresIn }, the four digits
 * for its screen, or { open: true } when it is already let in. 423 for a sign-in that can never be. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'request', async (body) => answerOf(await askForOk(body.token, addressFrom(body))));
}
