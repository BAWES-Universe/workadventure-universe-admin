import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { validateAccessToken } from '@/lib/oidc';
import { parsePlayUri } from '@/lib/utils';
import { prisma } from '@/lib/db';
import { findTryMap, isSuperAdminsAddress, parseTryRoom } from '@/lib/try-map';
import { isSuperAdmin } from '@/lib/super-admin';
import { bindWam, confirmWam, createWamFile, validWamSegment, WamAddressChanged, WamCreationRejected } from '@/lib/map-storage';
import { configuredPlayUrl, discoveryBinding, findRoomWam, reportRoomStorage, roomWamAddresses } from '@/lib/room-wam';
import type { MapDetailsData, ErrorApiData, RoomRedirect } from '@/types/workadventure';

// Ensure this route runs in Node.js runtime (not Edge) to support Redis and Prisma
export const runtime = 'nodejs';

// A burst of visitors can all see the same 404. Let them wait outside the database
// pool. The conditional PUT is still required across processes and for late requests.
const pendingCreates = new Map<string, Promise<{ isPublic?: boolean }>>();

function createOnce(key: string, create: () => Promise<{ isPublic?: boolean }>) {
  const pending = pendingCreates.get(key);
  if (pending) return pending;
  const started = create().finally(() => pendingCreates.delete(key));
  pendingCreates.set(key, started);
  return started;
}

/**
 * Returns the base start map configuration
 * Used as fallback when no room is found or room has no mapUrl
 * Note: group is required and can be null for base start map
 */
function getBaseStartMap(authToken?: string | null): MapDetailsData {
  const startRoomUrl = process.env.BASE_START_MAP_URL || process.env.START_ROOM_URL || 'https://rveiio.github.io/BAWES-virtual/office.tmj';
  const isAuthenticated = !!authToken;
  
  return {
    mapUrl: startRoomUrl,
    group: null, // Required field - null for base start map
    editable: false,
    authenticationMandatory: false,
    policy: "public",
    // Include modules array to tell WorkAdventure which modules to load
    modules: isAuthenticated ? ["admin-api"] : [],
    // Include metadata (optional, gets passed to extension module's init function)
    ...(isAuthenticated && {
      metadata: {
        modules: ["admin-api"],
      },
    }),
  };
}

/** Where the assets (logos, icons, background) are served from: this admin API project. */
function getAssetsBaseUrl(request: NextRequest): string {
  // First try NEXT_PUBLIC_API_URL if set
  if (process.env.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL.replace(/\/$/, ''); // Remove trailing slash
  }
  // Otherwise, construct from the request URL (this API endpoint's origin)
  try {
    const requestUrl = new URL(request.url);
    return `${requestUrl.protocol}//${requestUrl.host}`;
  } catch {
    // Final fallback for local development
    return "http://admin.bawes.localhost:8321";
  }
}

/**
 * What somebody who has not signed in gets for a members-only room: only that they must sign in, with the same
 * look as the sign-in screen of any room. No room, world or universe name, no owner, no map or WAM address: the
 * full details come once they have signed in, and then Orbit decides whether they may enter.
 */
function getSignInBootstrap(request: NextRequest): MapDetailsData {
  const startRoomUrl = process.env.BASE_START_MAP_URL || process.env.START_ROOM_URL || 'https://rveiio.github.io/BAWES-virtual/office.tmj';
  const baseUrl = getAssetsBaseUrl(request);
  return {
    mapUrl: startRoomUrl,
    group: null,
    editable: false,
    authenticationMandatory: true,
    policy: "private",
    metatags: {
      title: "Universe",
      description: "Sign in to join this room in the Universe.",
      author: "Universe",
      provider: "Universe",
      cardImage: `${baseUrl}/assets/cardimage-1500x500.png`,
      appName: "Universe",
      shortAppName: "Universe",
      themeColor: "#14121E"
    },
    showPoweredBy: false,
    backgroundColor: "#14121E",
    primaryColor: "#4056F6",
    backgroundSceneImage: `${baseUrl}/assets/background-blur-960.webp`,
    errorSceneLogo: `${baseUrl}/assets/logo-300x250.svg`,
    loadingLogo: `${baseUrl}/assets/loading-logo.png`,
    loginSceneLogo: `${baseUrl}/assets/logo-300x150.svg`,
    modules: ["teleport", "bots"],
  };
}

