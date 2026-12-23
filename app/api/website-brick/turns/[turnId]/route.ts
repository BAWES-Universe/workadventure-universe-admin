import { NextRequest } from 'next/server';
import { asWebsiteBotServer, parsed } from '@/lib/website-http';
import { finishSchema, finishTurn } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/**
 * PUT /api/website-brick/turns/:turnId { text, failed, called } - what came of a counted reply. Once the AI was called it
 * counts; one that failed before that is given back.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ turnId: string }> }) {
  const { turnId } = await params;
  return asWebsiteBotServer(request, async () => finishTurn(turnId, await parsed(request, finishSchema)));
}
