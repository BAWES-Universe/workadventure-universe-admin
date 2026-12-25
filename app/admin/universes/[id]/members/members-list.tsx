'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Shield, UserPlus, Users } from 'lucide-react';
import { authenticatedFetch } from '@/lib/client-auth';
import { dayWord, summariseRoles, type MemberRoles, type Worlds } from '@/lib/member-roles';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import { EmptyCard, EntityRow, InContext, LoadError, LoadingRows, PageHeader, SectionHeader, StatLine } from '../../../components/ds';
import { WokaAvatar } from '../../../components/profile-card';
import InviteSheet from '../../../components/invite-sheet';
import { RoleSummaryPills, useJson, useUniverseBasics, useUniverseRoles, useWorldNames, type UniverseRole } from '../../../components/universe-people';
import { SearchBox } from '../../../discover/discover-ui';
import EmailInvitationRows, { type EmailInvitation } from './email-invitation-rows';

interface Member {
  userId: string;
  name: string | null;
  email: string | null;
  joinedAt: string;
  isOwner: boolean;
  woka?: string[];
  worlds: Worlds;
  roles: { roleId: string; allWorlds: boolean; worldIds: string[] }[];
}

interface Owner {
  userId: string;
  name: string | null;
  email: string | null;
  woka: string[];
  joinedAt: string | null;
  joined: boolean;
}

interface Invitation {
  id: string;
  userId: string;
  name: string | null;
  woka?: string[];
  invitedBy: { userId: string; name: string | null };
  invitedAt: string;
  roleIds: string[];
  worlds: Worlds;
  /** Whether this person may take it back: they may invite and remove people in every world it names. */
  canCancel: boolean;
}

interface Page {
  members: Member[];
  total: number;
  owner: Owner | null;
  nextCursor: string | null;
}

const ANY = 'any';
/** The list starts with this many rows; the rest is one tap away. */
const FIRST = 8;
const joinedIn = (value: string | null) => (value ? `Joined ${new Date(value).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}` : null);

/** The pill-shaped drop-down of the filter row: 44px, like every control. */
function FilterSelect({ label, value, onChange, children }: { label: string; value: string; onChange: (value: string) => void; children: ReactNode }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className="h-11 w-auto min-w-0 gap-2 rounded-full border-foreground/15 bg-transparent px-4 text-sm font-semibold">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>{children}</SelectContent>
    </Select>
  );
}

