import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { deleteWithBotData } from '@/lib/bot-privacy';
import { clearOffered } from '@/lib/ownership-offer-ends';
import { retireLibraryFiles } from '@/lib/library-service';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { validWamSegment } from '@/lib/map-storage';
import { FEATURED_FORBIDDEN, refusesFeaturedChange } from '@/lib/featured';
import { wokaLayersFor } from '@/lib/woka-avatar';
import { viewerWorldId } from '@/lib/viewer-world';
import { getViewer, memberWorldIdsOf } from '@/lib/access-scope';
import { canSeeUniverse, canSeeWorld } from '@/lib/room-visibility';
import { isStaleSave, staleMessage } from '@/lib/stale-save';
import { keepBuiltAddress, RoomAddressError } from '@/lib/room-wam';
import { memberSinceOwning } from '@/lib/universe-members';

const updateUniverseSchema = z.object({
  slug: z.string().min(1).max(100).optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().nullable().optional(),
  ownerId: z.string().uuid().optional(),
  isPublic: z.boolean().optional(),
  featured: z.boolean().optional(),
  thumbnailUrl: z.string().url().nullable().optional(),
  // Hide bot conversations (#435). Like the rest of this route, only the owner and super admins can change it.
  hideBotConversations: z.boolean().optional(),
  allowVoiceBots: z.boolean().optional(),
  // Visiting Bricks (game #2005): whether people may bring their own Brick along here.
  allowVisitingBricks: z.boolean().optional(),
  // What the page loaded, for the settings a stale page must not put back (lib/stale-save.ts).
  loaded: z.object({
    slug: z.string(),
    isPublic: z.boolean(),
    hideBotConversations: z.boolean(),
    allowVisitingBricks: z.boolean(),
  }).partial().optional(),
});

