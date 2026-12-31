import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { deleteWithBotData } from '@/lib/bot-privacy';
import { z } from 'zod';
import { bindWam, lockRoomParents, patchWamMapUrl, storedMapMatches, validWamSegment } from '@/lib/map-storage';
import { reportFailure } from '@/lib/report-failure';
import {
  configuredPlayUrl, discoveryBinding, findRoomWam, findSwitchTarget, keepBuiltAddress, reserveRoomAddress, retireRoomWams, RoomAddressError,
  roomBinding, roomWamAddresses,
} from '@/lib/room-wam';
import { getViewer, memberWorldIdsOf } from '@/lib/access-scope';
import { canSeeRoom } from '@/lib/room-visibility';
import { isStaleSave, staleMessage } from '@/lib/stale-save';

class MapSwitchError extends Error {}

const updateRoomSchema = z.object({
  slug: z.string().min(1).max(100).refine(validWamSegment, 'Invalid room address.').optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().optional().nullable(),
  mapUrl: z.string().url().optional().nullable().or(z.literal('')),
  templateMapId: z.string().uuid().optional().nullable(),
  isPublic: z.boolean().optional(),
  // What the page loaded, for the settings a stale page must not put back (lib/stale-save.ts).
  loaded: z.object({
    slug: z.string(),
    isPublic: z.boolean(),
    mapUrl: z.string().nullable(),
    templateMapId: z.string().nullable(),
  }).partial().optional(),
});

