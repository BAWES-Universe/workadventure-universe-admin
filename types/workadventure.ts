// Core Types
export type Capabilities = {
  [endpoint: string]: string;
};

// User Types
export interface FetchMemberDataByUuidSuccessResponse {
  status: "ok";
  email: string | null;
  username?: string | null;
  userUuid: string;
  // Orbit's own id for this person (User.id), never an email or a name. The game uses it, and only it, to tell
  // PostHog who this is, so support can find the person here by it. Missing when Orbit could not verify the person.
  userId?: string;
  tags: string[];
  visitCardUrl: string | null;
  isCharacterTexturesValid: boolean;
  characterTextures: WokaDetail[];
  characterTextureIds?: string[];
  isCompanionTextureValid: boolean;
  companionTexture?: CompanionDetail | null;
  messages: unknown[];
  userRoomToken?: string;
  activatedInviteUser?: boolean | null;
  applications?: ApplicationDefinitionInterface[] | null;
  canEdit?: boolean | null;
  // Their role permissions in this world (#314), a decimal string of the bits in lib/permissions.ts
  permissions?: string;
  // What each role key is called, highest first, for the badge next to people (lib/room-role-labels.ts)
  roles?: { key: string; name: string; color: string; visibleOnOthers: boolean }[];
  world: string;
  chatID?: string;
  /** Role keys that open this room, joined by commas; only for a room open to chosen roles. */
  roomOpenTo?: string;
  /** The room, its world or its universe is private. */
  roomPrivate?: boolean;
}

export type FetchMemberDataByUuidResponse = 
  | FetchMemberDataByUuidSuccessResponse 
  | ErrorApiData;

/**
 * A member as the game reads it (its MemberData): `id` is the user's uuid; name is null when missing. The game's parser
 * still requires the `email` key, so it is sent, but always null.
 */
export interface MemberData {
  id: string;
  name: string | null;
  email: null;
  tags?: string[];
  visitCardUrl?: string | null;
  chatID?: string | null; // Matrix chat ID (capital ID for WorkAdventure compatibility)
  characterTextures?: { id: string; url: string }[]; // the member's Woka, so game pickers can show it
}

export interface AdminApiData {
  userUuid: string;
  email: string | null;
  roomUrl: string;
  mapUrlStart: string;
  messages?: unknown[];
}

export interface AdminBannedData {
  is_banned: boolean;
  message: string;
}

// Map & Room Types
export interface MapDetailsData {
  mapUrl?: string; // External TMJ URL (fallback)
  wamUrl?: string; // WAM file URL in map-storage (direct field)
  wamSettings?: {
    wamUrl?: string; // Keep for backward compatibility
  };
  metatags?: {
    title?: string;
    description?: string;
    author?: string;
    provider?: string;
    cardImage?: string;
    favIcons?: {
      rel: string;
      sizes: string;
      src: string;
    }[];
    manifestIcons?: {
      src: string;
      sizes: string;
      type: string;
      purpose: string;
    }[];
    appName?: string;
    shortAppName?: string;
    themeColor?: string;
  };
  showPoweredBy?: boolean; // Hide "Powered by WorkAdventure" logo (set to false)
  backgroundColor?: string; // Background color for configuration scenes
  primaryColor?: string; // Primary color for configuration scenes
  backgroundSceneImage?: string; // Background image for configuration scenes
  errorSceneLogo?: string; // Error logo for configuration scenes
  loadingLogo?: string; // Loading logo for configuration scenes
  loginSceneLogo?: string; // Login logo for configuration scenes
  
  editable?: boolean; // true if wamUrl exists and points to map-storage
  group: string | null; // Required: Universe/world grouping: "{universe.slug}/{world.slug}" or null
  policy?: "public" | "private";
  tags?: string[];
  authenticationMandatory?: boolean;
  roomName?: string;
  contactPage?: string;
  modules?: string[]; // Array of module names to load (e.g., ["admin-api"])
  metadata?: {
    modules: string[]; // Module metadata passed to extension module's init function
  };
}

export interface RoomRedirect {
  redirectUrl: string;
}

export interface ShortMapDescription {
  name: string;
  roomUrl: string;
  wamUrl: string;
}

export type ShortMapDescriptionList = ShortMapDescription[];

// Woka & Companion Types
export interface WokaList {
  woka: {
    collections: WokaCollection[];
  };
  body: {
    collections: WokaCollection[];
  };
  eyes: {
    collections: WokaCollection[];
  };
  hair: {
    collections: WokaCollection[];
  };
  clothes: {
    collections: WokaCollection[];
  };
  hat: {
    collections: WokaCollection[];
  };
  accessory: {
    collections: WokaCollection[];
  };
}

export interface WokaCollection {
  name: string;
  textures: WokaDetail[];
}

export interface WokaDetail {
  id: string;
  name?: string;
  url: string;
  layer: unknown[];
}

export interface CompanionTextureCollection {
  name: string;
  textures: CompanionDetail[];
}

export type CompanionTextureCollectionList = CompanionTextureCollection[];

export interface CompanionDetail {
  id: string;
  url: string;
}

// Error Types
export interface ErrorApiData {
  status: "error";
  type: "error" | "redirect" | "retry" | "unauthorized";
  title: string;
  subtitle: string;
  code: string;
  details: string;
  image?: string;
}

/** The game's waiting screen: it tries again by itself after timeToRetry (ms) and, if canRetryManual, shows a button. */
export interface ErrorApiRetryData extends ErrorApiData {
  type: "retry";
  buttonTitle?: string | null;
  timeToRetry: number;
  canRetryManual: boolean;
}

export interface ErrorApiRedirectData extends ErrorApiData {
  type: "redirect";
  redirectUrl: string;
}

export interface ErrorApiUnauthorizedData extends ErrorApiData {
  type: "unauthorized";
}

// Additional Types
export interface WorldChatMembersData {
  total: number;
  members: ChatMember[];
}

export interface ChatMember {
  uuid: string;
  wokaName: string;
  /** Always null: the game's parser still requires the key, but an address is never sent. */
  email: null;
  chatId: string | null;
  tags: string[];
  /** The member's saved Woka (bottom layer first), so the chat can draw them while they are away. */
  characterTextures: { id: string; url: string }[];
}

/** One person, by chat ID, for the chat of someone outside the asker's world: no email, no id. */
export interface ChatPersonData {
  wokaName: string | null;
  /** Their Woka for the asker's place (bottom layer first); empty when there is none to show. */
  characterTextures: { id: string; url: string }[];
}

export interface IceServer {
  urls: string;
  username?: string;
  credential?: string;
}

export interface OauthRefreshToken {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface ApplicationDefinitionInterface {
  name: string;
  // Add other fields as needed
}

