import type { NextRequest } from 'next/server';
import { preflight } from '@/lib/bot-action-api';
import { brickUsageRoute, type BrickUsageContext, askBody, askThroughBrick } from '@/lib/brick-usage';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

export async function POST(request: NextRequest, context: BrickUsageContext) {
  return brickUsageRoute(request, context, askBody, askThroughBrick);
}
