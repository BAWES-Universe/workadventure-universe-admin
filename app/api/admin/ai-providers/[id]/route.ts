import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { encryptApiKey } from '@/lib/encryption';
import { isVisionEligible } from '@/lib/vision-models';
import { UNIVERSE_AI_REF, resolveUniverseAiProvider } from '@/lib/universe-ai';
import { ROOM_BOTS_ONLY } from '@/lib/brick';
import { reportFailure } from '@/lib/report-failure';

/**
 * GET /api/admin/ai-providers/:id
 * Get AI provider by ID (super admin only)
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const sessionUser = await getSessionUser(request);
    
    if (!sessionUser || !isSuperAdmin(sessionUser.email)) {
      return NextResponse.json(
        { error: 'Unauthorized: Super admin access required' },
        { status: 403 }
      );
    }

    const { id } = await params;

    const provider = await prisma.botsAiProvider.findUnique({
      where: { providerId: id },
    });

    // A person's personal key (#374) is not a server provider: it is never shown or changed from here.
    if (!provider || provider.ownerId) {
      return NextResponse.json(
        { error: 'Provider not found' },
        { status: 404 }
      );
    }

    // Find all bots using this provider. Room bots only: a Brick (game #1992) is its owner's and is not listed to others.
    const bots = await prisma.bot.findMany({
      where: {
        aiProviderRef: id,
        ...ROOM_BOTS_ONLY,
      },
      select: {
        id: true,
        name: true,
        enabled: true,
        room: {
          select: {
            id: true,
            name: true,
            world: {
              select: {
                id: true,
                name: true,
                universe: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: {
        name: 'asc',
      },
    });

    return NextResponse.json({
      ...provider,
      bots,
    });
  } catch (error) {
    console.error('Error getting AI provider:', error);
    reportFailure('api/admin/ai-providers/[id]', 'Error getting AI provider', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/admin/ai-providers/:id
 * Update AI provider (super admin only)
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const sessionUser = await getSessionUser(request);
    
    if (!sessionUser || !isSuperAdmin(sessionUser.email)) {
      return NextResponse.json(
        { error: 'Unauthorized: Super admin access required' },
        { status: 403 }
      );
    }

    const { id } = await params;
    const body = await request.json();

    // Check if provider exists
    const existing = await prisma.botsAiProvider.findUnique({
      where: { providerId: id },
    });

    if (!existing || existing.ownerId) {
      return NextResponse.json(
        { error: 'Provider not found' },
        { status: 404 }
      );
    }

    // Universe AI (#374): the Default can't be turned off (bots on Universe AI would have nothing to run on), and only an
    // enabled provider can become the Default.
    if (body.isDefault !== undefined && typeof body.isDefault !== 'boolean') {
      return NextResponse.json({ error: 'isDefault must be a boolean' }, { status: 400 });
    }
    if (body.isDefault === false) {
      return NextResponse.json(
        { error: 'Make another provider the default instead. Universe AI always has one.' },
        { status: 400 }
      );
    }
    if (body.isDefault === true && !(body.enabled ?? existing.enabled)) {
      return NextResponse.json({ error: 'Enable this provider before making it the default.' }, { status: 400 });
    }
    if (body.enabled === false && existing.enabled && body.isDefault !== true) {
      const current = await resolveUniverseAiProvider();
      if (current?.providerId === id) {
        return NextResponse.json(
          { error: 'This is the Universe AI default and can’t be disabled. Make another provider the default first.' },
          { status: 400 }
        );
      }
    }

    // Prepare update data
    const updateData: any = {};

    if (body.name !== undefined) updateData.name = body.name;
    if (body.type !== undefined) updateData.type = body.type;
    if (body.enabled !== undefined) updateData.enabled = body.enabled;
    if (body.endpoint !== undefined) updateData.endpoint = body.endpoint || null;
    if (body.model !== undefined) updateData.model = body.model || null;
    if (body.temperature !== undefined) updateData.temperature = body.temperature;
    if (body.maxTokens !== undefined) updateData.maxTokens = body.maxTokens;
    if (body.supportsStreaming !== undefined) updateData.supportsStreaming = body.supportsStreaming;
    // Tri-state: null = auto-detect, true = force vision, false = force text-only
    // Must use 'in' check so null (reset to auto) is persisted
    if ('supportsVision' in body) {
      if (body.supportsVision !== null && typeof body.supportsVision !== 'boolean') {
        return NextResponse.json(
          { error: 'supportsVision must be true, false, or null' },
          { status: 400 }
        );
      }
      updateData.supportsVision = body.supportsVision;
    }
    if (body.visionModel !== undefined) updateData.visionModel = body.visionModel || null;
    // Strict boolean validation: a non-empty string like "false" is truthy and
    // would silently select this provider as the default vision provider.
    if (body.defaultVision !== undefined) {
      if (typeof body.defaultVision !== 'boolean') {
        return NextResponse.json(
          { error: 'defaultVision must be a boolean' },
          { status: 400 }
        );
      }
      updateData.defaultVision = body.defaultVision;
    }
    if (body.settings !== undefined) updateData.settings = body.settings || {};

    // Invariant: defaultVision can only be true for a vision-eligible provider.
    // Compute the merged eligibility (existing record + this request's changes)
    // and either reject an explicit ineligible selection or clear a stale one.
    const mergedModel = updateData.model !== undefined ? updateData.model : existing.model;
    const mergedSupportsVision =
      'supportsVision' in body ? updateData.supportsVision : existing.supportsVision;
    const mergedVisionModel =
      updateData.visionModel !== undefined ? updateData.visionModel : existing.visionModel;
    const willBeEligible = isVisionEligible(
      mergedModel ?? '',
      mergedSupportsVision,
      mergedVisionModel
    );
    const requestedDefault = body.defaultVision;
    if (requestedDefault === true && !willBeEligible) {
      return NextResponse.json(
        { error: 'Cannot set defaultVision on a provider that is not vision-eligible' },
        { status: 400 }
      );
    }
    if (
      !willBeEligible &&
      existing.defaultVision &&
      requestedDefault === undefined
    ) {
      // The provider lost eligibility in this request while still being the
      // default — clear it so the config can never point at an ineligible provider.
      updateData.defaultVision = false;
    }

    // Handle API key encryption
    // If apiKey is provided and not empty, encrypt it
    // If apiKey is empty string, set to null
    if ('apiKey' in body) {
      if (body.apiKey && body.apiKey.trim() !== '') {
        updateData.apiKeyEncrypted = encryptApiKey(body.apiKey);
      } else {
        updateData.apiKeyEncrypted = null;
      }
    }

    // Handle tested status
    if (body.tested !== undefined) {
      updateData.tested = body.tested;
      if (body.tested) {
        updateData.testedAt = new Date();
      } else {
        updateData.testedAt = null;
      }
    }

    if (body.isDefault === true) {
      // One default at a time: the others are cleared in the same transaction
      const [, provider] = await prisma.$transaction([
        prisma.botsAiProvider.updateMany({ where: { ownerId: null, isDefault: true, NOT: { providerId: id } }, data: { isDefault: false } }),
        prisma.botsAiProvider.update({ where: { providerId: id }, data: { ...updateData, isDefault: true } }),
      ]);
      return NextResponse.json(provider);
    }

    const provider = await prisma.botsAiProvider.update({
      where: { providerId: id },
      data: updateData,
    });

    return NextResponse.json(provider);
  } catch (error: any) {
    if (error.message?.includes('ENCRYPTION_KEY')) {
      return NextResponse.json(
        { error: 'Encryption key not configured' },
        { status: 500 }
      );
    }

    console.error('Error updating AI provider:', error);
    reportFailure('api/admin/ai-providers/[id]', 'Error updating AI provider', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/admin/ai-providers/:id
 * Delete AI provider (super admin only)
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const sessionUser = await getSessionUser(request);
    
    if (!sessionUser || !isSuperAdmin(sessionUser.email)) {
      return NextResponse.json(
        { error: 'Unauthorized: Super admin access required' },
        { status: 403 }
      );
    }

    const { id } = await params;

    // Check if provider exists
    const existing = await prisma.botsAiProvider.findUnique({
      where: { providerId: id },
    });

    if (!existing || existing.ownerId) {
      return NextResponse.json(
        { error: 'Provider not found' },
        { status: 404 }
      );
    }

    // Universe AI (#374): the Default is not deleted from under the bots that run on it
    const current = await resolveUniverseAiProvider();
    if (current?.providerId === id && (await prisma.bot.count({ where: { aiProviderRef: UNIVERSE_AI_REF } })) > 0) {
      return NextResponse.json(
        { error: 'Bricks run on Universe AI through this provider. Make another provider the default first.' },
        { status: 400 }
      );
    }

    await prisma.botsAiProvider.delete({
      where: { providerId: id },
    });

    return NextResponse.json({ status: 'deleted' });
  } catch (error) {
    console.error('Error deleting AI provider:', error);
    reportFailure('api/admin/ai-providers/[id]', 'Error deleting AI provider', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

