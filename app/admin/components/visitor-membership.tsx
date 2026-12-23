'use client';

import { useEffect, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { authenticatedFetch } from '@/lib/client-auth';
import { Button } from '@/components/ui/button';
import { RolePills } from './ds';
import InviteSheet from './invite-sheet';
import { RoleChip, useJson, useUniverseBasics, useUniverseRoles, useWorldNames } from './universe-people';
import type { Worlds } from '@/lib/member-roles';

interface Membership {
  world: { id: string; name: string };
  universeId?: string;
  universeName?: string;
  status: 'owner' | 'member' | 'invited' | 'none' | 'guest';
  /** In the universe through other worlds. */
  inUniverse?: boolean;
  tags: string[];
  canInvite: boolean;
}

/**
 * Mounted anew for each opened card so membership and invitation state are current. `roomId` is the room they were seen
 * in; `scope` says which place the card asks about: that room's world, or the whole universe.
 */
export function VisitorMembership({ roomId, userId, name, woka, scope = 'room' }: { roomId: string; userId: string | null; name?: string; woka?: string[]; scope?: 'universe' | 'world' | 'room' }) {
  const wholeUniverse = scope === 'universe';
  const [membership, setMembership] = useState<Membership | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [inviting, setInviting] = useState(false);
  const universe = useUniverseBasics(membership?.canInvite && membership.universeId ? membership.universeId : null);
  const universeName = universe.status === 'ready' ? universe.value.name : (membership?.universeName ?? null);
  const placeName = wholeUniverse ? (universeName ?? 'this universe') : membership?.world.name;
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    authenticatedFetch(`/api/admin/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(userId)}${wholeUniverse ? '?scope=universe' : ''}`)
      .then(async (response) => {
        if (!response.ok) throw new Error('Couldn’t check membership.');
        const data: Membership = await response.json();
        if (!cancelled) setMembership(data);
      })
      .catch(() => { if (!cancelled) setError('Couldn’t check membership.'); });
    return () => { cancelled = true; };
  }, [roomId, userId, attempt, wholeUniverse]);

  if (!userId || membership?.status === 'guest') return <p className="text-sm text-muted-foreground">Not a member. Guests need an account before they can be invited.</p>;
  return (
    <div className="grid gap-2 rounded-2xl border border-border bg-muted/30 p-4">
      {!membership && !error && <p role="status" className="text-sm text-muted-foreground">Checking membership…</p>}
      {membership && (
        <>
          <p role="status" className="text-sm font-semibold">
            {membership.status === 'owner' ? 'Universe owner' : membership.status === 'member' ? 'Already a member' : membership.status === 'invited' ? 'Invitation pending' : membership.inUniverse && !wholeUniverse ? `Not in ${membership.world.name}` : universeName ? `Not in ${universeName}` : 'Not a member'}
          </p>
          {scope !== 'room' && membership.universeId && (membership.status === 'owner' || membership.status === 'member') ? (
            <MemberPlaces universeId={membership.universeId} userId={userId} fallback={<RolePills roles={membership.tags} />} />
          ) : (
            membership.status === 'member' && <RolePills roles={membership.tags} />
          )}
          <p className="text-xs text-muted-foreground">
            {membership.status === 'invited'
              ? `They become a member of ${universeName ?? placeName} once they accept.`
              : membership.canInvite
                ? 'You pick their roles and worlds before the invite goes.'
                : wholeUniverse ? `Membership applies to ${placeName} and its worlds.` : `Membership applies to ${placeName} and all its rooms.`}
          </p>
          {membership.canInvite && membership.universeId && (
            <Button className="h-11 justify-self-start rounded-full" onClick={() => setInviting(true)}>
              <UserPlus size={16} aria-hidden="true" />Invite as member
            </Button>
          )}
          {membership.universeId && userId && (
            <InviteSheet
              open={inviting}
              onOpenChange={setInviting}
              universeId={membership.universeId}
              person={{ userId, name: name || 'This person', woka }}
              worldId={wholeUniverse ? null : membership.world.id}
              onSent={() => setMembership({ ...membership, status: 'invited', canInvite: false })}
            />
          )}
        </>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!membership && error && <Button variant="outline" onClick={() => { setError(null); setAttempt((value) => value + 1); }}>Try again</Button>}
    </div>
  );
}

interface Held {
  isOwner: boolean;
  worlds: Worlds;
  roles: ({ roleId: string } & Worlds)[];
}

/**
 * The exact worlds someone is in and the roles they hold in each. The member route says what this viewer may see:
 * a role with a hidden badge is left out for people who don't give roles. A world the viewer can't see is counted,
 * never named.
 */
function MemberPlaces({ universeId, userId, fallback }: { universeId: string; userId: string; fallback: React.ReactNode }) {
  const [member] = useJson<Held>(`/api/admin/universes/${encodeURIComponent(universeId)}/members/${encodeURIComponent(userId)}`, (body) => body.member);
  const roles = useUniverseRoles(universeId);
  const basics = useUniverseBasics(universeId);
  const names = useWorldNames(basics);
  if (member.status === 'error' || roles.status === 'error' || basics.status === 'error') return <>{fallback}</>;
  if (member.status !== 'ready' || roles.status !== 'ready' || basics.status !== 'ready') return null;

  const { value } = member;
  const where = (scope: Worlds) => {
    if (scope.allWorlds) return 'All worlds';
    const seen = scope.worldIds.map((id) => names.get(id)).filter((name): name is string => !!name);
    const others = scope.worldIds.length - seen.length;
    if (!others) return seen.join(', ') || 'No worlds';
    return seen.length ? `${seen.join(', ')} and ${others} more` : `${others} ${others === 1 ? 'world' : 'worlds'}`;
  };
  const held = value.roles.flatMap((given) => {
    const role = roles.value.byId.get(given.roleId);
    return role ? [{ role, scope: given }] : [];
  });
  // Someone is in every world their membership or one of their roles reaches
  const reach = [value.worlds, ...held.map((given) => given.scope)];
  const worlds = { allWorlds: value.isOwner || reach.some((scope) => scope.allWorlds), worldIds: [...new Set(reach.flatMap((scope) => scope.worldIds))] };
  return (
    <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 text-sm" data-testid="member-places">
      <dt className="text-xs text-muted-foreground">Worlds</dt>
      <dd>{where(worlds)}</dd>
      {held.length > 0 && (
        <>
          <dt className="text-xs text-muted-foreground">Roles</dt>
          <dd className="grid gap-1.5">
            {held.map(({ role, scope }) => (
              <span key={role.id} className="flex flex-wrap items-center gap-1.5">
                <RoleChip name={role.name} color={role.color} />
                <span className="text-xs text-muted-foreground">{where(scope)}</span>
              </span>
            ))}
          </dd>
        </>
      )}
    </dl>
  );
}