// GET /api/admin/universes/[id] - Get a single universe
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const viewer = await getViewer(request);
    if (!viewer) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const isAdminToken = viewer.kind === 'admin-token';
    const sessionUser = viewer.kind === 'user' ? viewer.user : null;
    const userId = sessionUser?.id ?? null;

    const { id } = await params;
    const universe = await prisma.universe.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        worlds: {
          select: {
            id: true,
            isPublic: true,
            slug: true,
            name: true,
            description: true,
            thumbnailUrl: true,
            _count: {
              select: {
                rooms: true,
                members: true,
              },
            },
          },
        },
      },
    });
    
    // Private universes and worlds are only for their owner, their members and super admins; to anyone else they
    // don't exist.
    const memberWorldIds =
      sessionUser && universe ? await memberWorldIdsOf(sessionUser.id, universe.worlds.map((w) => w.id)) : new Set<string>();
    if (!universe || (!isAdminToken && !canSeeUniverse(universe, sessionUser, memberWorldIds.size > 0))) {
      return NextResponse.json(
        { error: 'Universe not found' },
        { status: 404 }
      );
    }
    const visibleWorlds = isAdminToken
      ? universe.worlds
      : universe.worlds.filter((world) =>
          canSeeWorld({ ...world, universe: { isPublic: universe.isPublic, ownerId: universe.ownerId } }, sessionUser, memberWorldIds)
        );
    
    // Calculate favorites counts for all worlds in this universe
    const worldIds = visibleWorlds.map((w) => w.id);
    const favoritesByWorld = worldIds.length > 0
      ? await prisma.favorite.groupBy({
          by: ['worldId'],
          where: {
            // Stars on the place itself are counted apart; this is its rooms' stars.
            roomId: { not: null },
            worldId: { in: worldIds },
          },
          _count: {
            id: true,
          },
        })
      : [];
    
    const favoritesCountMap = new Map(
      favoritesByWorld.map((fb) => [fb.worldId!, fb._count.id])
    );

    // Stars on the universe and on each world themselves (their rooms' stars are counted above and on the rooms).
    const [universeStarCount, worldStarRows, yourUniverseStar] = await Promise.all([
      prisma.favorite.count({ where: { universeId: universe.id, worldId: null, roomId: null } }),
      worldIds.length > 0
        ? prisma.favorite.groupBy({ by: ['worldId'], where: { worldId: { in: worldIds }, roomId: null }, _count: { id: true } })
        : Promise.resolve([] as { worldId: string | null; _count: { id: number } }[]),
      userId
        ? prisma.favorite.findFirst({ where: { userId, universeId: universe.id, worldId: null, roomId: null }, select: { id: true } })
        : Promise.resolve(null),
    ]);
    const worldStarCounts = new Map(worldStarRows.map((row) => [row.worldId!, row._count.id]));

    // Add favorites count to each world
    const worldsWithFavorites = visibleWorlds.map((world) => ({
      ...world,
      _count: {
        ...world._count,
        favorites: favoritesCountMap.get(world.id) || 0,
      },
      starCount: worldStarCounts.get(world.id) || 0,
    }));

    // Whoever runs the universe (its owner), and who may edit or delete it (also super admins).
    const manages = isAdminToken || (userId !== null && universe.ownerId === userId);
    const canEdit = manages || sessionUser?.isSuperAdmin === true;
    const ownerWoka = universe.owner ? await wokaLayersFor(universe.owner.id, await viewerWorldId(request, viewer).catch(() => undefined)).catch(() => []) : [];
    // The owner's email is only for those who manage the universe.
    const owner = universe.owner
      ? {
          id: universe.owner.id,
          name: universe.owner.name,
          ...(manages || sessionUser?.isSuperAdmin ? { email: universe.owner.email } : {}),
          woka: ownerWoka,
        }
      : universe.owner;
    const responseData = {
      ...universe,
      owner,
      worlds: worldsWithFavorites,
      canEdit,
      manages,
      starCount: universeStarCount,
      isStarred: !!yourUniverseStar,
    };
    
    return NextResponse.json(responseData);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error fetching universe:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/universes/[id] - Update a universe
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check if using admin token or session
    const authHeader = request.headers.get('authorization');
    const isAdminToken = authHeader?.startsWith('Bearer ') && 
      authHeader.replace('Bearer ', '').trim() === process.env.ADMIN_API_TOKEN;
    
    let userId: string | null = null;
    let isSuperAdminSession = false;
    let canFeature = Boolean(isAdminToken);
    
    if (!isAdminToken) {
      // Try to get user from session
      const { getSessionUser } = await import('@/lib/auth-session');
      const sessionUser = await getSessionUser(request);
      if (!sessionUser) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      userId = sessionUser.id;
      isSuperAdminSession = sessionUser.isSuperAdmin;
      canFeature = sessionUser.isSuperAdmin;
    } else {
      // Admin token - require it
      requireAuth(request);
    }
    
    const { id } = await params;
    const body = await request.json();
    
    // Normalize empty strings to null for optional fields
    if (body.thumbnailUrl === '') {
      body.thumbnailUrl = null;
    }
    if (body.description === '') {
      body.description = null;
    }
    
    const data = updateUniverseSchema.parse(body);
    
    // Check if universe exists
    const existing = await prisma.universe.findUnique({
      where: { id },
    });
    
    if (!existing) {
      return NextResponse.json(
        { error: 'Universe not found' },
        { status: 404 }
      );
    }
    
    // If using session auth (not admin token), ensure user owns the universe
    if (userId && !isAdminToken && !isSuperAdminSession && existing.ownerId !== userId) {
      return NextResponse.json(
        { error: 'Forbidden' },
        { status: 403 }
      );
    }

    if (!isAdminToken && isStaleSave(data.loaded, existing, {
      slug: data.slug,
      isPublic: data.isPublic,
      hideBotConversations: data.hideBotConversations,
      allowVisitingBricks: data.allowVisitingBricks,
    })) {
      return NextResponse.json({ error: staleMessage('universe', data.loaded) }, { status: 409 });
    }

    if (refusesFeaturedChange(canFeature, data.featured, existing.featured)) {
      return NextResponse.json({ error: FEATURED_FORBIDDEN }, { status: 403 });
    }
    
    // If using session auth, ensure user can only change owner to themselves
    if (userId && !isAdminToken && data.ownerId && data.ownerId !== (isSuperAdminSession ? existing.ownerId : userId)) {
      return NextResponse.json(
        { error: 'You can only transfer ownership to yourself' },
        { status: 403 }
      );
    }
    
    // Check if slug is being changed and already exists
    if (data.slug && data.slug !== existing.slug) {
      if (!validWamSegment(data.slug)) {
        return NextResponse.json({ error: 'Invalid address.' }, { status: 400 });
      }
      const slugExists = await prisma.universe.findUnique({
        where: { slug: data.slug },
      });
      
      if (slugExists) {
        return NextResponse.json(
          { error: 'Universe with this slug already exists' },
          { status: 409 }
        );
      }
    }
    
    // Verify owner exists if being changed
    if (data.ownerId) {
      const owner = await prisma.user.findUnique({
        where: { id: data.ownerId },
      });
      
      if (!owner) {
        return NextResponse.json(
          { error: 'Owner user not found' },
          { status: 404 }
        );
      }
    }
    
    const updateData: any = {};
    // Address, visibility and the two switches are written only when they differ, so a page that did not mean to
    // change them cannot undo a change that lands between the read above and this write.
    if (data.slug !== undefined && data.slug !== existing.slug) updateData.slug = data.slug;
    if (data.name !== undefined) updateData.name = data.name;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.ownerId !== undefined) updateData.ownerId = data.ownerId;
    // Passed on here too (a service call): dated like an accepted offer, so nothing reads the new owner as owner all along
    const passedOn = data.ownerId !== undefined && data.ownerId !== existing.ownerId;
    if (passedOn) Object.assign(updateData, { ownerSince: new Date(), previousOwnerId: existing.ownerId });
    if (data.isPublic !== undefined && data.isPublic !== existing.isPublic) updateData.isPublic = data.isPublic;
    if (data.featured !== undefined) updateData.featured = data.featured;
    if (data.hideBotConversations !== undefined && data.hideBotConversations !== existing.hideBotConversations) updateData.hideBotConversations = data.hideBotConversations;
    if (data.allowVoiceBots !== undefined) updateData.allowVoiceBots = data.allowVoiceBots;
    if (data.allowVisitingBricks !== undefined && data.allowVisitingBricks !== existing.allowVisitingBricks) updateData.allowVisitingBricks = data.allowVisitingBricks;
    if (data.thumbnailUrl !== undefined) {
      updateData.thumbnailUrl = data.thumbnailUrl || null;
    }
    
    const save = (db: Prisma.TransactionClient) => db.universe.update({
      // A new address is only ever written over the one it was checked against, and a hand-over only over the owner it was.
      where: { id, ...(updateData.slug === undefined ? {} : { slug: existing.slug }), ...(passedOn ? { ownerId: existing.ownerId } : {}) },
      data: updateData,
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });
    const universe = updateData.slug === undefined && !passedOn ? await save(prisma) : await prisma.$transaction(async tx => {
      const leave = updateData.slug === undefined ? null : await keepBuiltAddress(tx, { kind: 'universe', id, slug: existing.slug, next: updateData.slug as string }, async () =>
        (await tx.room.findMany({
          where: { world: { universeId: id } },
          select: { id: true, slug: true, wamUrl: true, world: { select: { slug: true } } },
        })).map(({ world, ...room }) => ({ ...room, universe: existing.slug, world: world.slug })));
      // The old owner's membership reaches back with the hand-over or not at all (the same order as accepting an offer)
      if (passedOn) await memberSinceOwning(tx, existing);
      const saved = await save(tx);
      await leave?.();
      return saved;
    }, { timeout: 120_000 });
    
    return NextResponse.json(universe);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    // The row to write was not as it was read: its address or owner changed (or it went) at that moment
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      return NextResponse.json({ error: 'This universe changed at the same moment. Load it again and retry.' }, { status: 409 });
    }
    if (error instanceof RoomAddressError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof z.ZodError) {
      const errorMessages = error.issues.map(issue => 
        `${issue.path.join('.')}: ${issue.message}`
      ).join(', ');
      return NextResponse.json(
        { 
          error: 'Validation error', 
          message: errorMessages,
          details: error.issues 
        },
        { status: 400 }
      );
    }
    console.error('Error updating universe:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// DELETE /api/admin/universes/[id] - Delete a universe
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check if using admin token or session
    const authHeader = request.headers.get('authorization');
    const isAdminToken = authHeader?.startsWith('Bearer ') && 
      authHeader.replace('Bearer ', '').trim() === process.env.ADMIN_API_TOKEN;
    
    let userId: string | null = null;
    let isSuperAdminSession = false;
    
    if (!isAdminToken) {
      // Try to get user from session
      const { getSessionUser } = await import('@/lib/auth-session');
      const sessionUser = await getSessionUser(request);
      if (!sessionUser) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      userId = sessionUser.id;
      isSuperAdminSession = sessionUser.isSuperAdmin;
    } else {
      // Admin token - require it
      requireAuth(request);
    }
    
    const { id } = await params;
    const universe = await prisma.universe.findUnique({
      where: { id },
    });
    
    if (!universe) {
      return NextResponse.json(
        { error: 'Universe not found' },
        { status: 404 }
      );
    }
    
    // If using session auth (not admin token), ensure user owns the universe
    if (userId && !isAdminToken && !isSuperAdminSession && universe.ownerId !== userId) {
      return NextResponse.json(
        { error: 'Forbidden' },
        { status: 403 }
      );
    }
    
    // A waiting ownership offer goes with the universe; the card that offered it to someone goes too
    const pendingOffer = await prisma.ownershipOffer.findUnique({ where: { universeId: id }, select: { id: true, toUserId: true } });
    // An owner's own session deletes only while it is STILL the owner, in the very statement that deletes (the check above can be a moment old:
    // an ownership offer accepted since then would otherwise let this request delete the successor's Universe, with its team Library and every
    // version in it). Super admins and the admin token may delete any.
    const mustStillOwn = userId !== null && !isAdminToken && !isSuperAdminSession;
    try {
      await deleteWithBotData({ universeId: id }, (tx) => tx.universe.delete({ where: mustStillOwn && userId ? { id, ownerId: userId } : { id } }));
    } catch (error) {
      // No row matched: it is gone already (a second press), or the caller may no longer delete it
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        if (!(await prisma.universe.findUnique({ where: { id }, select: { id: true } }))) return NextResponse.json({ error: 'Universe not found' }, { status: 404 });
        if (mustStillOwn) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      throw error;
    }
    // Its team Library went with it, and the database listed the files of every team copy for removal as the rows went: take them out
    // of the bucket now (never a reason to fail the deletion; whatever the bucket does not remove stays listed for the next pass)
    await retireLibraryFiles();
    if (pendingOffer) await clearOffered(pendingOffer.toUserId, pendingOffer.id);
    
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error deleting universe:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

