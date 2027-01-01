import { NextRequest, NextResponse } from 'next/server';
import { authorizeToolsRequest, json, toolsFailure } from '@/lib/mcp-tool-api';
import { assertOwnShare } from '@/lib/map-share';
import { saveServerSettings, serverSettingsSchema } from '@/lib/mcp-tool-policy';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * PUT /api/bots/:id/mcp-servers/:serverId/policy
 * What the bot does with a tool under each heading on this server. Body: any of { looksUp, makesNew, changesThings,
 * deletesOrSends }, each "rightAway" | "asksFirst" | "off", and payDelete ("asksFirst" = Tap, or "off" = Never). Only what is
 * sent changes, and the policy revision goes up when something does. With ?rows=1 (the App page, which shows Send or post and
 * Pay or delete for good as two rows) a choice moves only its own row. A new server starts with looksUp and makesNew on rightAway and the others on asksFirst.
 * Response: the server's tools, as GET.
 *
 * Auth: Manage bots (403 without it).
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string; serverId: string }> }) {
  try {
    const { id, serverId } = await params;
    const auth = await authorizeToolsRequest(request, id, { adminToken: 'none' });
    if (auth.response) return auth.response;
    if (auth.person) await assertOwnShare(id, serverId, auth.person.id);

    const parsed = serverSettingsSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json(request, { error: 'Invalid request data', details: parsed.error.issues }, 400);
    // Without ?rows=1 the choice means what it always meant: Deletes or sends out is one heading
    const rows = request.nextUrl.searchParams.get('rows') === '1';
    return json(request, await saveServerSettings(id, serverId, parsed.data, ...(rows ? [{ rows }] : [])));
  } catch (error) {
    return toolsFailure(request, error, 'saving the settings');
  }
}
