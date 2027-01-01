/**
 * Every Orbit page, where Back goes from it, and what to call it.
 *
 * Orbit is a stack of pages inside the game's window, so Back must always have somewhere to go: a page's parent is
 * the place it belongs to (a world's page belongs to Space; a bot's page to Bots). The three roots, Home, Space and
 * You, have no parent: on a root, the last Back closes Orbit and never leaves the room (the game handles that step).
 *
 * `__tests__/admin/routes.test.ts` walks every page in `app/admin` and every route in the workflow inventory and
 * asserts each one reaches a root by following parents. Add a page here when you add one to `app/admin`.
 */

export interface RouteDefinition {
  /** The path pattern, with `[param]` segments. */
  pattern: string;
  /** A short name for the page (the Back button says where it goes; the page keeps its own heading). */
  title: string;
  /** The parent's pattern (its params are filled from the current path), or null for a root. */
  parent: string | null;
}

export const ROUTES: RouteDefinition[] = [
  // The three roots
  { pattern: '/admin', title: 'Orbit', parent: null },
  { pattern: '/admin/space', title: 'Space', parent: null },
  // The first shell's name for Space; the page redirects.
  { pattern: '/admin/places', title: 'Space', parent: '/admin/space' },
  { pattern: '/admin/you', title: 'You', parent: null },

  // Space: mine
  { pattern: '/admin/universes', title: 'Your universes', parent: '/admin/you' },
  { pattern: '/admin/universes/new', title: 'New universe', parent: '/admin/universes' },
  { pattern: '/admin/universes/[id]', title: 'Universe', parent: '/admin/universes' },
  { pattern: '/admin/universes/[id]/visitors', title: 'Visitors', parent: '/admin/universes/[id]' },
  { pattern: '/admin/universes/[id]/members', title: 'Members', parent: '/admin/universes/[id]' },
  { pattern: '/admin/universes/[id]/members/[userId]', title: 'Member', parent: '/admin/universes/[id]/members' },
  { pattern: '/admin/universes/[id]/emoji', title: 'Emojis', parent: '/admin/universes/[id]' },
  { pattern: '/admin/universes/[id]/roles', title: 'Roles & permissions', parent: '/admin/universes/[id]' },
  { pattern: '/admin/universes/[id]/roles/[roleId]', title: 'Role', parent: '/admin/universes/[id]/roles' },
  { pattern: '/admin/worlds/new', title: 'New world', parent: '/admin/universes' },
  { pattern: '/admin/worlds/[id]', title: 'World', parent: '/admin/space' },
  { pattern: '/admin/worlds/[id]/visitors', title: 'Visitors', parent: '/admin/worlds/[id]' },
  { pattern: '/admin/worlds/[id]/members', title: 'Members', parent: '/admin/worlds/[id]' },
  { pattern: '/admin/worlds/[id]/safety', title: 'Safety', parent: '/admin/worlds/[id]' },
  { pattern: '/admin/worlds/[id]/uploads', title: 'Uploads', parent: '/admin/worlds/[id]' },
  { pattern: '/admin/rooms/new', title: 'New room', parent: '/admin/space' },
  { pattern: '/admin/rooms/[id]', title: 'Room', parent: '/admin/space' },
  { pattern: '/admin/rooms/[id]/visitors', title: 'Visitors', parent: '/admin/rooms/[id]' },
  { pattern: '/admin/stars', title: 'Stars', parent: '/admin/you' },
  { pattern: '/admin/memberships', title: 'Memberships', parent: '/admin/you' },
  { pattern: '/admin/invitations/[id]', title: 'Invitation', parent: '/admin/you' },

  // Space: explore
  { pattern: '/admin/discover/universes', title: 'Universes', parent: '/admin/space' },
  { pattern: '/admin/discover/worlds', title: 'Worlds', parent: '/admin/space' },
  { pattern: '/admin/discover/rooms', title: 'Rooms', parent: '/admin/space' },
  { pattern: '/admin/live', title: 'Live now', parent: '/admin/space' },
  { pattern: '/admin/users', title: 'People', parent: '/admin/space' },
  { pattern: '/admin/users/[id]', title: 'Person', parent: '/admin/users' },
  { pattern: '/admin/templates', title: 'Room templates', parent: '/admin/space' },
  { pattern: '/admin/templates/categories/new', title: 'New category', parent: '/admin/templates' },
  { pattern: '/admin/templates/categories/[id]', title: 'Category', parent: '/admin/templates' },
  { pattern: '/admin/templates/templates/new', title: 'New template', parent: '/admin/templates' },
  { pattern: '/admin/templates/templates/[id]', title: 'Template', parent: '/admin/templates' },
  { pattern: '/admin/templates/maps/new', title: 'New map', parent: '/admin/templates' },
  { pattern: '/admin/templates/maps/[id]', title: 'Map', parent: '/admin/templates' },

  // You
  { pattern: '/admin/profile', title: 'Profile', parent: '/admin/you' },
  { pattern: '/admin/sharing', title: 'Sharing', parent: '/admin/you' },
  { pattern: '/admin/you/passport', title: 'Your passport', parent: '/admin/you' },
  { pattern: '/admin/you/activity', title: 'Your activity', parent: '/admin/you' },
  { pattern: '/admin/you/artifacts', title: 'Your artifacts', parent: '/admin/you' },
  { pattern: '/admin/you/artifacts/[id]', title: 'Artifact', parent: '/admin/you/artifacts' },
  { pattern: '/admin/devices', title: 'Your devices', parent: '/admin/you' },
  { pattern: '/admin/devices/link', title: 'Link a device', parent: '/admin/devices' },
  { pattern: '/admin/you/ai-keys', title: 'AI keys', parent: '/admin/you' },
  { pattern: '/admin/you/ai-keys/new', title: 'Add a key', parent: '/admin/you/ai-keys' },

  // Admin (super admin)
  { pattern: '/admin/style', title: 'Orbit style', parent: '/admin' },
  { pattern: '/admin/avatars', title: 'Avatar sets', parent: '/admin' },
  { pattern: '/admin/avatars/new', title: 'New avatar set', parent: '/admin/avatars' },
  { pattern: '/admin/avatars/[id]', title: 'Avatar set', parent: '/admin/avatars' },
  { pattern: '/admin/avatars/[id]/layers/[layerId]', title: 'Layer', parent: '/admin/avatars/[id]' },
  { pattern: '/admin/avatars/[id]/companions/[companionId]', title: 'Companion', parent: '/admin/avatars/[id]' },
  { pattern: '/admin/bots', title: 'Bricks', parent: '/admin' },
  { pattern: '/admin/bots/conversations', title: 'Conversations', parent: '/admin/bots' },
  { pattern: '/admin/bots/memory', title: 'Memory', parent: '/admin/bots' },
  { pattern: '/admin/bots/metrics', title: 'Metrics', parent: '/admin/bots' },
  { pattern: '/admin/bots/test-results', title: 'Test results', parent: '/admin/bots' },
  { pattern: '/admin/bots/database', title: 'Brick database', parent: '/admin/bots' },
  { pattern: '/admin/bots/mcp-servers', title: 'Apps', parent: '/admin/bots' },
  { pattern: '/admin/bots/[id]', title: 'Brick', parent: '/admin/bots' },
  { pattern: '/admin/bots/[id]/mcp-servers', title: 'Brick apps', parent: '/admin/bots/[id]' },
  { pattern: '/admin/brick-reports', title: 'Brick reports', parent: '/admin' },
  { pattern: '/admin/discover/cases', title: 'Pages on Discover', parent: '/admin' },
  { pattern: '/admin/library-reports', title: 'Library reports', parent: '/admin' },
  { pattern: '/admin/brick-reports/[id]', title: 'Brick reports', parent: '/admin/brick-reports' },
  { pattern: '/admin/status', title: 'Status', parent: '/admin' },
  { pattern: '/admin/ai-providers', title: 'Universe AI', parent: '/admin' },
  { pattern: '/admin/people', title: 'People', parent: '/admin' },
  { pattern: '/admin/limits', title: 'Limits', parent: '/admin' },
  { pattern: '/admin/limits/safety', title: 'Safety limits', parent: '/admin/limits' },
  // The one-time setup of Universe's GitHub App (game #2041): a super admin opens it once and presses Create on GitHub
  { pattern: '/admin/github-app', title: 'GitHub for Universe', parent: '/admin' },
  { pattern: '/admin/ai-providers/new', title: 'New provider', parent: '/admin/ai-providers' },
  { pattern: '/admin/ai-providers/usage', title: 'AI usage', parent: '/admin/ai-providers' },
  { pattern: '/admin/checks', title: 'Universe AI', parent: '/admin' },
  { pattern: '/admin/checks/[job]', title: 'Decision model', parent: '/admin/ai-providers' },
  { pattern: '/admin/ai-providers/grants', title: 'Grants', parent: '/admin/ai-providers' },
  { pattern: '/admin/ai-providers/voice/new', title: 'New voice provider', parent: '/admin/ai-providers' },
  { pattern: '/admin/ai-providers/voice/[id]', title: 'Voice provider', parent: '/admin/ai-providers' },
  { pattern: '/admin/ai-providers/[id]', title: 'Provider', parent: '/admin/ai-providers' },
  { pattern: '/admin/ai-providers/[id]/edit', title: 'Edit provider', parent: '/admin/ai-providers/[id]' },
  { pattern: '/admin/discover/collections', title: 'Collections on Discover', parent: '/admin' },

  { pattern: '/admin/login', title: 'Sign in', parent: null },
];

