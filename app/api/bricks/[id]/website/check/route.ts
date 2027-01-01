import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { corsHeaders } from '@/lib/cors';
import { asOwner, parsed } from '@/lib/website-http';
import { WebsiteError, checkSite, ownedBrick } from '@/lib/website-brick';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** POST /api/bricks/:id/website/check { site } - "Check again": looks for the snippet on that site's home page. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return asOwner(request, async (userId) => {
    if (!(await ownedBrick(id, userId))) throw new WebsiteError('Brick not found', 404);
    const { site } = await parsed(request, z.object({ site: z.string().max(300) }).strict());
    return checkSite(id, site);
  });
}