/**
 * The game server asking what it is to run, not a visitor: it sends no player's token and needs the room's map and file
 * to save what people build. Who may enter is decided at /api/room/access. Only holders of the admin token get here,
 * and they read every room through /api/admin/rooms already. For a room a visitor would have to sign in for, the answer
 * carries only what the game server runs on (gameServerDetails): no name of the room, its world, universe or owner.
 *
 * It says so with `forGameServer=1`. The one released before it did (Orbit goes out first, and a game can be rolled
 * back) says nothing, but is the one caller that asks for plain JSON and names no language: the server that asks for
 * visitors always names one.
 */
function isGameServer(request: NextRequest, searchParams: URLSearchParams): boolean {
  if (searchParams.get('forGameServer') === '1') return true;
  return (
    request.headers.get('accept') === 'application/json' &&
    !request.headers.has('accept-language') &&
    ['authToken', 'accessToken', 'userId'].every((name) => !searchParams.has(name))
  );
}

/** What the game server runs a room on: where its map or file is, whether it saves, and its group. */
function gameServerDetails(room: Pick<MapDetailsData, 'mapUrl' | 'wamUrl' | 'editable' | 'group'>): MapDetailsData {
  const { mapUrl, wamUrl, editable, group } = room;
  return { ...(wamUrl ? { wamUrl } : { mapUrl }), editable, group, authenticationMandatory: true, policy: 'private' };
}

