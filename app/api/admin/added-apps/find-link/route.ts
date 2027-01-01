import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { superAdminRoute } from '@/lib/added-apps/route';
import { findMcpLink } from '@/lib/mcp/find-link';

export const runtime = 'nodejs';

const schema = z.object({ address: z.string().min(1).max(2000) }).strict();

/**
 * POST /api/admin/added-apps/find-link { address } - "App website or MCP link" (lib/mcp/find-link.ts) for "Add an App": the MCP link
 * for what was typed, to be shown before anything is checked with a key. No key is sent and nothing is saved.
 */
export async function POST(request: NextRequest) {
  return superAdminRoute(request, 'looking for the link', async () => {
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Check the address and try again.' }, { status: 400 });
    return NextResponse.json(await findMcpLink(parsed.data.address));
  });
}
