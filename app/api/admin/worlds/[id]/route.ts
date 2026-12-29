import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { deleteWithBotData } from '@/lib/bot-privacy';
import { z } from 'zod';
import { validWamSegment } from '@/lib/map-storage';
import { FEATURED_FORBIDDEN, refusesFeaturedChange } from '@/lib/featured';
import { getViewer, memberWorldIdsOf } from '@/lib/access-scope';
import { canSeeRoom, canSeeWorld, isRestricted } from '@/lib/room-visibility';
import { editsRoomsIn, roomsOpenByRole } from '@/lib/room-entry';
import { tellGameRoomsInside, turnAwayThoseInside } from '@/lib/room-turn-away';
import { isStaleSave, staleMessage } from '@/lib/stale-save';
import { keepBuiltAddress, RoomAddressError } from '@/lib/room-wam';

const updateWorldSchema = z.object({
  slug: z.string().min(1).max(100).optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().optional().nullable(),
  isPublic: z.boolean().optional(),
  featured: z.boolean().optional(),
  thumbnailUrl: z.string().url().optional().nullable().or(z.literal('')),
  // What the page loaded, for the settings a stale page must not put back (lib/stale-save.ts).
  loaded: z.object({ slug: z.string(), isPublic: z.boolean() }).partial().optional(),
});

