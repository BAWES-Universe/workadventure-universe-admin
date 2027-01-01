import { NextRequest } from 'next/server';
import { asWebsiteBotServer, parsed } from '@/lib/website-http';
import { claimTurn, turnSchema } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/**
 * POST /api/website-brick/turns - may this website visitor get one more reply now (item 73)? Asked by the bot server before
 * each model call; counted at once. Answers what steers the reply (only what the owner wrote for visitors), the chat so far
 * and how to reach the AI the owner picked to pay, or which limit holds. Auth: BOT_SERVICE_TOKEN.
 */
export async function POST(request: NextRequest) {
  return asWebsiteBotServer(request, async () => claimTurn(await parsed(request, turnSchema)));
}
