# Admin API Endpoints

Complete reference for all Admin API endpoints required for WorkAdventure integration.

## Table of Contents

- [Core Endpoints (Required)](#core-endpoints-required)
- [User Management Endpoints](#user-management-endpoints)
- [Map & Room Endpoints](#map--room-endpoints)
- [Woka & Companion Endpoints](#woka--companion-endpoints)
- [Moderation Endpoints](#moderation-endpoints)
- [OAuth & Authentication Endpoints](#oauth--authentication-endpoints)
- [Room API Endpoints](#room-api-endpoints)
- [Bot Server AI Provider Endpoints](#bot-server-ai-provider-endpoints)
- [Live Artifacts Endpoints](#live-artifacts-endpoints)
- [Optional Endpoints](#optional-endpoints)

## Authentication

All endpoints require Bearer token authentication in the `Authorization` header:

```
Authorization: {ADMIN_API_TOKEN}
```

If authentication fails, return `401 Unauthorized` or `403 Forbidden`.

---

## Core Endpoints (Required)

These endpoints are essential for basic WorkAdventure functionality.

### GET /api/capabilities

Returns the capabilities/features supported by your Admin API.

**Request:**
- Method: `GET`
- Headers: No authentication required (public endpoint)

**Note:** This endpoint is intentionally public. WorkAdventure calls it during startup without an Authorization header to discover API capabilities.

**Response:** `200 OK`
```json
{
  "api/woka/list": "v1",
  "api/save-name": "v1",
  "api/save-textures": "v1",
  "api/ice-servers": "v1"
}
```

**Notes:**
- This endpoint is called at WorkAdventure startup
- Return an object mapping endpoint paths to version strings
- If an endpoint is not listed, WorkAdventure will skip calling it
- Return `404` if you don't want to implement capabilities (WorkAdventure will use defaults)

---

### GET /api/map

Maps a Play URI to map details or redirects to another room.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`, `Accept-Language: {locale}`
- Query Parameters:
  - `playUri` (required): Full WorkAdventure URL
    - Example: `http://play.workadventure.localhost/@/universeSlug/worldSlug/roomSlug`
  - `userId` (optional): User identifier (UUID or email)
  - `accessToken` (optional): OIDC access token

**Response:** `200 OK`

**Success Response (MapDetailsData):**
```json
{
  "mapUrl": "https://example.com/maps/world.json",
  "wamSettings": {
    "wamUrl": "https://example.com/wam/world.wam"
  },
  "policy": "public",
  "tags": ["editor", "member"],
  "authenticationMandatory": false,
  "roomName": "My Office",
  "contactPage": "https://example.com/contact"
}
```

**Redirect Response (RoomRedirect):**
```json
{
  "redirectUrl": "http://play.workadventure.localhost/@/universeSlug/worldSlug/otherRoom"
}
```

**Error Response:**
```json
{
  "status": "error",
  "type": "error",
  "title": "Map not found",
  "subtitle": "The requested map does not exist",
  "code": "MAP_NOT_FOUND",
  "details": "The map for this room could not be found."
}
```

**HTTP Status Codes:**
- `200` - Success (returns MapDetailsData or RoomRedirect)
- `401` - Unauthorized (returns ErrorApiRedirectData)
- `403` - Forbidden (returns ErrorApiUnauthorizedData)
- `404` - Not found (returns ErrorApiErrorData)

---

### GET /api/room/access

Returns member information and access permissions for a room.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`, `Accept-Language: {locale}`
- Query Parameters:
  - `userIdentifier` (required): User UUID or email
  - `playUri` (required): Full WorkAdventure URL
  - `ipAddress` (required): User's IP address
  - `characterTextureIds` (optional): Array of texture IDs
  - `companionTextureId` (optional): Companion texture ID
  - `accessToken` (optional): OIDC access token
  - `isLogged` (deprecated): Use `accessToken` instead
  - `chatID` (optional): Matrix chat ID

**Response:** `200 OK`

**Success Response:**
```json
{
  "status": "ok",
  "email": "user@example.com",
  "username": "John Doe",
  "userUuid": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "tags": ["editor", "admin"],
  "visitCardUrl": "https://example.com/profile/john",
  "isCharacterTexturesValid": true,
  "characterTextures": [
    {
      "id": "male1",
      "url": "https://example.com/wokas/male1.png",
      "layer": []
    }
  ],
  "isCompanionTextureValid": true,
  "companionTexture": {
    "id": "dog1",
    "url": "https://example.com/companions/dog1.png"
  },
  "messages": [],
  "userRoomToken": "",
  "activatedInviteUser": true,
  "applications": [],
  "canEdit": true,
  "world": "worldSlug",
  "chatID": "@john:matrix.org"
}
```

**Error Response:**
```json
{
  "status": "error",
  "type": "error",
  "title": "Access denied",
  "subtitle": "You do not have access to this room",
  "image": "",
  "code": "ROOM_ACCESS_DENIED",
  "details": "You need to be a member to access this room."
}
```

**Notes:**
- This is one of the most important endpoints
- Called every time a user tries to access a room
- Use `ipAddress` to check for bans
- Return empty `characterTextures` array to redirect user to Woka selection
- Return `isCharacterTexturesValid: false` to force Woka selection

---

## User Management Endpoints

### GET /api/members

Search for members by name, email, etc.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `playUri` (required): Room URL
  - `searchText` (required): Search query

**Response:** `200 OK`
```json
[
  {
    "uuid": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
    "name": "John Doe",
    "email": "john@example.com",
    "tags": ["editor"],
    "texture": "male1",
    "visitCardUrl": "https://example.com/profile/john"
  }
]
```

---

### GET /api/members/{memberUUID}

Get member details by UUID.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Path Parameters:
  - `memberUUID` (required): Member UUID

**Response:** `200 OK`
```json
{
  "uuid": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "name": "John Doe",
  "email": "john@example.com",
  "tags": ["editor"],
  "texture": "male1",
  "visitCardUrl": "https://example.com/profile/john"
}
```

**Error:** `404 Not Found` if member doesn't exist

---

### PUT /api/members/{userIdentifier}/chatId

Update a user's Matrix chat ID.

**Request:**
- Method: `PUT`
- Headers: `Authorization: Bearer {token}`
- Path Parameters:
  - `userIdentifier` (required): User UUID or email
- Body:
```json
{
  "chatId": "@john:matrix.org",
  "userIdentifier": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "roomUrl": "http://play.workadventure.localhost/@/universeSlug/worldSlug/roomSlug"
}
```

**Response:** `200 OK`

---

## Map & Room Endpoints

### GET /api/room/sameWorld

Get all rooms in the same world.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`, `Accept-Language: {locale}`
- Query Parameters:
  - `roomUrl` (required): Room URL
  - `tags` (optional): Comma-separated list of tags to filter
  - `bypassTagFilter` (optional): Boolean to bypass tag filtering

**Response:** `200 OK`
```json
[
  {
    "name": "Office 1",
    "roomUrl": "http://play.workadventure.localhost/@/universeSlug/worldSlug/room1",
    "wamUrl": "http://play.workadventure.localhost/@/universeSlug/worldSlug/room1"
  },
  {
    "name": "Office 2",
    "roomUrl": "http://play.workadventure.localhost/@/universeSlug/worldSlug/room2",
    "wamUrl": "http://play.workadventure.localhost/@/universeSlug/worldSlug/room2"
  }
]
```

---

### GET /api/room/sameUniverse

Every room the player may see in the universe of `roomUrl`, grouped by world, for the game's "Explore" list.
The current world comes first, then the others by total visits. In each world the current room comes first, then
the others by visits. A private world or room is listed only for its members, the universe owner and super admins;
the current world's public rooms are always listed.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `roomUrl` (required): Room URL (`/@/universe/world/room`)
  - `userUuid` (optional): the player's WorkAdventure uuid, used for private worlds and rooms

**Response:** `200 OK`
```json
{
  "universeName": "Acme",
  "worlds": [
    {
      "name": "Office",
      "slug": "office",
      "thumbnailUrl": "https://cdn.example.com/office.png",
      "isCurrent": true,
      "rooms": [
        {
          "name": "Lobby",
          "roomUrl": "http://play.workadventure.localhost/@/acme/office/lobby",
          "description": "Say hello",
          "stars": 4,
          "visits": 120,
          "peakHourUtc": 14,
          "isCurrent": true
        }
      ]
    }
  ]
}
```

`peakHourUtc` is the busiest UTC hour (0-23) over every visit, and is absent for a room nobody has visited.
`thumbnailUrl` and `description` are absent when not set.

---

### GET /api/room/tags

Get all tags used in a room (for autocomplete).

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `roomUrl` (required): Room URL

**Response:** `200 OK`
```json
["editor", "admin", "member", "guest"]
```

---

### GET /api/world/tags

Search tags in a world.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `playUri` (required): Room URL
  - `searchText` (required): Search query

**Response:** `200 OK`
```json
["editor", "admin"]
```

---

## Woka & Companion Endpoints

### GET /api/woka/list

Get list of available Wokas (avatars) for a user.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `roomUrl` (required): Room URL
  - `uuid` (required): User UUID or email

**Response:** `200 OK`
```json
{
  "collections": [
    {
      "name": "Default",
      "textures": [
        {
          "id": "male1",
          "url": "https://example.com/wokas/male1.png",
          "layer": []
        },
        {
          "id": "female1",
          "url": "https://example.com/wokas/female1.png",
          "layer": []
        }
      ]
    }
  ]
}
```

**Error:** `404 Not Found` if user or room not found

---

### GET /api/companion/list

Get list of available companions for a user.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `roomUrl` (required): Room URL
  - `uuid` (required): User UUID or email

**Response:** `200 OK`
```json
[
  {
    "name": "Pets",
    "textures": [
      {
        "id": "dog1",
        "url": "https://example.com/companions/dog1.png"
      },
      {
        "id": "cat1",
        "url": "https://example.com/companions/cat1.png"
      }
    ]
  }
]
```

---

### POST /api/save-name

Save a user's display name.

**Request:**
- Method: `POST`
- Headers: `Authorization: Bearer {token}`
- Body:
```json
{
  "playUri": "http://play.workadventure.localhost/@/teamSlug/worldSlug/roomSlug",
  "userIdentifier": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "name": "John Doe"
}
```

**Response:** `204 No Content`

**Error:** `404 Not Found` if user or room not found

**Note:** This endpoint is optional. Advertise it in `/api/capabilities` as `"api/save-name": "v1"`

---

### POST /api/save-textures

Save a user's Woka textures.

**Request:**
- Method: `POST`
- Headers: `Authorization: Bearer {token}`
- Body:
```json
{
  "playUri": "http://play.workadventure.localhost/@/teamSlug/worldSlug/roomSlug",
  "userIdentifier": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "textures": ["male1", "hat1"]
}
```

**Response:** `204 No Content`

**Error:** `404 Not Found` if user or room not found

**Note:** This endpoint is optional. Advertise it in `/api/capabilities` as `"api/save-textures": "v1"`

---

### POST /api/save-companion-texture

Save a user's companion texture.

**Request:**
- Method: `POST`
- Headers: `Authorization: Bearer {token}`
- Body:
```json
{
  "playUri": "http://play.workadventure.localhost/@/teamSlug/worldSlug/roomSlug",
  "userIdentifier": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "texture": "dog1"
}
```

**Response:** `204 No Content`

**Error:** `404 Not Found` if user or room not found

**Note:** This endpoint is optional. Advertise it in `/api/capabilities` as `"api/save-textures": "v1"` (same capability as save-textures)

---

## Moderation Endpoints

### GET /api/ban

Check if a user is banned.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`, `Accept-Language: {locale}`
- Query Parameters:
  - `token` (required): User UUID or email
  - `ipAddress` (required): User's IP address
  - `roomUrl` (required): Room URL

**Response:** `200 OK`
```json
{
  "is_banned": false,
  "message": ""
}
```

**Banned Response:**
```json
{
  "is_banned": true,
  "message": "You have been banned from this world for violating our terms of service."
}
```

---

### POST /api/ban

Ban a user.

**Request:**
- Method: `POST`
- Headers: `Authorization: Bearer {token}`
- Body:
```json
{
  "uuidToBan": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "playUri": "http://play.workadventure.localhost/@/teamSlug/worldSlug/roomSlug",
  "name": "John Doe",
  "message": "Violation of terms",
  "byUserUuid": "admin-uuid-here"
}
```

**Response:** `200 OK` (boolean)

---

### POST /api/report

Report a user.

**Request:**
- Method: `POST`
- Headers: `Authorization: Bearer {token}`, `Accept-Language: {locale}`
- Body:
```json
{
  "reportedUserUuid": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "reportedUserComment": "Inappropriate behavior",
  "reporterUserUuid": "reporter-uuid-here",
  "reportWorldSlug": "/@/universeSlug/worldSlug/roomSlug"
}
```

**Response:** `200 OK`

---

## OAuth & Authentication Endpoints

### GET /api/login-url/{organizationMemberToken}

Get member data from an organization token (for invite links).

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`, `Accept-Language: {locale}`
- Path Parameters:
  - `organizationMemberToken` (required): Organization member token
- Query Parameters:
  - `playUri` (required): Room URL

**Response:** `200 OK`
```json
{
  "userUuid": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
  "email": "user@example.com",
  "roomUrl": "/@/universeSlug/worldSlug/roomSlug",
  "mapUrlStart": "https://example.com/maps/world.json",
  "messages": []
}
```

**Error:** `401 Unauthorized` or `404 Not Found`

---

### GET /oauth/logout

Logout OAuth session.

**Request:**
- Method: `GET`
- Query Parameters:
  - `token` (required): OAuth token

**Response:** `200 OK`

---

### POST /api/oauth/refreshtoken

Refresh an OAuth token.

**Request:**
- Method: `POST`
- Headers: `Authorization: Bearer {token}`
- Body:
```json
{
  "accessToken": "expired-token-here"
}
```

**Response:** `200 OK`
```json
{
  "accessToken": "new-access-token",
  "refreshToken": "new-refresh-token",
  "expiresIn": 3600
}
```

---

### POST /api/auth/session

Exchange OIDC accessToken for session token. This endpoint enables bot management UI and other clients to obtain a long-lived session token (7-day expiration) that works independently of the short-lived OIDC JWT.

**Request:**
- Method: `POST`
- Headers (preferred): `Authorization: Bearer {oidc_accessToken}`
- OR Headers: `Content-Type: application/json`
- Body (optional fallback):
```json
{
  "accessToken": "oidc_accessToken"
}
```

**Response:** `200 OK`
```json
{
  "sessionToken": "base64-encoded-session-data",
  "expiresAt": 1768261238170
}
```

**Response Fields:**
- `sessionToken`: Base64-encoded JSON containing session data (userId, uuid, email, name, tags, createdAt, expiresAt)
- `expiresAt`: Unix timestamp in milliseconds when the session expires (7 days from creation)

**Error Responses:**
- `400 Bad Request`: `{ "error": "Missing access token" }`
- `401 Unauthorized`: `{ "error": "Invalid or expired access token" }`
- `500 Internal Server Error`: `{ "error": "Internal server error" }`

**Use Cases:**
- Bot management UI needs session token for API calls after JWT expires
- Cross-origin iframe scenarios where localStorage from Admin API iframe is not accessible
- Long-running operations that outlive JWT expiration

**Notes:**
- Session tokens have 7-day expiration (independent of JWT expiration)
- Session token format matches `/api/auth/login` response
- Supports CORS for cross-origin requests
- Token can be used via `_token` URL parameter or Authorization header

---

## Room API Endpoints

### GET /api/room-api/authorization

Authorize access to Room API (gRPC API).

**Request:**
- Method: `GET`
- Headers: `X-API-Key: {apiKey}`
- Query Parameters:
  - `roomUrl` (required): Encoded room URL

**Response:** `200 OK`

**Success:**
```json
{
  "success": true
}
```

**Error:**
```json
{
  "success": false,
  "error": "UNAUTHENTICATED" | "NOT_FOUND" | "PERMISSION_DENIED" | "INTERNAL" | "UNKNOWN",
  "message": "Error message"
}
```

**HTTP Status Codes:**
- `200` - Success or error (check `success` field)
- `400` - Bad request
- `401` - Unauthenticated
- `403` - Permission denied
- `404` - Not found
- `500` - Internal server error

---

### GET /api/room-card

The card of a room link sent in chat, as the caller may see it. Called by the game in the browser. CORS follows the
shared list (`lib/cors.ts`): Orbit's own origin, the game's origin and any in `CORS_ALLOWED_ORIGINS`.

- Query: `path` (required), the room's path `/@/universe/world/room`.
- Headers: `Authorization: Bearer {sessionId}` for a signed-in person. Without it the caller is a guest.
- `200` `{ "status": "open", "room": { "id", "name" }, "world": { "name" }, "universe": { "name" }, "pictureUrl": string | null, "mapUrl": string | null }`
  when they may enter the room (public, or theirs, or a world they belong to, and not banned from it). `mapUrl` is the
  file the room opens (its saved `.wam`, or its plain map while never opened), for the game to draw a picture from when
  there is no `pictureUrl`. Asking never creates or moves a room file.
- `200` `{ "status": "unavailable" }` (signed in) or `{ "status": "sign_in" }` (guest) when they may not, or there is no
  such room. The two are not told apart.
- `400` not a room path, `401` the session has run out, `403` an origin outside that list,
  `429` more than 300 asks from one address in a minute (`Retry-After: 60`). A `path` over 1024 characters is `400`.

---

## Chat Endpoints

### GET /api/chat/members

Get list of members for chat display (member directory/search feature).

**Note:** This endpoint is NOT for chat messages. Matrix handles all actual chat messaging. This endpoint provides a searchable member directory for the chat UI, allowing users to:
- Search for members to mention or chat with
- See who's available in the world
- Map WorkAdventure users to their Matrix chat IDs

**How it works:**
1. Parse the `playUri` to extract `universeSlug` and `worldSlug`
2. Query your database (using Prisma) for all `WorldMember` records where:
   - The world matches the `worldSlug` and `universeSlug`
   - Optionally filter by `searchText` (name/email search)
3. Return the list with Matrix chat IDs

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `playUri` (required): Room URL (format: `http://play.workadventure.localhost/@/universeSlug/worldSlug/roomSlug`)
  - `searchText` (optional): Search filter for member names/emails

**Response:** `200 OK`
```json
{
  "total": 10,
  "members": [
    {
      "uuid": "998ce839-3dea-4698-8b41-ebbdf7688ad9",
      "wokaName": "John Doe",
      "email": "user@example.com",
      "chatId": "@john:matrix.org",
      "tags": ["member"]
    }
  ]
}
```

**Implementation Notes:**
- Use Prisma to query `WorldMember` table joined with `User` table
- Filter by world using the `universeSlug` and `worldSlug` from the parsed `playUri`
- The `chatId` field should contain the Matrix user ID (stored in `User.matrixChatId`)
- Only return members who have a `chatId` (Matrix ID) set
- See [DATABASE.md](./DATABASE.md) for the Prisma schema and implementation examples

### GET /api/chat/person

One person's current name and Woka by Matrix chat ID, so the chat can draw someone who is not in the asker's world (a direct chat with a person outside it).

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {ADMIN_API_TOKEN}` (called by the game's server)
- Query Parameters:
  - `chatId` (required): the person's Matrix user ID (`User.matrixChatId`), e.g. `@john:matrix.org`
  - `playUri` (optional): the room the asker is in. Its world decides the Woka: the outfit saved for that world, else the latest outfit made only of parts allowed in every world (parts of an active outfit set scoped to the platform, or in `config/woka.json`). Without it, only the latter.

**Response:** `200 OK`
```json
{
  "wokaName": "John Doe",
  "characterTextures": [{ "id": "male1", "url": "http://play.workadventure.localhost/resources/characters/pipoya/Male%2001-1.png" }]
}
```
`characterTextures` is empty when there is no outfit to show (the game then draws its default Woka). Never an email address or an id. `400` for something that is not a Matrix ID, `404` when no account has it.

---

## Bot Management Endpoints

These endpoints manage bots in rooms. They support both session token authentication (via `_token` URL parameter) and JWT authentication (via Authorization header), with session tokens taking priority.

**Authentication Priority:**
1. Session token via `_token` URL parameter (preferred - 7-day expiration)
2. JWT accessToken via `Authorization: Bearer {token}` header (fallback)

**Note:** Session tokens work even after JWT expires, making them ideal for bot management UI that needs to continue working after the WorkAdventure JWT expires.

### GET /api/bots

List all bots for a specific room.

**Request:**
- Method: `GET`
- Query Parameters:
  - `roomId` (required): Room UUID or playUri (e.g., `http://play.workadventure.localhost/@/universe/world/room`)
- Authentication:
  - Session token: `GET /api/bots?roomId={roomId}&_token={sessionToken}`
  - OR JWT: `Authorization: Bearer {accessToken}`

**Response:** `200 OK`
```json
[
  {
    "id": "bot-uuid",
    "roomId": "room-uuid",
    "name": "Bot Name",
    "description": "Bot description",
    "characterTextureId": "texture-id",
    "enabled": true,
    "behaviorType": "social",
    "behaviorConfig": {
      "assignedSpace": {
        "center": { "x": 320, "y": 480 },
        "radius": 150
      }
    },
    "chatInstructions": "Be friendly",
    "movementInstructions": "Wander around",
    "aiProviderRef": "lmstudio-local",
    "createdAt": "2024-01-01T00:00:00.000Z",
    "updatedAt": "2024-01-01T00:00:00.000Z",
    "createdBy": {
      "id": "user-uuid",
      "name": "User Name",
      "email": "user@example.com"
    },
    "room": {
      "id": "room-uuid",
      "worldId": "world-uuid",
      "slug": "room-slug",
      "name": "Room Name"
    }
  }
]
```

**Visibility:**
- Public rooms (room.isPublic AND world.isPublic AND universe.isPublic): No authentication required
- Private rooms: Requires authentication

**Error:** `400 Bad Request` if roomId is missing, `401 Unauthorized` if authentication required but missing, `404 Not Found` if room not found

---

### POST /api/bots

Create a new bot.

**Request:**
- Method: `POST`
- Headers: `Content-Type: application/json`
- Authentication:
  - Session token: `POST /api/bots?_token={sessionToken}`
  - OR JWT: `Authorization: Bearer {accessToken}`
- Body:
```json
{
  "roomId": "room-uuid-or-playUri",
  "name": "Bot Name",
  "description": "Optional description",
  "characterTextureId": "optional-texture-id",
  "enabled": true,
  "behaviorType": "idle" | "patrol" | "social",
  "behaviorConfig": {
    "assignedSpace": {
      "center": { "x": 320, "y": 480 },
      "radius": 150
    }
  },
  "chatInstructions": "Optional chat instructions",
  "movementInstructions": "Optional movement instructions",
  "aiProviderRef": "optional-ai-provider-ref"
}
```

**Response:** `201 Created` (same format as GET response)

**Error:** `400 Bad Request` for invalid input, `401 Unauthorized` if not authenticated, `403 Forbidden` if lacks permission, `404 Not Found` if room not found

---

### GET /api/bots/:id

Get a single bot by UUID.

**Request:**
- Method: `GET`
- Path Parameters:
  - `id` (required): Bot UUID
- Authentication:
  - Session token: `GET /api/bots/{id}?_token={sessionToken}`
  - OR JWT: `Authorization: Bearer {accessToken}`

**Response:** `200 OK` (same format as GET /api/bots array item)

**Visibility:** Same rules as GET /api/bots (public if room is public, otherwise requires auth)

**Error:** `401 Unauthorized` if authentication required but missing, `404 Not Found` if bot not found

---

### GET /api/bots/:id/places

Rooms a person may enter, for their Brick to show as a card. Service token only.

**Query:** `userId` (game uuid or email, required), `signedIn=true` when the game checked that they signed in (without it they are answered as a guest), and either `q` (words to match against room, world and universe names) or `roomUrl` (one room; an empty list when the person may not enter it).

**Response:** `{ places: [{ roomUrl, room, world, universe, description?, pictureUrl? }] }`, at most 5. "May enter" is the game's rule: a public room, or one in a world or universe of theirs, and no ban on their account. A ban on an IP address is not checked here (no address is sent); entry itself refuses it. Rooms are looked for, by words or by address, only in the universes the Brick is in now and the person's own. `pictureUrl` is the preview of the template the room was made from.

### PUT /api/bots/:id

Update a bot.

**Request:**
- Method: `PUT`
- Path Parameters:
  - `id` (required): Bot UUID
- Headers: `Content-Type: application/json`
- Authentication:
  - Session token: `PUT /api/bots/{id}?_token={sessionToken}`
  - OR JWT: `Authorization: Bearer {accessToken}`
- Body: (all fields optional for partial updates)
```json
{
  "roomId": "room-uuid-or-playUri",
  "name": "Updated Name",
  "description": "Updated description",
  "characterTextureId": "updated-texture-id",
  "enabled": false,
  "behaviorType": "patrol",
  "behaviorConfig": {},
  "chatInstructions": "Updated instructions",
  "movementInstructions": "Updated movement",
  "aiProviderRef": "updated-provider-ref"
}
```

**Response:** `200 OK` (updated bot object)

**Error:** `400 Bad Request` for invalid input, `401 Unauthorized` if not authenticated, `403 Forbidden` if lacks permission, `404 Not Found` if bot not found

---

### DELETE /api/bots/:id

Delete a bot.

**Request:**
- Method: `DELETE`
- Path Parameters:
  - `id` (required): Bot UUID
- Authentication:
  - Session token: `DELETE /api/bots/{id}?_token={sessionToken}`
  - OR JWT: `Authorization: Bearer {accessToken}`

**Response:** `204 No Content`

**Error:** `401 Unauthorized` if not authenticated, `403 Forbidden` if lacks permission, `404 Not Found` if bot not found

---

## Bot Server AI Provider Endpoints

These endpoints are for bot servers to fetch AI provider credentials and track usage. They use a separate service token (`BOT_SERVICE_TOKEN`) instead of the standard `ADMIN_API_TOKEN`.

**Authentication:** All endpoints require `Authorization: Bearer {BOT_SERVICE_TOKEN}` header.

**Note:** See [docs/bots/AI_PROVIDERS.md](./bots/AI_PROVIDERS.md) for complete integration guide.

---

## Live Artifacts Endpoints

What bots make for people (mini apps, pages, Markdown, SVG), with every version and who may open or change each one. The
bot server uses `BOT_SERVICE_TOKEN` for make, change and read; the game's server uses `ADMIN_API_TOKEN` for open,
versions, share, restore and copy.

**Note:** See [docs/bots/ARTIFACTS.md](./bots/ARTIFACTS.md) for the rules, every route and the storage setup.

---

## Bot Metrics and Conversations Endpoints

These endpoints are for bot servers to store metrics, conversations, and memory data. They support high-volume metrics collection, conversation storage for admin viewing, and enhanced memory with emotions.

**Authentication:** 
- Bot service endpoints: `Authorization: Bearer {BOT_SERVICE_TOKEN}`
- Admin endpoints: Session token or `ADMIN_API_TOKEN`

**Note:** See [docs/bots/METRICS_AND_CONVERSATIONS.md](./bots/METRICS_AND_CONVERSATIONS.md) for complete API documentation including all endpoints, request/response formats, and implementation details.

### GET /api/bots/ai-providers

List available AI providers (metadata only, no credentials).

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {BOT_SERVICE_TOKEN}`
- Query Parameters:
  - `enabled` (optional, boolean): Filter by enabled status
  - `type` (optional, string): Filter by provider type

**Response:** `200 OK`
```json
[
  {
    "providerId": "lmstudio-local",
    "name": "LMStudio Local",
    "type": "lmstudio",
    "enabled": true,
    "supportsStreaming": true
  }
]
```

**Error:** `401 Unauthorized` if service token is invalid

---

### GET /api/bots/ai-providers/:providerId/credentials

Get full provider configuration including encrypted credentials.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {BOT_SERVICE_TOKEN}`
- Path Parameters:
  - `providerId` (required): Provider ID

**Response:** `200 OK`
```json
{
  "providerId": "lmstudio-local",
  "name": "LMStudio Local",
  "type": "lmstudio",
  "enabled": true,
  "endpoint": "http://localhost:1234",
  "apiKeyEncrypted": "iv:authTag:encryptedData",
  "model": "local-model",
  "temperature": 0.7,
  "maxTokens": 500,
  "supportsStreaming": true,
  "settings": {}
}
```

**Important:** 
- `apiKeyEncrypted` is encrypted (format: `iv:authTag:encryptedData` - all hex strings)
- Bot server must decrypt using `ENCRYPTION_KEY` environment variable
- Returns `null` for `apiKeyEncrypted` if provider doesn't need an API key

**Error Codes:**
- `401 Unauthorized` - Invalid service token
- `404 Not Found` - Provider not found
- `400 Bad Request` - Provider is not enabled

---

### POST /api/bots/ai-usage

Track AI usage (tokens, API calls, costs). This is fire-and-forget - always returns success.

**Request:**
- Method: `POST`
- Headers: `Authorization: Bearer {BOT_SERVICE_TOKEN}`, `Content-Type: application/json`
- Body:
```json
{
  "botId": "bot-123",
  "providerId": "lmstudio-local",
  "tokensUsed": 150,
  "apiCalls": 1,
  "latency": 1250,
  "durationSeconds": null,
  "cost": 0.0015,
  "error": false,
  "timestamp": "2025-01-09T12:00:00Z"
}
```

**Response:** `200 OK`
```json
{
  "status": "tracked"
}
```

**Note:** Always returns `200 OK` even if tracking fails (fire-and-forget design)

**Request Body Fields:**
- `botId` (required, string): Bot identifier
- `providerId` (required, string): Provider ID
- `tokensUsed` (optional, number, default: 0): Tokens used (0 for voice AI)
- `apiCalls` (optional, number, default: 1): Number of API calls
- `durationSeconds` (optional, number, nullable): Duration in seconds (voice AI only, null for text AI)
- `cost` (optional, number, nullable): Calculated cost in USD/credits
- `latency` (optional, number, nullable): Request latency in milliseconds
- `error` (optional, boolean, default: false): Whether request resulted in error
- `timestamp` (optional, ISO 8601 string, default: now): When usage occurred

---

## Optional Endpoints

### GET /api/ice-servers

Get ICE servers for WebRTC connections.

**Request:**
- Method: `GET`
- Headers: `Authorization: Bearer {token}`
- Query Parameters:
  - `roomUrl` (required): Room URL
  - `userIdentifier` (required): User UUID or email

**Response:** `200 OK`
```json
[
  {
    "urls": "stun:stun.example.com:3478",
    "username": "",
    "credential": ""
  },
  {
    "urls": "turn:turn.example.com:3478",
    "username": "user",
    "credential": "pass"
  }
]
```

**Note:** This endpoint is optional. Advertise it in `/api/capabilities` as `"api/ice-servers": "v1"`. If not implemented, WorkAdventure will use environment variables.

---

### GET /white-label/cf-challenge

Cloudflare challenge verification (for white-labeling).

**Request:**
- Method: `GET`
- Query Parameters:
  - `host` (required): Hostname

**Response:** `200 OK`
```
challenge-string-here
```

---

## Error Response Format

All error responses should follow this format:

```json
{
  "status": "error",
  "type": "error" | "redirect" | "retry" | "unauthorized",
  "title": "Error Title",
  "subtitle": "Error Subtitle",
  "code": "ERROR_CODE",
  "details": "Detailed error message",
  "image": "https://example.com/error-image.png" // optional
}
```

**Error Types:**
- `error` - General error
- `redirect` - Redirect to another URL
- `retry` - Request should be retried
- `unauthorized` - Authentication/authorization error

## Best Practices

1. **Always validate input**: Check all required parameters
2. **Return proper HTTP status codes**: Use appropriate status codes
3. **Handle errors gracefully**: Return proper error responses
4. **Support Accept-Language header**: Return localized messages when possible
5. **Log important events**: Log access attempts, bans, reports, etc.
6. **Validate Bearer token**: Always verify the `ADMIN_API_TOKEN`
7. **Parse Play URIs correctly**: Extract universe, world, and room from Play URIs
8. **Cache when appropriate**: Cache map data, user data, etc. to improve performance

