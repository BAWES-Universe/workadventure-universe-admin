import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isOpenByLink } from '@/lib/app-direct/pay';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed } from '@/lib/me-route';
import { runPageAi, visitorKeyOf, visitorView } from '@/lib/page-ai';

export const runtime = 'nodejs';

const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function visitorKey(request: NextRequest): Promise<string> {
  const session = await getSessionUser(request).catch(() => null);
  // The last entry is the one our own proxy added: what comes before it is whatever the caller wrote
  const address = request.headers.get('x-forwarded-for')?.split(',').pop()?.trim() || request.headers.get('x-real-ip');
  return visitorKeyOf({ accountId: session?.id ?? null, address });
}

/** GET /api/page-ai/:artifactId - { state, usedUp, makerOut, makersServer } for a page anyone with the link may open. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ artifactId: string }> }) {
  const { artifactId } = await params;
  if (!meOriginAllowed(request) || !(await isOpenByLink(artifactId))) return respond({ error: 'Not found' }, 404);
  return respond(await visitorView(artifactId, await visitorKey(request)));
}

/** Only the values: the instruction, the model and who pays are the maker's, never the page's or the visitor's. */
const bodySchema = z.object({ inputs: z.record(z.string().max(40), z.union([z.string().max(4_000), z.number()])), toldMakersServer: z.boolean().optional() });

/** POST /api/page-ai/:artifactId { inputs } - one use of the page's AI job (item 45). { status: ok, text } | { status: used_up | off | failed | bad_input }. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ artifactId: string }> }) {
  const { artifactId } = await params;
  if (!meOriginAllowed(request) || !(await isOpenByLink(artifactId))) return respond({ error: 'Not found' }, 404);
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return respond({ error: 'Invalid request data', code: 'bad_request' }, 400);
  return respond(await runPageAi({ artifactId, visitorKey: await visitorKey(request), inputs: parsed.data.inputs, toldMakersServer: parsed.data.toldMakersServer }));
}