// GET /api/admin/rooms/[id]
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
    let room = await prisma.room.findUnique({
      where: { id },
      include: {
        world: {
          select: {
            id: true,
            name: true,
            slug: true,
            isPublic: true,
            universe: {
              select: {
                id: true,
                name: true,
                slug: true,
                ownerId: true,
                isPublic: true,
              },
            },
          },
        },
        templateMap: {
          select: {
            id: true,
            name: true,
            previewImageUrl: true,
            template: {
              select: {
                id: true,
                slug: true,
                name: true,
                category: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    
    // A private room, or one in a private world or universe, is only for the universe's owner, the world's members
    // and super admins; to anyone else it doesn't exist.
    const memberWorldIds = sessionUser && room ? await memberWorldIdsOf(sessionUser.id, [room.world.id]) : new Set<string>();
    if (!room || (!isAdminToken && !canSeeRoom(room, sessionUser, memberWorldIds))) {
      return NextResponse.json(
        { error: 'Room not found' },
        { status: 404 }
      );
    }
    
    // Check permissions for editing (but allow viewing for anyone)
    // `manages` is true only if user is universe owner OR has editor/admin tags; super admins can also edit and
    // delete (`canEdit`) without running the room's world.
    let manages = false;
    if (userId && !isAdminToken) {
      // Check if user owns the universe or has editor/admin tags in the world
      const isUniverseOwner = room.world.universe.ownerId === userId;
      const hasEditPermission = await prisma.worldMember.findFirst({
        where: {
          worldId: room.worldId,
          userId: userId,
          tags: {
            hasSome: ['admin', 'editor'],
          },
        },
      });
      
      manages = isUniverseOwner || !!hasEditPermission;
    } else if (isAdminToken) {
      manages = true;
    }
    const canEdit = manages || sessionUser?.isSuperAdmin === true;
    
    // Save reloads this page. Never create an overlay here, even for an unvisited room.
    const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
    const play = configuredPlayUrl();
    if (room.mapUrl && storage && token && play) {
      try {
        const domain = new URL(play).hostname;
        const { world, slug } = room;
        const addresses = roomWamAddresses(storage, domain, world.universe.slug, world.slug, slug, room.wamUrl);
        const file = await findRoomWam(storage, token, addresses);
        if (file && file.url !== room.wamUrl) {
          await bindWam(prisma, {
            where: discoveryBinding(room, file.url, world.universe.slug, world.slug, file.url !== addresses[0].url),
            data: { wamUrl: file.url },
          }, room.worldId, world.universe.slug, world.slug);
          room = { ...room, wamUrl: file.url };
        }
      } catch (error) {
        console.warn('Could not sync the room WAM address:', error);
        reportFailure('api/admin/rooms/[id]', 'Could not sync the room WAM address', error);
      }
    }

    // Get star count and check if current user has starred
    const starCount = await prisma.favorite.count({
      where: {
        roomId: id,
      },
    });

    let isStarred = false;
    if (userId && !isAdminToken) {
      const userFavorite = await prisma.favorite.findFirst({
        where: {
          userId: userId,
          roomId: id,
        },
      });
      isStarred = !!userFavorite;
    }

    // Return room with canEdit flag and star information
    const responseData = {
      ...room,
      canEdit,
      manages,
      isStarred,
      starCount,
    };
    
    return NextResponse.json(responseData);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error fetching room:', error);
    reportFailure('api/admin/rooms/[id]', 'Error fetching room', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/rooms/[id]
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let madePrivate = false;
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
    const body = await request.json();
    
    // Normalize empty strings to null for optional fields
    if (body.description === '') {
      body.description = null;
    }
    if (body.mapUrl === '') {
      body.mapUrl = null;
    }
    if (body.templateMapId === '') {
      body.templateMapId = null;
    }
    
    const data = updateRoomSchema.parse(body);
    
    const existing = await prisma.room.findUnique({
      where: { id },
      include: {
        world: {
          include: {
            universe: {
              select: {
                id: true,
                slug: true,
                ownerId: true,
              },
            },
          },
        },
      },
    });
    
    if (!existing) {
      return NextResponse.json(
        { error: 'Room not found' },
        { status: 404 }
      );
    }
    
    // If using session auth (not admin token), check permissions
    if (userId && !isAdminToken && !isSuperAdminSession) {
      // Check if user owns the universe or has editor/admin tags in the world
      const isUniverseOwner = existing.world.universe.ownerId === userId;
      const hasEditPermission = await prisma.worldMember.findFirst({
        where: {
          worldId: existing.worldId,
          userId: userId,
          tags: {
            hasSome: ['admin', 'editor'],
          },
        },
      });
      
      if (!isUniverseOwner && !hasEditPermission) {
        return NextResponse.json(
          { error: 'You can only update rooms in worlds where you are an editor/admin or own the universe' },
          { status: 403 }
        );
      }
    }
    
    // Before the other checks, so a stale page hears that it is stale. The map is checked once it is resolved.
    if (!isAdminToken && isStaleSave(data.loaded, existing, { slug: data.slug, isPublic: data.isPublic })) {
      return NextResponse.json({ error: staleMessage('room', data.loaded) }, { status: 409 });
    }
    
    // Check if slug is being changed and already exists
    if (data.slug && data.slug !== existing.slug) {
      const slugExists = await prisma.room.findUnique({
        where: {
          worldId_slug: {
            worldId: existing.worldId,
            slug: data.slug,
          },
        },
      });
      
      if (slugExists) {
        return NextResponse.json(
          { error: 'Room with this slug already exists in this world' },
          { status: 409 }
        );
      }
    }
    
    // Handle templateMapId - if provided, fetch the template map and use its mapUrl
    let mapUrl: string | undefined = undefined;
    const templateMapId = data.templateMapId;
    
    if (templateMapId !== null && templateMapId !== undefined) {
      const templateMap = await prisma.roomTemplateMap.findUnique({
        where: { id: templateMapId },
      });
      
      if (!templateMap) {
        return NextResponse.json(
          { error: 'Template map not found' },
          { status: 404 }
        );
      }
      
      if (!templateMap.isActive) {
        return NextResponse.json(
          { error: 'Template map is not active' },
          { status: 400 }
        );
      }
      
      // Always use template map's URL when templateMapId is provided
      // Ignore any mapUrl that was sent - the template map's URL takes precedence
      mapUrl = templateMap.mapUrl;
    } else if (templateMapId === null) {
      // If templateMapId is explicitly set to null, use provided mapUrl or keep existing
      if (data.mapUrl !== undefined && data.mapUrl !== null) {
        mapUrl = data.mapUrl;
      } else {
        mapUrl = existing.mapUrl || undefined;
      }
    } else if (data.mapUrl !== undefined) {
      // If templateMapId is not provided but mapUrl is, use the provided mapUrl
      mapUrl = data.mapUrl || undefined;
    }
    // If neither templateMapId nor mapUrl is provided, mapUrl stays undefined (won't update)
    
    // Another map address with no template named takes the room off its template: that is a change to check too.
    const clearsTemplate = templateMapId === undefined && mapUrl !== undefined && mapUrl !== existing.mapUrl;
    if (!isAdminToken && isStaleSave(data.loaded, existing, { mapUrl, templateMapId: clearsTemplate ? null : templateMapId })) {
      return NextResponse.json({ error: staleMessage('room', data.loaded) }, { status: 409 });
    }
    
    const updateData: typeof data = {};
    if (data.slug !== undefined && data.slug !== existing.slug) updateData.slug = data.slug;
    if (data.name !== undefined) updateData.name = data.name;
    if (data.description !== undefined) updateData.description = data.description;
    if (mapUrl !== undefined && mapUrl !== existing.mapUrl) {
      updateData.mapUrl = mapUrl;
      if (clearsTemplate) updateData.templateMapId = null;
    }
    if (templateMapId !== undefined) {
      updateData.templateMapId = templateMapId;
    }
    // Written only when it differs, so it cannot undo a change that lands between the read above and this write.
    if (data.isPublic !== undefined && data.isPublic !== existing.isPublic) updateData.isPublic = data.isPublic;
    
    const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
    const play = configuredPlayUrl();
    // Choosing the current map again checks the file, and switches it if an earlier switch never reached it.
    const reselected = updateData.mapUrl === undefined && updateData.slug === undefined &&
      (!!data.templateMapId || !!data.mapUrl);
    if (reselected && mapUrl && storage && token && play) {
      try {
        const { world, slug, wamUrl } = existing;
        const addresses = roomWamAddresses(storage, new URL(play).hostname, world.universe.slug, world.slug, slug, wamUrl);
        const file = await findRoomWam(storage, token, addresses);
        if (file && !await storedMapMatches(file.url, mapUrl, token)) updateData.mapUrl = mapUrl;
      } catch (error) {
        console.error('Could not check the saved map:', error);
        reportFailure('api/admin/rooms/[id]', 'Could not check the saved map', error);
        return NextResponse.json({ error: 'Could not check the saved map. Please try again.' }, { status: 503 });
      }
    }

    const changeMap = updateData.mapUrl !== undefined;
    const selectsMap = data.mapUrl !== undefined || data.templateMapId !== undefined || updateData.slug !== undefined;
    const update = {
      // Even a template with the same URL must not attach to a different map after a concurrent switch.
      where: selectsMap ? { id, slug: existing.slug, mapUrl: existing.mapUrl, templateMapId: existing.templateMapId } : { id },
      data: updateData,
      include: {
        world: {
          include: {
            universe: {
              select: {
                id: true,
                name: true,
                slug: true,
              },
            },
          },
        },
        templateMap: {
          select: {
            id: true,
            name: true,
            mapUrl: true,
            previewImageUrl: true,
            template: {
              select: {
                id: true,
                slug: true,
                name: true,
                category: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
    } as const;
    if (updateData.slug !== undefined) {
      if (changeMap) {
        return NextResponse.json({
          error: 'Save a map change separately. Changing the address does not move saved areas or objects.',
        }, { status: 409 });
      }
      const { world, slug } = existing;
      let leave: (() => Promise<void>) | undefined;
      const renamed = await reserveRoomAddress(prisma, world.universe.slug, world.slug, updateData.slug, async tx => {
        leave = await keepBuiltAddress(tx, { kind: 'room', id, slug, next: updateData.slug! }, async () => {
          // Read under the lock: a visit may just have bound the room to a file under another host name.
          const bound = await tx.room.findUnique({ where: { id }, select: { wamUrl: true } });
          return [{ id, universe: world.universe.slug, world: world.slug, slug, wamUrl: bound?.wamUrl }];
        });
        return tx.room.update({ ...update, data: { ...updateData, wamUrl: null } });
      }, existing, async () => leave?.());
      return NextResponse.json(renamed);
    }
    if (!changeMap || !storage || !token || !play) {
      return NextResponse.json(await prisma.room.update(update));
    }

    // A WAM change can become visible even if the following database commit fails.
    // Commit a requested restriction first. Never replay a change to public during repair.
    if (existing.isPublic && updateData.isPublic === false) {
      await prisma.room.update({
        where: {
          ...roomBinding(existing), isPublic: true,
          world: { slug: existing.world.slug, universe: { slug: existing.world.universe.slug } },
        },
        data: { isPublic: false },
        select: { id: true },
      });
      madePrivate = true;
    }
    const expectedPublic = madePrivate ? false : existing.isPublic;

    // Only a real map switch takes a row lock. Keep it through the bounded HEAD and PATCH
    // so a late save cannot reverse a newer switch. A failed switch can be retried.
    let confirmedUrl: string | undefined;
    const room = await prisma.$transaction(async tx => {
      const deadline = Date.now() + 19_000;
      const saved = await tx.room.update({
        ...update, where: { ...update.where, isPublic: expectedPublic },
      });
      // Lock the names we authorized before deriving any storage key. A rename may
      // have committed while this transaction waited for the room or either parent.
      const { world, slug } = existing;
      if (saved.worldId !== existing.worldId ||
          !await lockRoomParents(tx, saved.worldId, world.universe.slug, world.slug)) {
        throw new RoomAddressError(409, 'The world address changed. Reload before saving.');
      }
      const addresses = roomWamAddresses(storage, new URL(play).hostname, world.universe.slug, world.slug, slug, saved.wamUrl);
      try {
        // The same choice as a visit: patching another copy would leave visitors on the old map.
        const target = await findSwitchTarget(storage, token, addresses, deadline);
        if (target && await patchWamMapUrl(storage, target.path, saved.mapUrl!, token, deadline)) {
          confirmedUrl = target.url;
        }
      } catch (cause) {
        throw new MapSwitchError('Could not confirm the map change. Please retry the selected map.', { cause });
      }
      if (confirmedUrl && saved.wamUrl !== confirmedUrl) {
        await tx.room.update({ where: { id }, data: { wamUrl: confirmedUrl } });
        return { ...saved, wamUrl: confirmedUrl };
      }
      return saved;
    }, { timeout: 20_000 }).catch(async error => {
      if (!confirmedUrl) throw error;
      // An interrupted commit may already have succeeded. Otherwise, repair the selection
      // only. A concurrent name, description or visibility change must survive.
      const selection = { mapUrl: updateData.mapUrl, templateMapId: updateData.templateMapId, wamUrl: confirmedUrl };
      const identity = { id, worldId: existing.worldId, slug: existing.slug };
      try {
        const committed = await prisma.room.findUnique({ where: { ...identity, ...selection }, include: update.include });
        // The row may also be gone or have a newer selection. Never roll that selection back.
        const saved = committed ?? await prisma.$transaction(async tx => {
          const deadline = Date.now() + 6_000;
          // The original selection may have been switched away and back. Take the row lock
          // with a provisional update and commit only if the durable file still confirms it.
          const candidate = await tx.room.update({
            where: { ...roomBinding(existing), isPublic: expectedPublic, templateMapId: existing.templateMapId },
            data: selection, include: update.include,
          });
          if (!await lockRoomParents(tx, candidate.worldId, existing.world.universe.slug, existing.world.slug) ||
              !await storedMapMatches(selection.wamUrl, candidate.mapUrl!, token, deadline)) {
            throw new RoomAddressError(409, 'The saved map changed during recovery. Reload before trying again.');
          }
          return candidate;
        }, { timeout: 7_000 });
        if ((updateData.name !== undefined && saved.name !== updateData.name) ||
            (updateData.description !== undefined && saved.description !== updateData.description) ||
            (updateData.isPublic !== undefined && saved.isPublic !== updateData.isPublic)) {
          throw new RoomAddressError(409, 'The map was saved. Reload and check the other room details before saving again.');
        }
        return saved;
      } catch (cause) {
        if (cause instanceof RoomAddressError) throw cause;
        const changed = cause instanceof Error && 'code' in cause && cause.code === 'P2025';
        console.error('Could not confirm the room record after saving the map:', cause);
        reportFailure('api/admin/rooms/[id]', 'Could not confirm the room record after saving the map', cause);
        throw new RoomAddressError(changed ? 409 : 503,
          'Storage accepted the map change, but the room record could not be confirmed. Reload and check the selection before retrying.');
      }
    });
    return NextResponse.json(room);
  } catch (error) {
    if (madePrivate) {
      const conflict = error instanceof Error && 'code' in error && error.code === 'P2025';
      const status = error instanceof RoomAddressError ? error.status : conflict ? 409 : 503;
      return NextResponse.json({
        error: 'The room was made private before switching maps. Reload to check the map and visibility before retrying.',
      }, { status });
    }
    if (error instanceof RoomAddressError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof MapSwitchError) {
      console.error('Map switch failed:', error);
      reportFailure('api/admin/rooms/[id]', 'Map switch failed', error);
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    if (error instanceof Error && 'code' in error && error.code === 'P2025') {
      return NextResponse.json({ error: 'Room changed while saving. Reload and try again.' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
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
    console.error('Error updating room:', error);
    reportFailure('api/admin/rooms/[id]', 'Error updating room', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// DELETE /api/admin/rooms/[id]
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
    const room = await prisma.room.findUnique({
      where: { id },
      include: {
        world: {
          include: {
            universe: {
              select: {
                id: true,
                slug: true,
                ownerId: true,
              },
            },
          },
        },
      },
    });
    
    if (!room) {
      return NextResponse.json(
        { error: 'Room not found' },
        { status: 404 }
      );
    }
    
    // If using session auth (not admin token), check permissions
    const mustStillMay = userId && !isAdminToken && !isSuperAdminSession ? userId : null;
    const refused = () => NextResponse.json(
      { error: 'You can only delete rooms in worlds where you are an editor/admin or own the universe' },
      { status: 403 }
    );
    if (mustStillMay) {
      // Check if user owns the universe or has editor/admin tags in the world
      const isUniverseOwner = room.world.universe.ownerId === mustStillMay;
      const hasEditPermission = await prisma.worldMember.findFirst({
        where: {
          worldId: room.worldId,
          userId: mustStillMay,
          tags: {
            hasSome: ['admin', 'editor'],
          },
        },
      });
      
      if (!isUniverseOwner && !hasEditPermission) return refused();
    }
    
    // The delete asks again in its own statement: the role or the universe may have changed hands since the check above
    const where: Prisma.RoomWhereUniqueInput = mustStillMay
      ? { id, world: { OR: [
          { universe: { ownerId: mustStillMay } },
          { members: { some: { userId: mustStillMay, tags: { hasSome: ['admin', 'editor'] } } } },
        ] } }
      : { id };
    const removeRoom = () => deleteWithBotData({ roomId: id }, (tx) => tx.room.delete({
      where, include: { world: { select: { slug: true, universe: { select: { slug: true } } } } },
    }));
    let deleted: Awaited<ReturnType<typeof removeRoom>>;
    try {
      deleted = await removeRoom();
    } catch (error) {
      // No row matched: it is gone already (a second press), or the caller may no longer delete it
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        if (!(await prisma.room.findUnique({ where: { id }, select: { id: true } }))) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
        if (mustStillMay) return refused();
      }
      throw error;
    }
    // The row as deleted: a rename during this request must not move the file another room now has at the old address.
    // Only after the room is gone: a delete that failed must leave its map where it is.
    await retireRoomWams(prisma, deleted.world.universe.slug, deleted.world.slug, deleted);
    
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error deleting room:', error);
    reportFailure('api/admin/rooms/[id]', 'Error deleting room', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