export interface ResolvedRoute {
  pattern: string;
  title: string;
  /** Where Back goes: a concrete path, or null on a root. */
  parent: string | null;
  /** The parent's short name, for the Back button. */
  parentTitle: string | null;
  params: Record<string, string>;
  /** Whether this path matched a known page (unknown ones fall back to the nearest known ancestor's parent). */
  known: boolean;
}

function segments(path: string): string[] {
  return path.split('?')[0].split('#')[0].split('/').filter(Boolean);
}

function matchPattern(pattern: string, path: string): Record<string, string> | null {
  const patternParts = segments(pattern);
  const pathParts = segments(path);
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const expected = patternParts[index];
    const actual = pathParts[index];
    if (expected.startsWith('[') && expected.endsWith(']')) {
      params[expected.slice(1, -1)] = actual;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

function fillPattern(pattern: string, params: Record<string, string>): string {
  return (
    '/' +
    segments(pattern)
      .map((part) => (part.startsWith('[') && part.endsWith(']') ? params[part.slice(1, -1)] ?? part : part))
      .join('/')
  );
}

function definitionFor(path: string): { definition: RouteDefinition; params: Record<string, string> } | null {
  // Static patterns win over parameterised ones (`/admin/bots/database` before `/admin/bots/[id]`).
  const candidates = ROUTES.map((definition) => ({ definition, params: matchPattern(definition.pattern, path) })).filter(
    (candidate): candidate is { definition: RouteDefinition; params: Record<string, string> } => candidate.params !== null,
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Object.keys(a.params).length - Object.keys(b.params).length);
  return candidates[0];
}

/** The page at `pathname`, and where Back goes from it. Unknown paths go back to the nearest known ancestor. */
export function resolveRoute(pathname: string): ResolvedRoute {
  const direct = definitionFor(pathname);
  if (direct) {
    const parent = direct.definition.parent ? fillPattern(direct.definition.parent, direct.params) : null;
    const parentDefinition = direct.definition.parent ? definitionFor(direct.definition.parent) : null;
    return {
      pattern: direct.definition.pattern,
      title: direct.definition.title,
      parent,
      parentTitle: parentDefinition?.definition.title ?? null,
      params: direct.params,
      known: true,
    };
  }
  // Walk up until something is known; that ancestor is the parent.
  const parts = segments(pathname);
  for (let length = parts.length - 1; length >= 1; length -= 1) {
    const ancestor = '/' + parts.slice(0, length).join('/');
    const found = definitionFor(ancestor);
    if (found) {
      return {
        pattern: pathname,
        title: found.definition.title,
        parent: ancestor,
        parentTitle: found.definition.title,
        params: found.params,
        known: false,
      };
    }
  }
  return { pattern: pathname, title: 'Orbit', parent: '/admin', parentTitle: 'Orbit', params: {}, known: false };
}

/** Home, Space and You: the pages the bottom bar and the sidebar lead to, with no parent of their own. */
export function isRootRoute(pathname: string): boolean {
  return resolveRoute(pathname).parent === null;
}

/**
 * The chain of parents from `pathname` up to a root (excluding the page itself). Every page must reach a root in a
 * bounded number of steps; the route test relies on this.
 */
export function backPath(pathname: string): string[] {
  const chain: string[] = [];
  let current: string | null = pathname;
  for (let guard = 0; guard < 12 && current !== null; guard += 1) {
    const resolved: ResolvedRoute = resolveRoute(current);
    current = resolved.parent;
    if (current !== null) chain.push(current);
  }
  return chain;
}
