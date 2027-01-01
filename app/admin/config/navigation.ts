import {
  Activity,
  Orbit,
  Telescope,
  Earth,
  Users,
  UserCircle,
  Mail,
  FolderOpen,
  Star,
  Bot,
  BarChart3,
  Database,
  Layers,
  Server,
  DoorOpen,
  KeyRound,
  Sparkles,
  Github,
  Inbox,
  Gauge,
  UsersRound,
} from 'lucide-react';
import { LucideIcon } from 'lucide-react';
import { Planet } from '@/app/admin/components/ds/planet-icon';

export type NavGroup = 'menu' | 'discover' | 'my' | 'admin';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  requiresAuth?: boolean;
  requiresSuperAdmin?: boolean;
  group?: NavGroup;
}

/**
 * The three places the bottom bar and the sidebar always show, Orbit in the middle: You is you and everything that's
 * yours, Orbit is here and now, Space is everything out there to explore. Everything else is in the menu.
 */
export const DESTINATIONS: NavItem[] = [
  { href: '/admin/you', label: 'You', icon: UserCircle },
  { href: '/admin', label: 'Orbit', icon: Orbit },
  { href: '/admin/space', label: 'Space', icon: Telescope },
];

export const NAV_ITEMS: NavItem[] = [
  // Primary entry (no group, always at top)
  { href: '/admin', label: 'Orbit', icon: Orbit },

  // Room Templates - available to all users
  { href: '/admin/templates', label: 'Room templates', icon: FolderOpen },

  // Personalize section
  { href: '/admin/universes', label: 'Your universes', icon: Planet, group: 'my' },
  { href: '/admin/stars', label: 'Stars', icon: Star, group: 'my' },
  { href: '/admin/memberships', label: 'Memberships', icon: Mail, requiresAuth: true, group: 'my' },
  { href: '/admin/you', label: 'Profile', icon: UserCircle, requiresAuth: true, group: 'my' },
  { href: '/admin/you/ai-keys', label: 'AI keys', icon: KeyRound, requiresAuth: true, group: 'my' },

  // Space section: "Discover" names the gallery of what people made, so places are not called that here
  { href: '/admin/discover/universes', label: 'Universes', icon: Planet, group: 'discover' },
  { href: '/admin/discover/worlds', label: 'Worlds', icon: Earth, group: 'discover' },
  { href: '/admin/discover/rooms', label: 'Rooms', icon: DoorOpen, group: 'discover' },
  { href: '/admin/users', label: 'People', icon: Users, group: 'discover' },

  // Admin section (super admin only)
  { href: '/admin/avatars', label: 'Avatar sets', icon: Layers, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/bots', label: 'Bricks', icon: Bot, requiresSuperAdmin: true, group: 'admin' },
  // What Bricks hit, counted across every Brick (mock "Brick reports inbox")
  { href: '/admin/brick-reports', label: 'Brick reports', icon: Inbox, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/discover/cases', label: 'Pages on Discover', icon: Inbox, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/status', label: 'Status', icon: Activity, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/library-reports', label: 'Library reports', icon: Inbox, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/ai-providers', label: 'Universe AI', icon: Sparkles, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/people', label: 'People', icon: UsersRound, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/limits', label: 'Limits', icon: Gauge, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/ai-providers/usage', label: 'AI usage', icon: BarChart3, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/bots/database', label: 'Brick database', icon: Database, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/bots/mcp-servers', label: 'Apps', icon: Server, requiresSuperAdmin: true, group: 'admin' },
  { href: '/admin/discover/collections', label: 'Collections on Discover', icon: FolderOpen, requiresSuperAdmin: true, group: 'admin' },
  // The one-time setup of Universe's GitHub App (game #2041): done once and forgotten, so it is only in the menu, never on home
  { href: '/admin/github-app', label: 'GitHub for Universe', icon: Github, requiresSuperAdmin: true, group: 'admin' },
];

export const NAV_GROUP_LABELS: Record<NavGroup, string> = {
  menu: 'Tools',
  my: 'Personalize',
  discover: 'Space',
  admin: 'Admin',
};

export interface NavUser {
  name: string | null;
  email: string | null;
  isSuperAdmin?: boolean;
}

export function getNavItems(user: NavUser | null): NavItem[] {
  return NAV_ITEMS.filter((item) => {
    if (item.requiresAuth && !user) return false;
    if (item.requiresSuperAdmin && (!user || !user.isSuperAdmin)) return false;
    return true;
  });
}

export interface NavSection {
  key: NavGroup;
  label: string;
  items: NavItem[];
}

/** The menu's sections in display order: Tools (Room Templates, first as before), Personalize, Space, then Admin for super admins. Empty ones are left out. */
export function getNavSections(user: NavUser | null): NavSection[] {
  const items = getNavItems(user).filter((item) => item.href !== '/admin');
  const order: NavGroup[] = ['menu', 'my', 'discover', 'admin'];
  return order
    .map((key) => ({
      key,
      label: NAV_GROUP_LABELS[key],
      items: items.filter((item) => (item.group ?? 'menu') === key),
    }))
    .filter((section) => section.items.length > 0);
}

/** Whether `href` is the page shown, or one of its pages (the most specific entry wins). */
export function isNavItemActive(href: string, pathname: string, items: NavItem[] = NAV_ITEMS): boolean {
  if (href === '/admin') return pathname === '/admin';
  const moreSpecific = items.some(
    (item) => item.href !== href && item.href.startsWith(href + '/') && pathname.startsWith(item.href),
  );
  if (moreSpecific) return false;
  return pathname === href || pathname.startsWith(href + '/');
}
