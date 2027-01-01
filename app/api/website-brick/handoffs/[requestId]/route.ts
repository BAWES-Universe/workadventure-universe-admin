import { NextRequest } from 'next/server';
import { asWebsiteBotServer, parsed } from '@/lib/website-http';
import { deliveredSchema, reportDelivery } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/** PUT /api/website-brick/handoffs/:requestId { outcome, eventId } - whether the message is in the team's chat. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ requestId: string }> }) {
  const { requestId } = await params;
  return asWebsiteBotServer(request, async () => reportDelivery(requestId, await parsed(request, deliveredSchema)));
}
