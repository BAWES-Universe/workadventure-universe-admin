import { NextRequest } from 'next/server';
import { asVisitor, visitorToken } from '@/lib/website-http';
import { deleteVisitorChat, visitorChat } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/** GET /api/website/:key/chat - the visitor's own chat, by their token. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return asVisitor(() => visitorChat(key, visitorToken(request)));
}

/** DELETE /api/website/:key/chat - "Delete this chat": Universe's copy goes; what reached the team's chat stays there. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return asVisitor(() => deleteVisitorChat(key, visitorToken(request)));
}