/** Everyone in a universe on one page: search, a world filter and a role filter. Tap a row to open the person. */
export function UniverseMembersPage() {
  const { id } = useParams<{ id: string }>();
  const params = useSearchParams();
  const { addToast } = useToast();
  const basics = useUniverseBasics(id);
  const roles = useUniverseRoles(id);
  const worldNames = useWorldNames(basics);
  const [me] = useJson<{ invite: 'all' | string[] }>(`/api/admin/universes/${id}/me`, (body) => ({ invite: body.inviteWorlds ?? [] }));

  const [input, setInput] = useState(params?.get('q') ?? '');
  const [query, setQuery] = useState(input.trim());
  const [worldId, setWorldId] = useState(params?.get('world') ?? ANY);
  const [roleId, setRoleId] = useState(params?.get('role') ?? ANY);
  const [page, setPage] = useState<Page | null>(null);
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState<'idle' | 'busy'>('idle');
  const [visible, setVisible] = useState(FIRST);
  const [attempt, setAttempt] = useState(0);
  const [inviting, setInviting] = useState(false);
  const [invitations, setInvitations] = useState<{ list: Invitation[]; emails: EmailInvitation[]; emailTotal: number; nextEmailCursor: string | null; total: number; nextCursor: string | null } | null>(null);
  const [moreInvitations, setMoreInvitations] = useState<'idle' | 'busy'>('idle');
  const [cancelling, setCancelling] = useState<string | null>(null);

  const listPath = useCallback(
    (cursor?: string | null) => {
      // People with roles come first, then the newest
      const search = new URLSearchParams({ order: 'roles' });
      if (query) search.set('q', query);
      if (worldId !== ANY) search.set('worldId', worldId);
      if (roleId !== ANY) search.set('roleId', roleId);
      if (cursor) search.set('cursor', cursor);
      return `/api/admin/universes/${id}/members?${search.toString()}`;
    },
    [id, query, worldId, roleId],
  );

  // The list the screen shows now, so an answer for an earlier search or filter is dropped
  const currentPath = useRef(listPath);
  currentPath.current = listPath;
  // The list the rows on screen came from: until the new search or filter answers, they are the old list's
  const shownPath = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setVisible(FIRST);
    authenticatedFetch(listPath())
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const body = (await response.json()) as Page;
        if (cancelled) return;
        shownPath.current = listPath();
        setPage(body);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [listPath, attempt]);

  const loadInvitations = useCallback(() => {
    authenticatedFetch(`/api/admin/universes/${id}/invitations`)
      .then(async (response) => {
        if (!response.ok) return;
        const body = await response.json();
        const list: Invitation[] = body.invitations ?? [];
        const emails: EmailInvitation[] = body.emailInvitations ?? [];
        setInvitations({
          list,
          emails,
          emailTotal: typeof body.emailTotal === 'number' ? body.emailTotal : emails.length,
          nextEmailCursor: body.nextEmailCursor ?? null,
          total: typeof body.total === 'number' ? body.total : list.length,
          nextCursor: body.nextCursor ?? null,
        });
      })
      .catch(() => {});
  }, [id]);
  useEffect(loadInvitations, [loadInvitations, attempt]);

  // An email goes out after the answer, so a failed one is only known a few seconds later: the list is read once more
  const lateReload = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (lateReload.current && clearTimeout(lateReload.current)), []);
  const reloadAfterSending = useCallback(() => {
    loadInvitations();
    if (lateReload.current) clearTimeout(lateReload.current);
    lateReload.current = setTimeout(loadInvitations, 12_000);
  }, [loadInvitations]);

  async function showMore() {
    if (!page || more === 'busy') return;
    // The old list's cursor means nothing to a new search or filter, so wait for the new list
    if (shownPath.current !== listPath()) return;
    setVisible(Number.MAX_SAFE_INTEGER);
    if (!page.nextCursor) return;
    setMore('busy');
    const askedFor = listPath();
    try {
      const response = await authenticatedFetch(listPath(page.nextCursor));
      if (!response.ok) throw new Error('more');
      const next = (await response.json()) as Page;
      // The search or a filter changed while this was on its way: its rows belong to a list that is gone
      if (currentPath.current() !== askedFor) return;
      setPage({ ...next, members: [...page.members, ...next.members] });
    } catch {
      addToast({ description: 'Couldn’t load more people. Try again.', variant: 'error' });
    } finally {
      setMore('idle');
    }
  }

  async function showMoreInvitations() {
    if (!invitations?.nextCursor || moreInvitations === 'busy') return;
    setMoreInvitations('busy');
    try {
      const response = await authenticatedFetch(`/api/admin/universes/${id}/invitations?cursor=${encodeURIComponent(invitations.nextCursor)}`);
      if (!response.ok) throw new Error('more');
      const body = await response.json();
      const next: Invitation[] = body.invitations ?? [];
      // The first 200 can hold ones the person may take back from further down: none shows twice
      setInvitations((now) => {
        if (!now) return now;
        const seen = new Set(now.list.map((invitation) => invitation.id));
        return { ...now, list: [...now.list, ...next.filter((invitation) => !seen.has(invitation.id))], total: typeof body.total === 'number' ? body.total : now.total, nextCursor: body.nextCursor ?? null };
      });
    } catch {
      addToast({ description: 'Couldn’t load more invitations. Try again.', variant: 'error' });
    } finally {
      setMoreInvitations('idle');
    }
  }

  async function showMoreEmails() {
    if (!invitations?.nextEmailCursor || moreInvitations === 'busy') return;
    setMoreInvitations('busy');
    try {
      const response = await authenticatedFetch(`/api/admin/universes/${id}/invitations?emailCursor=${encodeURIComponent(invitations.nextEmailCursor)}`);
      if (!response.ok) throw new Error('more');
      const body = await response.json();
      const next: EmailInvitation[] = body.emailInvitations ?? [];
      setInvitations((now) => {
        if (!now) return now;
        const seen = new Set(now.emails.map((invitation) => invitation.id));
        return { ...now, emails: [...now.emails, ...next.filter((invitation) => !seen.has(invitation.id))], nextEmailCursor: body.nextEmailCursor ?? null };
      });
    } catch {
      addToast({ description: 'Couldn’t load more invitations. Try again.', variant: 'error' });
    } finally {
      setMoreInvitations('idle');
    }
  }

  async function cancelInvite(invitation: Invitation) {
    if (cancelling) return;
    setCancelling(invitation.id);
    try {
      const response = await authenticatedFetch(`/api/admin/universes/${id}/invitations/${invitation.id}`, { method: 'DELETE' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body.error === 'string' ? body.error : 'Couldn’t cancel the invite.');
      }
      // Taken off the list here, so more pages already loaded stay put
      setInvitations((now) => (now ? { ...now, list: now.list.filter((item) => item.id !== invitation.id), total: Math.max(0, now.total - 1) } : now));
    } catch (cause) {
      addToast({ description: cause instanceof Error ? cause.message : 'Couldn’t cancel the invite.', variant: 'error' });
    } finally {
      setCancelling(null);
    }
  }

  const rolesById = useMemo(() => (roles.status === 'ready' ? roles.value.byId : new Map<string, UniverseRole>()), [roles]);
  const universeName = basics.status === 'ready' ? basics.value.name : '';
  const filtered = query !== '' || worldId !== ANY || roleId !== ANY;
  const canInvite = me.status === 'ready' && (me.value.invite === 'all' || me.value.invite.length > 0);

  // The owner has everything whether or not they joined, so they come first (not under a role filter, or a search that misses them).
  const owner = page?.owner ?? null;
  const ownerShown =
    !!owner && roleId === ANY && (!query || [owner.name, owner.email].some((text) => text?.toLowerCase().includes(query.toLowerCase())));
  const rows: Member[] = useMemo(() => {
    if (!page) return [];
    // The server lists the highest roles first, newest within a rank; the owner is pinned above them
    const others = page.members.filter((member) => !member.isOwner);
    if (!ownerShown || !owner) return others;
    const joinedRow = page.members.find((member) => member.isOwner);
    const row: Member = joinedRow ?? { userId: owner.userId, name: owner.name, email: owner.email, joinedAt: owner.joinedAt ?? '', isOwner: true, woka: owner.woka, worlds: { allWorlds: true, worldIds: [] }, roles: [] };
    return [{ ...row, woka: row.woka ?? owner.woka }, ...others];
  }, [page, owner, ownerShown]);
  const total = page ? page.total + (owner && !owner.joined && ownerShown ? 1 : 0) : null;
  const remaining = page ? Math.max(0, (total ?? 0) - Math.min(rows.length, visible)) : 0;

  const ready = basics.status === 'ready' && roles.status === 'ready';

  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader
        icon={<Users aria-hidden="true" className="h-7 w-7 shrink-0" />}
        title="Members"
        context={
          <>
            {universeName && <InContext parts={[{ label: universeName, href: `/admin/universes/${id}`, kind: 'universe' }]} />}
            {total !== null && <span> · {total.toLocaleString()} {total === 1 ? 'person' : 'people'}</span>}
          </>
        }
        actions={
          // Side by side on a phone; the second wraps under the first only where the two don't fit (the in-game panel)
          <div className="flex flex-wrap gap-2">
            {canInvite && (
              <Button className="h-11 px-4" onClick={() => setInviting(true)}>
                <UserPlus aria-hidden="true" />
                Invite member
              </Button>
            )}
            <Button asChild variant="outline" className="h-11 px-4">
              <Link href={`/admin/universes/${id}/roles`}>
                <Shield aria-hidden="true" />
                Roles & permissions
              </Link>
            </Button>
          </div>
        }
      />

      <div className="grid min-w-0 gap-3">
        <SearchBox
          value={input}
          onChange={setInput}
          onSubmit={() => setQuery(input.trim())}
          onClear={() => {
            setInput('');
            setQuery('');
          }}
          showClear={query !== ''}
          label="Search members"
          placeholder="Search members"
        />
        <div className="flex flex-wrap gap-2">
          <FilterSelect label="World" value={worldId} onChange={setWorldId}>
            <SelectItem value={ANY} className="min-h-11">All worlds</SelectItem>
            {basics.status === 'ready' && basics.value.worlds.map((world) => (
              <SelectItem key={world.id} value={world.id} className="min-h-11">{world.name}</SelectItem>
            ))}
          </FilterSelect>
          <FilterSelect label="Role" value={roleId} onChange={setRoleId}>
            <SelectItem value={ANY} className="min-h-11">Any role</SelectItem>
            {roles.status === 'ready' && roles.value.list.filter((role) => role.key !== 'member' && role.key !== 'everyone').map((role) => (
              <SelectItem key={role.id} value={role.id} className="min-h-11">{role.name}</SelectItem>
            ))}
          </FilterSelect>
        </div>
      </div>

      {failed ? (
        <LoadError label="members" retry={() => setAttempt((value) => value + 1)} />
      ) : basics.status === 'error' || roles.status === 'error' ? (
        <LoadError
          label="this universe"
          retry={() => {
            if (basics.status === 'error') basics.retry();
            if (roles.status === 'error') roles.retry();
          }}
        />
      ) : !page || !ready ? (
        <LoadingRows label="members" rows={4} />
      ) : rows.length === 0 ? (
        filtered ? (
          <p className="text-sm text-muted-foreground" role="status">Nobody matches.</p>
        ) : (
          <EmptyCard kind="people" title="Nobody has joined yet." text="Invite people to give them a role." />
        )
      ) : (
        <div className="grid min-w-0 gap-0.5" data-testid="members">
          {rows.slice(0, visible).map((member) => {
            const name = member.name || member.email || 'Someone';
            const summary = summariseRoles(member as MemberRoles, rolesById, worldNames);
            return (
              <EntityRow
                key={member.userId}
                href={`/admin/universes/${id}/members/${member.userId}`}
                chevron
                kind="people"
                leading={<WokaAvatar layers={member.woka ?? []} name={name} size={44} tinted round />}
                title={name}
                context={<StatLine items={[member.name ? member.email : null, joinedIn(member.joinedAt)]} />}
                meta={<RoleSummaryPills summary={summary} />}
              />
            );
          })}
          {remaining > 0 && (
            <div>
              <Button variant="outline" className="h-11 px-5" disabled={more === 'busy'} onClick={showMore}>
                Show {remaining} more
              </Button>
            </div>
          )}
        </div>
      )}

      {invitations && (invitations.list.length > 0 || invitations.emails.length > 0 || invitations.nextCursor !== null) && (
        <section className="grid min-w-0 gap-2" aria-labelledby="pending-invitations">
          <SectionHeader id="pending-invitations" title="Pending invitations" count={invitations.total + invitations.emailTotal} />
          <div className="grid min-w-0 gap-0.5">
            <EmailInvitationRows universeId={id} invitations={invitations.emails} rolesById={rolesById} worldNames={worldNames} onChange={reloadAfterSending} />
            {invitations.nextEmailCursor && invitations.emailTotal > invitations.emails.length && (
              <div>
                <Button variant="outline" className="h-11 px-5" disabled={moreInvitations === 'busy'} onClick={showMoreEmails}>
                  Show {invitations.emailTotal - invitations.emails.length} more by email
                </Button>
              </div>
            )}
            {invitations.list.map((invitation) => {
              const name = invitation.name || 'Someone';
              const held = invitation.roleIds
                .filter((roleId) => rolesById.has(roleId))
                .sort((a, b) => (rolesById.get(b)?.position ?? 0) - (rolesById.get(a)?.position ?? 0))
                .map((roleId) => ({ roleId, ...invitation.worlds }));
              const summary = summariseRoles({ isOwner: false, worlds: invitation.worlds, roles: held }, rolesById, worldNames);
              return (
                <EntityRow
                  key={invitation.id}
                  href={`/admin/users/${invitation.userId}`}
                  chevron
                  kind="people"
                  leading={<WokaAvatar layers={invitation.woka ?? []} name={name} size={44} tinted round />}
                  title={name}
                  context={<StatLine items={[`Invited by ${invitation.invitedBy.name || 'someone'}`, dayWord(new Date(invitation.invitedAt))]} />}
                  meta={<RoleSummaryPills summary={summary} />}
                  trailing={
                    invitation.canCancel ? (
                      <Button variant="outline" className="h-11 px-4" disabled={cancelling === invitation.id} onClick={() => void cancelInvite(invitation)}>
                        Cancel invite
                      </Button>
                    ) : undefined
                  }
                />
              );
            })}
          </div>
          {invitations.nextCursor && invitations.total > invitations.list.length && (
            <div>
              <Button variant="outline" className="h-11 px-5" disabled={moreInvitations === 'busy'} onClick={showMoreInvitations}>
                Show {invitations.total - invitations.list.length} more
              </Button>
            </div>
          )}
        </section>
      )}

      <InviteSheet open={inviting} onOpenChange={setInviting} universeId={id} onSent={reloadAfterSending} />
    </div>
  );
}
