import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { encryptApiKey } from '@/lib/encryption';
import { isVisionEligible } from '@/lib/vision-models';
import { UNIVERSE_AI_REF, resolveUniverseAiProvider } from '@/lib/universe-ai';
import { reportFailure } from '@/lib/report-failure';

/**
 * GET /api/admin/ai-providers
 * List all AI providers (super admin only)
 */
export async function GET(request: NextRequest) {
  try {
    const sessionUser = await getSessionUser(request);
    
    if (!sessionUser || !isSuperAdmin(sessionUser.email)) {
      return NextResponse.json(
        { error: 'Unauthorized: Super admin access required' },
        { status: 403 }
      );
    }

    // Only the server's own providers: people's personal keys (#374) are never listed here, not even for a super admin.
    const providers = await prisma.botsAiProvider.findMany({
      where: { ownerId: null },
      orderBy: {
        name: 'asc',
      },
    });

    // Universe AI (#374): which one is the Default, and how many bots are on each. A bot is pinned when its ref is the
    // provider's id; bots on Universe AI follow the Default.
    const [defaultProvider, perRef] = await Promise.all([
      resolveUniverseAiProvider(),
      prisma.bot.groupBy({ by: ['aiProviderRef'], _count: { _all: true } }),
    ]);
    const botsOn = (ref: string) => perRef.find((entry) => entry.aiProviderRef === ref)?._count._all ?? 0;

    // Return providers with encrypted API keys (for display, we'll show masked version in UI)
    return NextResponse.json(
      providers.map((provider) => {
        const isDefault = provider.providerId === defaultProvider?.providerId;
        return {
          ...provider,
          isDefault,
          pinnedBots: botsOn(provider.providerId),
          universeAiBots: isDefault ? botsOn(UNIVERSE_AI_REF) : 0,
        };
      })
    );
  } catch (error) {
    console.error('Error listing AI providers:', error);
    reportFailure('api/admin/ai-providers', 'Error listing AI providers', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/admin/ai-providers
 * Create new AI provider (super admin only)
 */
export async function POST(request: NextRequest) {
  try {
    const sessionUser = await getSessionUser(request);
    
    if (!sessionUser || !isSuperAdmin(sessionUser.email)) {
      return NextResponse.json(
        { error: 'Unauthorized: Super admin access required' },
        { status: 403 }
      );
    }

    const body = await request.json();
    const {
      providerId,
      name,
      type,
      enabled = false,
      endpoint,
      apiKey, // Plain text API key (will be encrypted)
      model,
      temperature,
      maxTokens,
      supportsStreaming = true,
      supportsVision,
      visionModel,
      defaultVision = false,
      settings = {},
    } = body;

    // Validate required fields
    if (!providerId || !name || !type) {
      return NextResponse.json(
        { error: 'providerId, name, and type are required' },
        { status: 400 }
      );
    }

    // Validate supportsVision tri-state: null = auto-detect, true = force vision, false = force text-only
    if (
      supportsVision !== undefined &&
      supportsVision !== null &&
      typeof supportsVision !== 'boolean'
    ) {
      return NextResponse.json(
        { error: 'supportsVision must be true, false, or null' },
        { status: 400 }
      );
    }

    // Check if provider already exists
    const existing = await prisma.botsAiProvider.findUnique({
      where: { providerId },
    });

    if (existing) {
      return NextResponse.json(
        { error: 'Provider with this ID already exists' },
        { status: 409 }
      );
    }

    // Strict boolean validation: a non-empty string like "false" is truthy and
    // would silently select this provider as the default vision provider.
    if (defaultVision !== undefined && typeof defaultVision !== 'boolean') {
      return NextResponse.json(
        { error: 'defaultVision must be a boolean' },
        { status: 400 }
      );
    }

    // Invariant: defaultVision can only be true for a vision-eligible provider.
    if (
      defaultVision === true &&
      !isVisionEligible(model ?? '', supportsVision ?? null, visionModel ?? null)
    ) {
      return NextResponse.json(
        { error: 'Cannot set defaultVision on a provider that is not vision-eligible' },
        { status: 400 }
      );
    }

    // Encrypt API key if provided
    let apiKeyEncrypted: string | null = null;
    if (apiKey && apiKey.trim() !== '') {
      apiKeyEncrypted = encryptApiKey(apiKey);
    }

    const provider = await prisma.botsAiProvider.create({
      data: {
        providerId,
        name,
        type,
        enabled,
        endpoint: endpoint || null,
        apiKeyEncrypted,
        model: model || null,
        temperature: temperature !== undefined ? temperature : 0.7,
        maxTokens: maxTokens || 500,
        supportsStreaming,
        supportsVision: supportsVision ?? null,
        visionModel: visionModel || null,
        defaultVision,
        settings: settings || {},
      },
    });

    return NextResponse.json(provider, { status: 201 });
  } catch (error) {
    if ((error as Error).message?.includes('ENCRYPTION_KEY')) {
      return NextResponse.json(
        { error: 'Encryption key not configured' },
        { status: 500 }
      );
    }

    console.error('Error creating AI provider:', error);
    reportFailure('api/admin/ai-providers', 'Error creating AI provider', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

