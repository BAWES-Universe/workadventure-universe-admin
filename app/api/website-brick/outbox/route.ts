import { NextRequest } from 'next/server';
import { z } from 'zod';
import { asWebsiteBotServer, parsed } from '@/lib/website-http';
import { outbox, toldMore } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/** GET /api/website-brick/outbox - what the bot server still has to say in an owner's chat. */
export async function GET(request: NextRequest) {
  return asWebsiteBotServer(request, () => outbox());
}

/** POST { botId, requestId } - the owner was told that the replies this ask was for were added. */
export async function POST(request: NextRequest) {
  return asWebsiteBotServer(request, async () => {
    const { botId, requestId } = await parsed(request, z.object({ botId: z.string().max(100), requestId: z.string().max(100) }).strict());
    return toldMore(botId, requestId);
  });
}
