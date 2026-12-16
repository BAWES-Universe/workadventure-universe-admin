import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { deleteWithHiddenBotData } from '@/lib/bot-privacy';
import { z } from 'zod';
import { safeWamExists, getWamUrl, getWamPath, ensureWamFile, syncRoomWam, carryOverlayToNewPath, getWamDomain, type WamSyncResult } from '@/lib/map-storage';
import { getViewer, memberWorldIdsOf } from '@/lib/access-scope';
import { canSeeRoom } from '@/lib/room-visibility';

const updateRoomSchema = z.object({
  slug: z.string().min(1).max(100).optional(),
  /** The name the form was loaded with; a rename made from an out-of-date page is refused. */
  expectedSlug: z.string().optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().optional().nullable(),
  mapUrl: z.string().url().optional().nullable().or(z.literal('')),
  templateMapId: z.string().uuid().optional().nullable(),
  isPublic: z.boolean().optional(),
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
    
    // Sync WAM URL if map-storage is configured and room has a mapUrl
    if (room.mapUrl) {
      const publicMapStorageUrl = process.env.PUBLIC_MAP_STORAGE_URL;
      const mapStorageApiToken = process.env.MAP_STORAGE_API_TOKEN;
      const playUrl = process.env.PLAY_URL;
      
      if (publicMapStorageUrl && mapStorageApiToken && playUrl) {
        try {
          // Determine domain from PLAY_URL or use DEFAULT_DOMAIN
          let domain: string;
          if (process.env.DEFAULT_DOMAIN) {
            domain = process.env.DEFAULT_DOMAIN;
          } else {
            try {
              const playUrlObj = new URL(playUrl);
              domain = playUrlObj.hostname;
            } catch {
              domain = 'workadventure.localhost'; // Fallback
            }
          }
          
          const wamPath = getWamPath(domain, room.world.universe.slug, room.world.slug, room.slug);
          const computedWamUrl = getWamUrl(domain, room.world.universe.slug, room.world.slug, room.slug, publicMapStorageUrl);
          
          // Check if WAM exists in map-storage
          const wamExists = await safeWamExists(publicMapStorageUrl, wamPath, mapStorageApiToken);
          
          if (wamExists) {
            // WAM exists, update database if not already set
            if (!room.wamUrl || room.wamUrl !== computedWamUrl) {
              await prisma.room.update({
                where: { id: room.id },
                data: { wamUrl: computedWamUrl } as any,
              });
              // Re-fetch room to get updated data
              room = await prisma.room.findUnique({
                where: { id: room.id },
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
                          name: true,
                          slug: true,
                          category: {
                            select: {
                              id: true,
                              name: true,
                              slug: true,
                            },
                          },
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
            }
          } else if (!room.wamUrl && room.mapUrl) {
            // WAM doesn't exist but room has mapUrl - try to create it
            try {
              // Under the per-room lock, looking again first: a file a concurrent save just created is kept.
              const ensured = await ensureWamFile({
                publicMapStorageUrl,
                apiToken: mapStorageApiToken,
                playUrl,
                wamPath,
                mapUrl: room.mapUrl,
              });
              if (ensured === 'skipped') {
                throw new Error('Map-storage could not say whether the WAM file exists; left it untouched');
              }
              
              // Update room with wamUrl in database
              await prisma.room.update({
                where: { id: room.id },
                data: { wamUrl: computedWamUrl } as any,
              });
              // Re-fetch room to get updated data
              room = await prisma.room.findUnique({
                where: { id: room.id },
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
                          name: true,
                          slug: true,
                          category: {
                            select: {
                              id: true,
                              name: true,
                              slug: true,
                            },
                          },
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
            } catch (wamError) {
              // Log error but continue - WAM creation is optional
              console.error('Failed to create WAM file for room detail page:', wamError);
            }
          }
        } catch (error) {
          // Log error but continue - WAM sync is optional
          console.error('Error syncing WAM URL for room:', error);
        }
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
                ownerId: true,
                slug: true,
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
    
    // A rename made from a page that was loaded before the room was renamed would move the room somewhere the person
    // never saw: refused, nothing is changed (Opus on Orbit #1116).
    if (data.expectedSlug !== undefined && data.expectedSlug !== existing.slug) {
      return NextResponse.json(
        { error: 'This room was renamed while you were editing. Nothing was changed. Reload and try again.' },
        { status: 409 }
      );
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
    let templateMapId: string | null | undefined = data.templateMapId;
    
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
    
    // A name is written only when it really changes. The details form sends the name it read on every save, and writing
    // that back would move a room that was renamed meanwhile back to its old address without any of the rename checks
    // (GPT read of Orbit #1116).
    const isRename = data.slug !== undefined && data.slug !== existing.slug;
    const updateData: any = {};
    if (isRename) updateData.slug = data.slug;
    if (data.name !== undefined) updateData.name = data.name;
    if (data.description !== undefined) updateData.description = data.description;
    if (mapUrl !== undefined) {
      updateData.mapUrl = mapUrl;
    }
    if (templateMapId !== undefined) {
      updateData.templateMapId = templateMapId;
    } else if (data.mapUrl) {
      // A map link sent without a template makes it a custom-map room (a room that still has a template can only get here
      // through the API): the template would otherwise replace the link on the next save. Always written, so the decision
      // never rests on a read taken without the lock (Opus on Orbit #1116).
      updateData.templateMapId = null;
    }
    if (data.isPublic !== undefined) updateData.isPublic = data.isPublic;
    
    // A rename commits only if the room still has the name its items were copied from: a second rename of the same
    // room that got in first leaves this one to fail here (409), not to move the room away from edits made at the other
    // new address (CodeRabbit on Orbit #1116).
    const saveRoom = () => prisma.room.update({
      where: isRename ? { id, slug: existing.slug } : { id },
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
    });
    let room: Awaited<ReturnType<typeof saveRoom>> | undefined;

    // A rename moves the room to a new address in map-storage. Its placed items are carried there BEFORE the new name is
    // saved, so a visit to the new address can never meet an empty overlay, and a failure leaves the old name in place.
    // The new address stays reserved (its lock held) until the new name is saved, and the name is looked at again once
    // the lock is held, so two rooms racing for one name cannot leave the loser's furniture at the winner's address.
    const storageUrl = process.env.PUBLIC_MAP_STORAGE_URL;
    const storageToken = process.env.MAP_STORAGE_API_TOKEN;
    const playUrl = process.env.PLAY_URL;
    const carriedMapUrl = mapUrl ?? existing.mapUrl;
    if (data.slug !== undefined && data.slug !== existing.slug && storageUrl && storageToken && playUrl && carriedMapUrl) {
      const domain = getWamDomain(playUrl);
      const universeSlug = existing.world.universe.slug;
      const newSlug = data.slug;
      let carried: Awaited<ReturnType<typeof carryOverlayToNewPath<Awaited<ReturnType<typeof saveRoom>>>>>;
      try {
        carried = await carryOverlayToNewPath({
          publicMapStorageUrl: storageUrl,
          apiToken: storageToken,
          roomId: existing.id,
          fromWamPath: getWamPath(domain, universeSlug, existing.world.slug, existing.slug),
          toWamPath: getWamPath(domain, universeSlug, existing.world.slug, newSlug),
          mapUrl: carriedMapUrl,
          isDestinationFree: async () =>
            !(await prisma.room.findUnique({ where: { worldId_slug: { worldId: existing.worldId, slug: newSlug } } })),
          commit: saveRoom,
        });
      } catch (carryError) {
        console.error('Failed to move the room items to the new address:', carryError);
        carried = { result: 'skipped' };
      }
      if (carried.result === 'taken') {
        return NextResponse.json(
          { error: 'Room with this slug already exists in this world' },
          { status: 409 }
        );
      }
      if (carried.result === 'conflict') {
        return NextResponse.json(
          { error: 'A room that used this name earlier left different placed items at that address. Nothing was changed. Choose another name.' },
          { status: 409 }
        );
      }
      if (carried.result === 'skipped') {
        return NextResponse.json(
          { error: "Couldn't move this room's placed items to its new name right now. Nothing was changed. Try again." },
          { status: 503 }
        );
      }
      if (carried.commitFailed) {
        const failure = carried.commitFailed.error;
        if (failure && typeof failure === 'object' && (failure as { code?: unknown }).code === 'P2025') {
          return NextResponse.json(
            { error: 'This room was renamed or removed while you were saving. Nothing was changed. Reload and try again.' },
            { status: 409 }
          );
        }
        throw failure; // the name could not be saved: the usual error answer
      }
      room = carried.committed;
    }

    if (!room) room = await saveRoom();

    // A template room takes its template's current map link on a save that does not send the map, as it did when the
    // form sent the template every time. This happens AFTER the save and only if the room is still exactly as that save
    // left it (same template, same link): a switch to a custom map that committed meanwhile is never overwritten
    // (Opus on Orbit #1116).
    let refreshedFromTemplate = false;
    try {
      if (existing.templateMapId && data.templateMapId === undefined && data.mapUrl === undefined) {
        const roomsTemplate = await prisma.roomTemplateMap.findUnique({ where: { id: existing.templateMapId } });
        if (roomsTemplate?.isActive && roomsTemplate.mapUrl !== room.mapUrl) {
          const moved = await prisma.room.updateMany({
            where: { id: room.id, templateMapId: existing.templateMapId, mapUrl: room.mapUrl },
            data: { mapUrl: roomsTemplate.mapUrl },
          });
          if (moved.count === 1) {
            room = { ...room, mapUrl: roomsTemplate.mapUrl };
            refreshedFromTemplate = true;
          }
        }
      }
    
    } catch (refreshError) {
      // The save is already committed: a refresh that fails is logged, the person is not told the save failed.
      console.error('Could not refresh the room map link from its template:', refreshError);
    }
    
    // Keep the room's editable layer (its WAM file in map-storage) in line with the saved room.
    // Saving details must never replace what people placed in the map editor (#1109): the file is only written when the
    // file does not already point at the room's map (and then only its map link is swapped), when the room has no file yet, or when a rename moved
    // the room to a new path (its items are copied there). Anything that fails is logged and the saved room is returned.
    const slugChanged = existing.slug !== room.slug;
    // Any save checks the file, not only one that carries the map: the form sends only what changed, so a map swap that
    // failed at storage is finished by the next save of anything (the check writes nothing when the file already points
    // at the room's map).
    if (room.mapUrl && (mapUrl !== undefined || slugChanged || refreshedFromTemplate || Object.keys(updateData).length > 0)) {
      const publicMapStorageUrl = process.env.PUBLIC_MAP_STORAGE_URL;
      const mapStorageApiToken = process.env.MAP_STORAGE_API_TOKEN;
      const playUrl = process.env.PLAY_URL;
      
      if (publicMapStorageUrl && mapStorageApiToken && playUrl) {
        try {
          // Determine domain from PLAY_URL or use DEFAULT_DOMAIN
          let domain: string;
          if (process.env.DEFAULT_DOMAIN) {
            domain = process.env.DEFAULT_DOMAIN;
          } else {
            try {
              const playUrlObj = new URL(playUrl);
              domain = playUrlObj.hostname;
            } catch {
              domain = 'workadventure.localhost'; // Fallback
            }
          }
          
          const wamPath = getWamPath(domain, room.world.universe.slug, room.world.slug, room.slug);
          const computedWamUrl = getWamUrl(domain, room.world.universe.slug, room.world.slug, room.slug, publicMapStorageUrl);
          // The room as it is right now. A save that was slow must not undo a later map change in the file, nor write at an
          // address the room has left: the file is only changed under the per-room lock, against the map link the room has
          // THEN and only while the room still owns this address (GPT and Opus reads of Orbit #1116).
          const roomId = room.id;
          const roomSlug = room.slug;
          const fallbackMapUrl = room.mapUrl;
          const currentMapUrl = async (): Promise<string | undefined> => {
            const now = await prisma.room.findUnique({ where: { id: roomId }, select: { mapUrl: true, slug: true } });
            if (!now || now.slug !== roomSlug) return undefined; // deleted or renamed meanwhile: its own save looks after the file
            return now.mapUrl || fallbackMapUrl || undefined;
          };
          // 'room-left': the room is gone or has another address by now.
          let synced: WamSyncResult = 'room-left';
          const firstLook = await currentMapUrl();
          if (firstLook) {
            synced = await syncRoomWam({
              publicMapStorageUrl,
              apiToken: mapStorageApiToken,
              playUrl,
              wamPath,
              mapUrl: firstLook,
              currentMapUrl,
            });
          }
          
          if (synced === 'room-left') {
            console.info(`Room ${roomId} is gone or has another address now; left ${wamPath} alone`);
          } else if (synced === 'skipped') {
            console.warn(`Map-storage could not say whether ${wamPath} exists; left the room's map file untouched`);
          } else if (room.wamUrl !== computedWamUrl) {
            // Update room with wamUrl in database
            // Only while the room still has the name this save used: a rename that committed since keeps its own address.
            const updatedRoom = await prisma.room.update({
              where: { id: room.id, slug: room.slug },
              data: { wamUrl: computedWamUrl } as any,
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
            });
            
            return NextResponse.json(updatedRoom);
          }
        } catch (error) {
          // Log error but continue - WAM sync is optional
          console.error('Error syncing WAM file for room:', error);
        }
      }
    }
    
    return NextResponse.json(room);
  } catch (error) {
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
    if (userId && !isAdminToken && !isSuperAdminSession) {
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
      
      if (!isUniverseOwner && !hasEditPermission) {
        return NextResponse.json(
          { error: 'You can only delete rooms in worlds where you are an editor/admin or own the universe' },
          { status: 403 }
        );
      }
    }
    
    await deleteWithHiddenBotData({ roomId: id }, () => prisma.room.delete({ where: { id } }));
    
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error deleting room:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