// GET /api/admin/worlds/[id]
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
    const world = await prisma.world.findUnique({
      where: { id },
      include: {
        universe: {
          select: {
            id: true,
            name: true,
            slug: true,
            ownerId: true,
            isPublic: true,
          },
        },
        rooms: {
          select: {
            id: true,
            isPublic: true,
            enterRoleIds: true,
            slug: true,
            name: true,
            description: true,
            mapUrl: true,
            _count: {
              select: {
                favorites: true,
              },
            },
          },
        },
        _count: {
          select: {
            members: true,
          },
        },
      },
    });
    
    // A private world, or one in a private universe, is only for the universe's owner, the world's members and super
    // admins; to anyone else it doesn't exist.
    const memberWorldIds = sessionUser && world ? await memberWorldIdsOf(sessionUser.id, [world.id]) : new Set<string>();
    if (!world || (!isAdminToken && !canSeeWorld(world, sessionUser, memberWorldIds))) {
      return NextResponse.json(
        { error: 'World not found' },
        { status: 404 }
      );
    }
    let rooms = world.rooms;
    if (!isAdminToken) {
      const openByRole = await roomsOpenByRole(sessionUser?.id, world.rooms.map((room) => ({ ...room, world })));
      // A room open to chosen roles only still shows here to the people who edit the world's rooms: they manage it
      const editor = !!sessionUser && world.rooms.some(isRestricted) && (await editsRoomsIn(sessionUser.id, world.id));
      rooms = world.rooms.filter(
        (room) => canSeeRoom({ ...room, world }, sessionUser, memberWorldIds, openByRole) || (editor && isRestricted(room)),
      );
    }
    
    // Allow viewing for anyone, but include ownership info
    // `manages` is true only if user is universe owner OR has editor/admin tags; super admins can also edit and
    // delete (`canEdit`) without running the world.
    let manages = false;
    if (userId && !isAdminToken) {
      manages = world.universe.ownerId === userId;
      if (!manages) {
        // Check if user has editor or admin tags
        const member = await prisma.worldMember.findFirst({
          where: {
            worldId: world.id,
            userId: userId,
            tags: {
              hasSome: ['admin', 'editor'],
            },
          },
        });
        manages = !!member;
      }
    } else if (isAdminToken) {
      manages = true;
    }
    const canEdit = manages || sessionUser?.isSuperAdmin === true;
    
    // Stars on the world itself (its rooms' stars are counted on the rooms).
    const starCount = await prisma.favorite.count({ where: { worldId: world.id, roomId: null } });
    const isStarred = userId
      ? !!(await prisma.favorite.findFirst({ where: { userId, worldId: world.id, roomId: null }, select: { id: true } }))
      : false;

    const responseData = {
      ...world,
      // Which roles open a room is for the people who set it (they read it from the room), hidden roles included
      rooms: rooms.map(({ enterRoleIds: _enterRoleIds, ...room }) => room),
      canEdit,
      manages,
      starCount,
      isStarred,
    };
    
    return NextResponse.json(responseData);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error fetching world:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/worlds/[id]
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
    
    const data = updateWorldSchema.parse(body);
    
    const existing = await prisma.world.findUnique({
      where: { id },
      include: {
        universe: {
          select: {
            ownerId: true,
            slug: true,
          },
        },
      },
    });
    
    if (!existing) {
      return NextResponse.json(
        { error: 'World not found' },
        { status: 404 }
      );
    }
    
    // If using session auth (not admin token), ensure user owns the universe
    if (userId && !isAdminToken && !isSuperAdminSession && existing.universe.ownerId !== userId) {
      return NextResponse.json(
        { error: 'Forbidden' },
        { status: 403 }
      );
    }

    if (!isAdminToken && isStaleSave(data.loaded, existing, { slug: data.slug, isPublic: data.isPublic })) {
      return NextResponse.json({ error: staleMessage('world', data.loaded) }, { status: 409 });
    }
    
    if (refusesFeaturedChange(canFeature, data.featured, existing.featured)) {
      return NextResponse.json({ error: FEATURED_FORBIDDEN }, { status: 403 });
    }

    // Check if slug is being changed and already exists
    if (data.slug && data.slug !== existing.slug) {
      if (!validWamSegment(data.slug)) {
        return NextResponse.json({ error: 'Invalid address.' }, { status: 400 });
      }
      const slugExists = await prisma.world.findUnique({
        where: {
          universeId_slug: {
            universeId: existing.universeId,
            slug: data.slug,
          },
        },
      });
      
      if (slugExists) {
        return NextResponse.json(
          { error: 'World with this slug already exists in this universe' },
          { status: 409 }
        );
      }
    }
    
    const updateData: Prisma.WorldUpdateInput = {};
    // Address and visibility are written only when they differ, so a page that did not mean to change them cannot
    // undo a change that lands between the read above and this write.
    if (data.slug !== undefined && data.slug !== existing.slug) updateData.slug = data.slug;
    if (data.name !== undefined) updateData.name = data.name;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.isPublic !== undefined && data.isPublic !== existing.isPublic) updateData.isPublic = data.isPublic;
    if (data.featured !== undefined) updateData.featured = data.featured;
    if (data.thumbnailUrl !== undefined) {
      updateData.thumbnailUrl = data.thumbnailUrl || null;
    }
    
    const save = (db: Prisma.TransactionClient) => db.world.update({
      // A new address is only ever written over the one it was checked against.
      where: updateData.slug === undefined ? { id } : { id, slug: existing.slug },
      data: updateData,
      include: {
        universe: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
    });
    const world = updateData.slug === undefined ? await save(prisma) : await prisma.$transaction(async tx => {
      const universe = { id: existing.universeId, slug: existing.universe.slug };
      const leave = await keepBuiltAddress(tx, { kind: 'world', id, slug: existing.slug, next: updateData.slug as string, universe }, async () =>
        (await tx.room.findMany({ where: { worldId: id }, select: { id: true, slug: true, wamUrl: true } }))
          .map(room => ({ ...room, universe: existing.universe.slug, world: existing.slug })));
      const saved = await save(tx);
      await leave();
      return saved;
    }, { timeout: 120_000 });
    // Closing the world closes its rooms to whoever is not a member of it
    if (existing.isPublic && data.isPublic === false) await turnAwayThoseInside({ worldId: id });
    if (!existing.isPublic && data.isPublic === true) await tellGameRoomsInside({ worldId: id });
    
    return NextResponse.json(world);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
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
    console.error('Error updating world:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// DELETE /api/admin/worlds/[id]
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
    const world = await prisma.world.findUnique({
      where: { id },
      include: {
        universe: {
          select: {
            ownerId: true,
          },
        },
      },
    });
    
    if (!world) {
      return NextResponse.json(
        { error: 'World not found' },
        { status: 404 }
      );
    }
    
    // If using session auth (not admin token), ensure user owns the universe
    const mustStillOwn = userId && !isAdminToken && !isSuperAdminSession ? userId : null;
    if (mustStillOwn && world.universe.ownerId !== mustStillOwn) {
      return NextResponse.json(
        { error: 'Forbidden' },
        { status: 403 }
      );
    }
    
    // The delete asks again in its own statement: the universe may have changed hands since the check above
    try {
      await deleteWithBotData({ worldId: id }, (tx) => tx.world.delete({ where: mustStillOwn ? { id, universe: { ownerId: mustStillOwn } } : { id } }));
    } catch (error) {
      // No row matched: it is gone already (a second press), or the caller may no longer delete it
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        if (!(await prisma.world.findUnique({ where: { id }, select: { id: true } }))) return NextResponse.json({ error: 'World not found' }, { status: 404 });
        if (mustStillOwn) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      throw error;
    }
    
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error deleting world:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