export async function GET(request: NextRequest) {
  try {
    requireAuth(request);
    
    const { searchParams } = new URL(request.url);
    const playUri = searchParams.get('playUri');
    const authToken = searchParams.get('authToken') || searchParams.get('accessToken');
    const forGameServer = isGameServer(request, searchParams);
    
    if (!playUri) {
      const error: ErrorApiData = {
        status: "error",
        type: "error",
        title: "Missing parameter",
        subtitle: "playUri is required",
        code: "MISSING_PLAY_URI",
        details: "The playUri query parameter is required.",
      };
      return NextResponse.json(error, { status: 400 });
    }
    
    // Handle root path - redirect to START_ROOM_URL
    try {
      const roomUrl = new URL(playUri);
      if (roomUrl.pathname === "/" || roomUrl.pathname === "") {
        const startRoomPath = process.env.START_ROOM_URL || '@/default/default/default';
        
        // Construct redirect URL
        let redirectUrl: string;
        if (startRoomPath.startsWith('http://') || startRoomPath.startsWith('https://')) {
          // If it's already a full URL, use it directly
          redirectUrl = startRoomPath;
        } else if (startRoomPath.startsWith('@/')) {
          // If it's a playUri path, construct full URL from playUri's origin
          roomUrl.pathname = `/${startRoomPath}`;
          redirectUrl = roomUrl.toString();
        } else {
          // If it's a relative path, prepend with /
          const path = startRoomPath.startsWith('/') ? startRoomPath : `/${startRoomPath}`;
          roomUrl.pathname = path;
          redirectUrl = roomUrl.toString();
        }
        
        const redirect: RoomRedirect = {
          redirectUrl: redirectUrl,
        };
        return NextResponse.json(redirect);
      }
    } catch (urlError) {
      // If playUri is not a valid URL, continue to parsePlayUri which will handle the error
    }
    
    try {
      // Step 1: Parse playUri to extract universe/world/room/domain
      const { universe: universeSlug, world: worldSlug, room: roomSlug } = parsePlayUri(playUri);
      
      // Step 2: Query database for room with map configuration
      const roomData = await prisma.room.findFirst({
        where: {
          slug: roomSlug,
          world: {
            slug: worldSlug,
            universe: {
              slug: universeSlug,
            },
          },
        },
        include: {
          world: {
            include: {
              universe: {
                include: {
                  owner: {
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
      });
      
      // "Walk through it first": an address with no room behind it opens one listed map, without a room file, so there is
      // nothing to edit or keep. A real room of that address comes first. Who may enter is decided at /api/room/access.
      const tried = !roomData ? parseTryRoom(roomSlug) : null;
      if (tried) {
        const viewer = !forGameServer && authToken ? await validateAccessToken(authToken) : null;
        if (!forGameServer && !viewer) return NextResponse.json(getSignInBootstrap(request));
        // The game server has no viewer: a hidden map opens for it only at an address Orbit gave a super admin.
        const mayCheck = forGameServer
          ? tried.from === 'check' && (await isSuperAdminsAddress(tried))
          : isSuperAdmin(viewer?.email ?? null);
        const map = await findTryMap(tried.mapId, tried.from, mayCheck);
        if (!map) return NextResponse.json(getBaseStartMap(authToken));
        if (forGameServer) return NextResponse.json(gameServerDetails({ mapUrl: map.mapUrl, editable: false, group: null }));
        const look = getSignInBootstrap(request);
        return NextResponse.json({
          ...look,
          mapUrl: map.mapUrl,
          roomName: map.name,
          metatags: { ...look.metatags, title: `Universe | Trying ${map.name}`, description: 'Only you are here. Nothing is saved.' },
          modules: ['admin-api', 'teleport'],
          metadata: { modules: ['admin-api'] },
        });
      }

      // Step 3: If room not found or no mapUrl, return base start map
      if (!roomData || !roomData.mapUrl) {
        return NextResponse.json(getBaseStartMap(authToken));
      }
      
      // A members-only room tells somebody who has not signed in nothing but "sign in": nothing is looked up, created
      // or written for them either. Signed in means the token is a real one: the address carries whatever the caller
      // typed, so a made-up token is the same as none.
      const isPublicRoom = roomData.isPublic && roomData.world.isPublic && roomData.world.universe.isPublic;
      if (!isPublicRoom && !forGameServer && !(authToken && (await validateAccessToken(authToken)))) {
        return NextResponse.json(getSignInBootstrap(request));
      }

      // Step 4-6: Prepare map-storage paths and check/create WAM file
      const publicMapStorageUrl = process.env.PUBLIC_MAP_STORAGE_URL;
      const mapStorageApiToken = process.env.MAP_STORAGE_API_TOKEN;
      const playUrl = configuredPlayUrl();
      
      // Always recompute wamUrl from current environment variable when map-storage is configured
      // Don't trust stored database value as PUBLIC_MAP_STORAGE_URL may have changed
      let wamUrl: string | undefined = undefined;
      
      // Only proceed with WAM creation if map-storage is configured
      if (![universeSlug, worldSlug, roomSlug].every(validWamSegment)) {
        // Older parent slugs can be valid room names but invalid storage keys.
        console.warn('Opening the base map because the room address is unsupported by map-storage', roomData.id);
      } else if (publicMapStorageUrl && mapStorageApiToken && playUrl) {
        const addresses = roomWamAddresses(
          publicMapStorageUrl, new URL(playUrl).hostname, universeSlug, worldSlug, roomSlug, roomData.wamUrl
        );
        // Keep the address even when storage is down. Never initialize on an uncertain read.
        wamUrl = addresses[0].url;
        try {
          const existing = await findRoomWam(publicMapStorageUrl, mapStorageApiToken, addresses);
          if (!existing) {
            const created = await createOnce(`${roomData.id}:${wamUrl}`, () =>
              createWamFile(prisma, roomData, publicMapStorageUrl, addresses[0].path, mapStorageApiToken, playUrl,
                addresses.slice(1).map(address => address.path))
            );
            // The new file carries the current selection. If the room was made private while this visit
            // waited, answer as for a private room, not from the visibility read before.
            if (isPublicRoom && created.isPublic === false) {
              if (!forGameServer && !(authToken && (await validateAccessToken(authToken)))) {
                return NextResponse.json(getSignInBootstrap(request));
              }
              roomData.isPublic = false;
            }
          } else {
            wamUrl = existing.url;
          }
          // A rename can have moved the file aside since the room was read, so a stored link is checked too.
          if (existing && roomData.wamUrl === existing.url) {
            await confirmWam(prisma, roomData, existing.url, universeSlug, worldSlug);
          } else if (existing) {
            await bindWam(prisma, {
              where: discoveryBinding(roomData, existing.url, universeSlug, worldSlug, existing.url !== addresses[0].url),
              data: { wamUrl },
            }, roomData.worldId, universeSlug, worldSlug);
          }
        } catch (error) {
          // These two answer 200: the game shows the message only from a successful answer, and on any other
          // status it shows its own "Connection error" instead.
          // P2028: the wait for a rename's lock outlasted the transaction, so this address may no longer be the room's.
          if (error instanceof WamAddressChanged ||
              (error instanceof Error && 'code' in error && (error.code === 'P2025' || error.code === 'P2028'))) {
            // A map switch or another save during the visit ends here too, with the room still at this address.
            const stillHere = await prisma.room.count({
              where: { id: roomData.id, slug: roomSlug, world: { slug: worldSlug, universe: { slug: universeSlug } } },
            });
            return NextResponse.json(stillHere ? {
              status: 'error', type: 'error', code: 'WAM_NOT_READY',
              title: 'Room not ready', subtitle: 'Please try again.',
              details: 'It was saved while you were opening it.',
            } : {
              status: 'error', type: 'error', code: 'ROOM_CHANGED',
              title: 'Room changed', subtitle: 'This room\u2019s address just changed.',
              details: 'Still not opening? Ask for the new link.',
            });
          }
          // A refused creation needs a confirmed file before advertising it as ready.
          if (error instanceof WamCreationRejected) {
            // The answer is a successful one (below), so the game reports nothing: say it here.
            reportRoomStorage(
              'Could not create a room map in map-storage. Check the token and the service.',
              `${universeSlug}/${worldSlug}/${roomSlug}`,
              { error: String(error) }
            );
            const unavailable: ErrorApiData = {
              status: 'error', type: 'error', code: 'WAM_NOT_READY',
              title: 'Room not ready', subtitle: 'Please try again.',
              details: 'The room map could not be created.',
            };
            return NextResponse.json(unavailable);
          }
          // Orbit's own settings and the storage behind them are checked here, on real visits.
          reportRoomStorage(
            'Could not sync a room with map-storage. Check that PUBLIC_MAP_STORAGE_URL does not redirect, the token and the service.',
            `${universeSlug}/${worldSlug}/${roomSlug}`,
            { error: String(error), cause: String((error as Error)?.cause ?? '') }
          );
        }
      }

      // Step 7: Return MapDetailsData with wamUrl prioritized over mapUrl
      const editable = wamUrl !== undefined && wamUrl.includes('map-storage');
      const group = `${roomData.world.universe.slug}/${roomData.world.slug}`;
      
      // Check if user is authenticated (if authToken/accessToken is provided)
      const isAuthenticated = !!authToken;
      
      // Read again: the room may have been made private while this visit waited.
      if (forGameServer && !(roomData.isPublic && roomData.world.isPublic && roomData.world.universe.isPublic)) {
        return NextResponse.json(gameServerDetails({ mapUrl: roomData.mapUrl, wamUrl, editable, group }));
      }

      // Get universe owner name for author field. Never the owner's email: it is not theirs to publish.
      const universeOwner = roomData.world.universe.owner;
      const authorName = universeOwner?.name || "Universe";
      
      // Construct base URL for assets (assets are served from this admin API project)
      const baseUrl = getAssetsBaseUrl(request);
      
      // Prioritize wamUrl: if WAM exists, return it (WorkAdventure prefers wamUrl over mapUrl)
      // Only include mapUrl as fallback if wamUrl is not available
      const mapDetails: MapDetailsData = {
        // Include wamUrl if available (takes precedence)
        ...(wamUrl && { wamUrl: wamUrl }),
        // Only include mapUrl if wamUrl is not available (as fallback)
        ...(!wamUrl && { mapUrl: roomData.mapUrl }),
        editable: editable,
        // Members-only rooms ask guests to sign in first, so Orbit can then check whether they are members
        authenticationMandatory:
          roomData.authenticationMandatory ||
          !(roomData.isPublic && roomData.world.isPublic && roomData.world.universe.isPublic),
        roomName: roomData.name,
        metatags: {
          title: "Universe | " + roomData.world.universe.name + " > " + roomData.world.name + " > " + roomData.name,
          description: "Join the " + roomData.name + " room in the " + roomData.world.name + " world of the " + roomData.world.universe.name + " universe. Collaborate, connect, and work together in an immersive environment.",
          author: authorName,
          provider: "Universe",
          cardImage: `${baseUrl}/assets/cardimage-1500x500.png`,
          favIcons: [
            {
              rel: "icon",
              sizes: "512x512",
              src: `${baseUrl}/assets/favicon-trans-512x512.png`,
            },
            {
              // iPhone and iPad paint a see-through icon on black, so this one is the mark on Universe ink
              rel: "apple-touch-icon",
              sizes: "180x180",
              src: `${baseUrl}/assets/apple-touch-icon-180x180.png`,
            }
          ],
          // Universe mark on the game's ink. The two maskable files keep the mark inside the safe circle, so
          // Android can cut them to any shape without clipping it.
          manifestIcons: [
            {
              src: `${baseUrl}/assets/icon-192x192.png`,
              sizes: "192x192",
              type: "image/png",
              purpose: "any",
            },
            {
              src: `${baseUrl}/assets/icon-512x512.png`,
              sizes: "512x512",
              type: "image/png",
              purpose: "any",
            },
            {
              src: `${baseUrl}/assets/icon-maskable-192x192.png`,
              sizes: "192x192",
              type: "image/png",
              purpose: "maskable",
            },
            {
              src: `${baseUrl}/assets/icon-maskable-512x512.png`,
              sizes: "512x512",
              type: "image/png",
              purpose: "maskable",
            }
          ],
          appName: "Universe",
          shortAppName: "Universe",
          themeColor: "#14121E"
        },
        group: group,
        policy: roomData.isPublic ? "public" : "private",

        showPoweredBy: false,
        // Universe ink (#14121e, as on bawes.net). The game paints its panels, menus and first frame in this
        // exact colour; it also tints the login, avatar and camera-setup screens behind their background image.
        backgroundColor: "#14121E",
        primaryColor: "#4056F6",
        backgroundSceneImage: `${baseUrl}/assets/background-blur-960.webp`,
        errorSceneLogo: `${baseUrl}/assets/logo-300x250.svg`,
        loadingLogo: `${baseUrl}/assets/loading-logo.png`,
        loginSceneLogo: `${baseUrl}/assets/logo-300x150.svg`,
        
        // Include modules array to tell WorkAdventure which modules to load
        modules: isAuthenticated ? ["admin-api","teleport","bots"] : ["teleport","bots"],
        // Include metadata (optional, gets passed to extension module's init function)
        ...(isAuthenticated && {
          metadata: {
            modules: ["admin-api"],
          },
        }),
      };
      
      return NextResponse.json(mapDetails);
    } catch (parseError) {
      // If playUri parsing fails, return base start map instead of error
      // This handles root URL access or invalid paths gracefully
      if (parseError instanceof Error && parseError.message.includes('Invalid playUri')) {
        const { searchParams } = new URL(request.url);
        const authToken = searchParams.get('authToken') || searchParams.get('accessToken');
        return NextResponse.json(getBaseStartMap(authToken));
      }
      
      const error: ErrorApiData = {
        status: "error",
        type: "error",
        title: "Invalid playUri",
        subtitle: "The playUri format is invalid",
        code: "INVALID_PLAY_URI",
        details: parseError instanceof Error ? parseError.message : "Invalid playUri format.",
      };
      return NextResponse.json(error, { status: 400 });
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      const errorResponse: ErrorApiData = {
        status: "error",
        type: "unauthorized",
        title: "Unauthorized",
        subtitle: "Invalid or missing authentication token",
        code: "UNAUTHORIZED",
        details: "Please provide a valid Bearer token in the Authorization header",
      };
      return NextResponse.json(errorResponse, { status: 401 });
    }
    
    console.error('Error in /api/map:', error);
    
    // On unexpected errors, return base start map as fallback
    const { searchParams } = new URL(request.url);
    const authToken = searchParams.get('authToken') || searchParams.get('accessToken');
    return NextResponse.json(getBaseStartMap(authToken));
  }
}

