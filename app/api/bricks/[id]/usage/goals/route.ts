import type { NextRequest } from 'next/server';
import { brickUsageRoute, type BrickUsageContext } from '@/lib/brick-usage';
import { goalRequest, goalBody } from '@/lib/goal-requests';

export const runtime = 'nodejs';

/** The DM service supplies personId. The item and the exact pause are checked again before recording the request. */
export async function POST(request: NextRequest, context: BrickUsageContext) {
  return brickUsageRoute(request, context, goalBody, goalRequest);
}
