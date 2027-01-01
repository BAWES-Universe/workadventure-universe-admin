import { NextRequest, NextResponse } from 'next/server';
import { authorizeToolsRequest, json, toolsFailure } from '@/lib/mcp-tool-api';
import { catalogSchema, readServerTools, syncCatalog } from '@/lib/mcp-tool-policy';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bots/:id/mcp-servers/:serverId/tools
 * The server's tools with what each is suggested to do, what was chosen and who confirmed it, the setting under each
 * heading, the policy revision, whether the list is cut (`truncated`, `totalSeen`), and the state of the server: "notCheckedYet" for a server that existed before tools were
 * checked (it keeps working in text), "notConfirmedYet" while a tool waits, "confirmed" when every tool is.
 * `kind` says whether the rows are the server's own tools ("tools") or a ready-made App's actions ("appActions").
 * `?actions=1`: the reader knows App actions, and a ready-made App's grant is brought over to its actions (once; every reader then
 * sees them). Without it a grant not brought over yet answers as it did before.
 *
 * Auth: Manage bots (403 without it), or the bot server's ADMIN_API_TOKEN.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string; serverId: string }> }) {
  try {
    const { id, serverId } = await params;
    const auth = await authorizeToolsRequest(request, id, { adminToken: 'read' }, 'read');
    if (auth.response) return auth.response;
    return json(request, await readServerTools(id, serverId, { appActions: request.nextUrl.searchParams.get('actions') === '1' }));
  } catch (error) {
    return toolsFailure(request, error, 'reading the tools');
  }
}

/**
 * PUT /api/bots/:id/mcp-servers/:serverId/tools
 * The bot server saves the full tool list it just read (every page). Body: { tools: [{ name, title?, description?,
 * fingerprint, suggestedHeading?, suggestionSource? }] }. A new tool waits to be confirmed; a tool whose fingerprint
 * changed goes back to not confirmed yet; a tool the server no longer offers is removed. A suggestion never lets a tool
 * run. When the server has more tools than the bot server keeps (500), the list is the first 500 and the body says so:
 * `truncated: true`, and `totalSeen` (how many tools the server has) when the bot server read them all. Both are optional
 * and additive: a bot server that does not send them leaves the server "not cut". GET answers `truncated` and `totalSeen`.
 * `does` (a second fingerprint of what the tool does, apart from its wording) and `inputs` ([{ name, label }]) are sent only to an
 * Orbit whose GET says `takesDoes`: a confirmed tool whose wording alone changed then stays confirmed (lib/tool-reopen.ts).
 * Response: the same as GET, plus which tools were added, changed and removed, and `reopen` when actions visitors used closed.
 *
 * Auth: the bot server's ADMIN_API_TOKEN only.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string; serverId: string }> }) {
  try {
    const { id, serverId } = await params;
    const auth = await authorizeToolsRequest(request, id, { adminToken: 'write' }, 'write');
    if (auth.response) return auth.response;
    if (auth.person) return json(request, { error: 'Forbidden' }, 403);

    const parsed = catalogSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json(request, { error: 'Invalid request data', details: parsed.error.issues }, 400);
    return json(request, await syncCatalog(id, serverId, parsed.data));
  } catch (error) {
    return toolsFailure(request, error, 'saving the tools');
  }
}
