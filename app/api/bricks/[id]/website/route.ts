import { NextRequest, NextResponse } from 'next/server';
import { corsHeaders } from '@/lib/cors';
import { asOwner, parsed } from '@/lib/website-http';
import { WebsiteError, orbitUrl, ownedBrick, saveWebsite, websiteSettingsSchema, websiteView } from '@/lib/website-brick';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bricks/:id/website - a Brick's Website page (item 73): where the bubble shows, the snippet, what the Brick may use
 * for visitors, who pays, the limits, and whether the owner's replies are used up. Auth: the Brick's owner.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return asOwner(request, (userId) => websiteView(id, userId, orbitUrl(request.nextUrl.origin)));
}

/** PUT /api/bricks/:id/website - saves what was changed and answers the page again. Auth: the Brick's owner. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return asOwner(request, async (userId) => {
    if (!(await ownedBrick(id, userId))) throw new WebsiteError('Brick not found', 404);
    await saveWebsite(id, userId, await parsed(request, websiteSettingsSchema));
    return websiteView(id, userId, orbitUrl(request.nextUrl.origin));
  });
}
