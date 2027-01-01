'use client';

import { useArabic } from '@/app/admin/hooks/use-arabic';

import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Mail, Search } from 'lucide-react';
import { authenticatedFetch } from '@/lib/client-auth';
import { timeAgo } from '@/lib/time-ago';
import Link from 'next/link';
import { dayWord, isAdministrator, pickableWorlds, summariseRoles, type AllowedWorlds, type Worlds } from '@/lib/member-roles';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { PickChip, Segmented } from '@/components/ui/choice';
import { useToast } from '@/components/ui/toast';
import { FormSheet } from './form-sheet';
import { WokaAvatar } from './profile-card';
import { RoleSummaryPills, useUniverseBasics, useUniverseRoles, useWorldNames, useJson } from './universe-people';

/** Someone the invite is for: picked from the lists, or handed in by the page that opened the sheet. */
export interface InvitePerson {
  userId: string;
  name: string;
  woka?: string[];
  /** A line under their name, such as "Your friend · in HQ Lobby yesterday". */
  note?: string | null;
  /** The line for each universe, when it differs by universe (a visit is in one universe). */
  notes?: Record<string, string | null>;
  /** Set when they are invited at an address instead of by account (no userId then). */
  email?: string;
}

/** A whole address typed into the search: offered an invitation by email. */
const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function MailCircle() {
  return (
    <span aria-hidden="true" className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-foreground/[.08]">
      <Mail className="h-5 w-5" />
    </span>
  );
}

/** An invitation still waiting for an answer: who sent it, when, and what it would give. */
export interface SentInvitation {
  id: string;
  at: string;
  by: { name: string | null; you: boolean };
  roleIds: string[];
  worlds: Worlds;
}

/** A universe the person could be given membership in, and where they stand in it. */
export interface UniverseChoice {
  id: string;
  name: string;
  status?: 'member' | 'invited';
  invitation?: SentInvitation | null;
}

/** The universe the sheet opens on: the one you are in, else the first of the list (already in the order the sheet shows). */
export function firstUniverse(choices: UniverseChoice[], currentId: string | null): string {
  return (choices.find((choice) => choice.id === currentId) ?? choices[0]).id;
}

interface Candidate extends InvitePerson {
  friend?: boolean;
  at?: string | null;
  room?: { id: string; name: string } | null;
  world?: { id: string; name: string } | null;
  lastVisitedAt?: string | null;
}

function visitorNote(visit: Candidate): string {
  const where = [visit.world?.name, visit.room?.name].filter(Boolean).join(' ');
  const when = visit.at ? dayWord(new Date(visit.at)) : '';
  const place = where ? `in ${where}` : '';
  const spoken = when === 'today' || when === 'yesterday' ? when : when ? `on ${when}` : '';
  const line = [visit.friend ? 'Your friend' : null, [place, spoken].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || 'Visited this week';
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** The line under someone's name from what is known: your friend, and their last visit. Nothing when there is nothing to say. */
export function personNote(known: { friend?: boolean; visit?: { at: string; room?: { name: string } | null; world?: { name: string } | null } | null }): string | null {
  if (!known.friend && !known.visit) return null;
  return visitorNote({ userId: '', name: '', friend: known.friend, at: known.visit?.at, room: known.visit?.room as Candidate['room'], world: known.visit?.world as Candidate['world'] });
}

function PersonRow({ person, note, onPick }: { person: Candidate; note: string; onPick: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onPick}
        className="flex min-h-14 w-full items-center gap-3 rounded-2xl px-1 py-1.5 text-start transition-colors hover:bg-foreground/[.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <WokaAvatar layers={person.woka ?? []} name={person.name} size={40} tinted round />
        <span className="min-w-0 flex-1">
          <strong className="block truncate text-[15px] font-bold">{person.name}</strong>
          <span className="block truncate text-[13px] text-muted-foreground">{note}</span>
        </span>
        <ChevronRight aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-1" aria-label={title}>
      <h3 className="text-[13px] font-bold text-muted-foreground">{title}</h3>
      <ul className="grid gap-0.5">{children}</ul>
    </section>
  );
}

/**
 * Inviting someone to a universe, in two steps: pick the person (people who visited this week, your friends, or a name
 * search), then the roles on top of Member and where they work. A page that already knows the person opens it on step
 * two. There is no Member tick: everyone who joins is a Member.
 */
export default function InviteSheet({ open, onOpenChange, universeId, universes, person: given, worldId, onSent, giving }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  universeId: string;
  /** More than one universe the person could be invited to: step two offers them. */
  universes?: UniverseChoice[];
  /** Skips step one. */
  person?: InvitePerson | null;
  /** A world to start with in "Some worlds" (a visitor's room's world). */
  worldId?: string | null;
  onSent?: () => void;
  /** Opened from their profile's Give membership: the title says the same. */
  giving?: boolean;
}) {
  const { addToast } = useToast();
  const ar = useArabic();
  const [chosenUniverse, setChosenUniverse] = useState(universeId);
  const [picked, setPicked] = useState<InvitePerson | null>(null);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [all, setAll] = useState<boolean | null>(null);
  const [worldIds, setWorldIds] = useState<string[]>(worldId ? [worldId] : []);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  // Each open starts clean: a cancelled invite doesn't come back.
  useEffect(() => {
    if (!open) return;
    setChosenUniverse(universeId);
    setPicked(given ?? null);
    setQuery('');
    setSearched('');
    setRoleIds([]);
    setAll(worldId ? false : null);
    setWorldIds(worldId ? [worldId] : []);
    setMessage('');
    setError(null);
    setSending(false);
    setCancelling(false);
    // Only an opening starts over; the same page re-rendering must not wipe what was typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The name search waits for a pause in typing.
  useEffect(() => {
    const timer = setTimeout(() => setSearched(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const base = `/api/admin/universes/${encodeURIComponent(chosenUniverse)}`;
  const basics = useUniverseBasics(open ? chosenUniverse : null);
  const roles = useUniverseRoles(open ? chosenUniverse : null);
  const [me] = useJson<{ highest: number | null; full: boolean; give: AllowedWorlds; invite: AllowedWorlds }>(
    open ? `${base}/me` : null,
    (body) => ({ highest: body.highestPosition ?? null, full: !!body.full, give: body.giveWorlds ?? [], invite: body.inviteWorlds ?? [] }),
  );
  // An address is never sent to the name search: it would only end up in the server's logs
  const address = EMAIL_ADDRESS.test(searched) ? searched.toLowerCase() : null;
  const [people, retryPeople] = useJson<{ visitors: Candidate[]; friends: Candidate[]; results: Candidate[]; byEmail: { expiryDays: number } | null }>(
    open && !picked ? `${base}/invite-candidates?q=${encodeURIComponent(address ? '' : searched)}` : null,
    (body) => ({ visitors: body.visitors ?? [], friends: body.friends ?? [], results: body.results ?? [], byEmail: body.byEmail ?? null }),
  );
  // Kept from step one: how long an emailed invitation lasts, or null when addresses can't be invited
  const [byEmail, setByEmail] = useState<{ expiryDays: number } | null>(null);
  useEffect(() => {
    if (people.status === 'ready') setByEmail(people.value.byEmail);
  }, [people]);

  const chosen = universes?.find((universe) => universe.id === chosenUniverse);
  const chosenStatus = chosen?.status;
  const worldNames = useWorldNames(basics);
  const [membership] = useJson<{ joinedAt: string; isOwner: boolean; worlds: Worlds; roles: { roleId: string; allWorlds: boolean; worldIds: string[] }[]; canGive: boolean; canRemove: boolean }>(
    open && picked && chosenStatus === 'member' ? `${base}/members/${encodeURIComponent(picked.userId)}` : null,
    (body) => ({ joinedAt: body.member.joinedAt, isOwner: !!body.member.isOwner, worlds: body.member.worlds, roles: body.member.roles ?? [], canGive: (body.can?.giveRoleIds ?? []).length > 0, canRemove: !!body.can?.remove }),
  );

  const universeName = basics.status === 'ready' ? basics.value.name : 'this universe';
  const universeWorlds = useMemo(() => (basics.status === 'ready' ? basics.value.worlds : []), [basics]);

  const givable = useMemo(() => {
    if (roles.status !== 'ready' || me.status !== 'ready') return { builtIn: [], custom: [] };
    const canGive = me.value.give === 'all' || me.value.give.length > 0;
    const list = roles.value.list.filter(
      (role) => canGive && role.key !== 'member' && role.key !== 'everyone' && (me.value.full || (me.value.highest !== null && role.position < me.value.highest)),
    );
    return { builtIn: list.filter((role) => role.builtIn), custom: list.filter((role) => !role.builtIn) };
  }, [roles, me]);

  const allowed = useMemo(() => {
    if (me.status !== 'ready') return { all: false, ids: [] as string[] };
    const limits: AllowedWorlds[] = [me.value.invite, ...(roleIds.length > 0 ? [me.value.give] : [])];
    return pickableWorlds(universeWorlds.map((world) => world.id), ...limits);
  }, [me, roleIds, universeWorlds]);

  // Administrator works in every world and can't be limited: picking it picks "All worlds", and it can't be picked
  // by someone who may not invite and give roles in every world.
  const adminIds = useMemo(() => (roles.status === 'ready' ? roles.value.list.filter((role) => isAdministrator(role.permissions)).map((role) => role.id) : []), [roles]);
  const adminPicked = roleIds.some((id) => adminIds.includes(id));
  const adminReach = me.status === 'ready' && pickableWorlds(universeWorlds.map((world) => world.id), me.value.invite, me.value.give).all;

  // What is picked, kept inside what is allowed: with nothing chosen yet, every world when that is allowed.
  const everyWorld = adminPicked || (all ?? allowed.all);
  const shownAll = everyWorld && allowed.all;
  const chosenWorlds = worldIds.filter((id) => allowed.ids.includes(id));
  const note = picked ? (picked.notes ? (picked.notes[chosenUniverse] ?? null) : (picked.note ?? null)) : null;
  const ready = !!picked && !sending && me.status === 'ready' && (shownAll || chosenWorlds.length > 0);

  function pick(candidate: Candidate, note: string) {
    setPicked({ userId: candidate.userId, name: candidate.name, woka: candidate.woka, note });
    setError(null);
  }

  async function send() {
    if (!picked || !ready) return;
    setSending(true);
    setError(null);
    try {
      const response = await authenticatedFetch(`${base}/${picked.email ? 'email-invitations' : 'invitations'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(picked.email ? { email: picked.email } : { userId: picked.userId }),
          roleIds,
          worlds: shownAll ? { allWorlds: true, worldIds: [] } : { allWorlds: false, worldIds: chosenWorlds },
          message: message.trim() || undefined,
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body.error === 'string' ? body.error : (ar ? 'تعذّر إرسال الدعوة. حاول مرة أخرى.' : 'Couldn’t send the invite. Try again.'));
      }
      addToast({ description: (ar ? `أُرسلت دعوة إلى ${picked.name}.` : `Invitation sent to ${picked.name}.`), variant: 'success' });
      onOpenChange(false);
      onSent?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (ar ? 'تعذّر إرسال الدعوة. حاول مرة أخرى.' : 'Couldn’t send the invite. Try again.'));
      setSending(false);
    }
  }

  const first = picked?.name.trim().split(/\s+/)[0] ?? '';
  // What the sheet is about follows where they stand: the button on the card said the same
  const givingTitle = chosenStatus === 'invited' ? `${first}’s invitation` : chosenStatus === 'member' ? (membership.status === 'ready' && !membership.value.canGive ? `${first}’s membership` : `${first}’s roles`) : `Give ${first} membership`;
  const title = picked ? (giving ? givingTitle : (ar ? `دعوة ${picked.email ?? first} إلى ${universeName}` : `Invite ${picked.email ?? first} to ${universeName}`)) : (ar ? `دعوة إلى ${universeName}` : `Invite to ${universeName}`);

  async function cancelInvite(invitation: SentInvitation) {
    setCancelling(true);
    setError(null);
    try {
      const response = await authenticatedFetch(`${base}/invitations/${invitation.id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error();
      addToast({ description: `Invitation to ${picked?.name ?? 'them'} cancelled.`, variant: 'success' });
      onOpenChange(false);
      onSent?.();
    } catch {
      setError('Couldn’t cancel the invitation. Try again.');
      setCancelling(false);
    }
  }
  const toggleRole = (id: string) => {
    setRoleIds((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
    if (adminIds.includes(id)) setAll(null);
  };
  const everyWorldOnly = (id: string) => adminIds.includes(id) && !adminReach && !roleIds.includes(id);
  const toggleWorld = (id: string) => setWorldIds((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
  const hasRoles = givable.builtIn.length + givable.custom.length > 0;

  return (
    <FormSheet arabic={ar} open={open} onOpenChange={onOpenChange} title={title}>
      {!picked ? (
        <>
          <label className="flex min-h-14 items-center gap-3 rounded-2xl border border-foreground/15 bg-background px-4 text-muted-foreground focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0" />
            <span className="sr-only">{byEmail ? (ar ? 'البحث بالاسم أو البريد الإلكتروني' : 'Search by name or email address') : (ar ? 'البحث بالاسم' : 'Search by name')}</span>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={byEmail ? (ar ? 'الاسم أو البريد الإلكتروني' : 'Name or email address') : (ar ? 'البحث بالاسم' : 'Search by name')}
              className="h-12 min-w-0 flex-1 bg-transparent text-base text-foreground outline-none [&::-webkit-search-cancel-button]:hidden"
            />
          </label>
          {people.status === 'loading' && <div role="status" aria-label="Loading people" className="orbit-skeleton h-24 rounded-2xl" />}
          {people.status === 'error' && (
            <p role="alert" className="text-sm text-muted-foreground">
              We couldn’t load people. <button type="button" className="font-semibold underline" onClick={retryPeople}>Try again</button>
            </p>
          )}
          {people.status === 'ready' && (
            <div className="grid max-h-[46dvh] gap-4 overflow-y-auto">
              {address && people.value.byEmail ? (
                <ul className="grid">
                  <li>
                    <button
                      type="button"
                      data-testid="invite-by-email" dir={ar ? 'rtl' : 'ltr'}
                      onClick={() => {
                        setPicked({ userId: '', name: address, email: address });
                        setError(null);
                      }}
                      className="flex min-h-14 w-full items-center gap-3 rounded-2xl px-1 py-1.5 text-start transition-colors hover:bg-foreground/[.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <MailCircle />
                      <strong className="min-w-0 flex-1 break-all text-[15px] font-bold">{ar ? `دعوة ${address} بالبريد الإلكتروني` : `Invite ${address} by email`}</strong>
                      <ChevronRight aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
                    </button>
                  </li>
                </ul>
              ) : searched.length >= 2 ? (
                <Group title={`People named “${searched}”`}>
                  {people.value.results.map((result) => (
                    <PersonRow
                      key={result.userId}
                      person={result}
                      note={[result.friend ? 'Your friend' : null, result.lastVisitedAt ? `Visited ${universeName} ${timeAgo(new Date(result.lastVisitedAt))}` : `Hasn’t visited ${universeName} yet`].filter(Boolean).join(' · ')}
                      onPick={() => pick(result, result.friend ? 'Your friend' : '')}
                    />
                  ))}
                  {people.value.results.length === 0 && <li className="py-2 text-sm text-muted-foreground" role="status">Nobody to invite is named that.</li>}
                </Group>
              ) : (
                <>
                  {people.value.visitors.length > 0 && (
                    <Group title={`Visited ${universeName} this week`}>
                      {people.value.visitors.map((visitor) => (
                        <PersonRow key={visitor.userId} person={visitor} note={visitorNote(visitor)} onPick={() => pick(visitor, visitorNote(visitor))} />
                      ))}
                    </Group>
                  )}
                  {people.value.friends.length > 0 && (
                    <Group title="Your friends">
                      {people.value.friends.map((friend) => {
                        const note = friend.lastVisitedAt ? `Visited ${universeName} ${timeAgo(new Date(friend.lastVisitedAt))}` : `Hasn’t visited ${universeName} yet`;
                        return <PersonRow key={friend.userId} person={friend} note={note} onPick={() => pick(friend, note)} />;
                      })}
                    </Group>
                  )}
                  {people.value.visitors.length === 0 && people.value.friends.length === 0 && (
                    <p className="text-sm text-muted-foreground" role="status">
                      Nobody visited this week, and none of your friends are left to invite. Search by name to find someone.
                    </p>
                  )}
                </>
              )}
            </div>
          )}
          <p className="text-sm text-muted-foreground">
            {byEmail
              ? (ar ? `يمكنك دعوة أي شخص بالاسم أو البريد الإلكتروني حتى دون حساب. لا يظهر الأعضاء الحاليون في ${universeName} هنا.` : `Invite anyone by name or email address. They don’t need an account yet. Members already in ${universeName} aren’t listed.`)
              : `Anyone with an account can be invited, no email needed. Guests appear once they sign up. Members already in ${universeName} aren’t listed.`}
          </p>
          <div className="flex justify-end">
            <Button variant="outline" className="h-11 px-5" onClick={() => onOpenChange(false)}>
              {ar ? 'إلغاء' : 'Cancel'}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center gap-3 rounded-2xl border border-foreground/[.12] p-3">
            {picked.email ? <MailCircle /> : <WokaAvatar layers={picked.woka ?? []} name={picked.name} size={40} tinted round />}
            <span className="min-w-0 flex-1">
              <strong className="block truncate text-[15px] font-bold">{picked.name}</strong>
              {picked.email && <span className="block text-[13px] text-muted-foreground">{ar ? 'عبر البريد الإلكتروني' : 'By email'}</span>}
              {note && <span className="block text-[13px] text-muted-foreground">{note}</span>}
            </span>
            {!given && (
              <Button variant="outline" className="h-11 px-4" onClick={() => setPicked(null)}>
                Change
              </Button>
            )}
          </div>

          {universes && universes.length > 0 && (
            <div className="grid gap-2" role="group" aria-label="Universe">
              <span className="text-[13px] font-semibold text-muted-foreground">Universe</span>
              <div className="flex flex-wrap gap-2">
                {universes.map((universe) => (
                  <PickChip key={universe.id} picked={chosenUniverse === universe.id} onClick={() => { setChosenUniverse(universe.id); setRoleIds([]); setAll(null); setWorldIds([]); setError(null); }}>
                    {universe.name}
                    {universe.status && <span className="font-normal text-muted-foreground">{universe.status === 'member' ? 'Member' : 'Invited'}</span>}
                  </PickChip>
                ))}
              </div>
            </div>
          )}

          {chosenStatus === 'invited' && chosen && (
            <section className="grid gap-3 rounded-2xl border border-foreground/[.12] p-4" aria-label="Invitation" data-testid="sheet-invited">
              <div className="grid gap-1">
                <strong className="text-[15px] font-bold">Invited, waiting for {first}</strong>
                <span className="text-sm text-muted-foreground">
                  {chosen.invitation
                    ? `Sent by ${chosen.invitation.by.you ? 'you' : chosen.invitation.by.name || 'someone'} ${timeAgo(new Date(chosen.invitation.at))}. They join ${universeName} once they accept.`
                    : `They join ${universeName} once they accept.`}
                </span>
              </div>
              {chosen.invitation && roles.status === 'ready' && (
                <RoleSummaryPills
                  summary={summariseRoles(
                    { isOwner: false, worlds: chosen.invitation.worlds, roles: chosen.invitation.roleIds.filter((roleId) => roles.value.byId.has(roleId)).map((roleId) => ({ roleId, ...chosen.invitation!.worlds })) },
                    roles.value.byId,
                    worldNames,
                  )}
                />
              )}
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <div className="flex justify-end gap-2">
                <Button variant="outline" className="h-11 px-5" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
                {chosen.invitation && (
                  <Button variant="outline" className="h-11 px-5" disabled={cancelling} onClick={() => void cancelInvite(chosen.invitation!)}>
                    {cancelling ? 'Cancelling…' : 'Cancel invite'}
                  </Button>
                )}
              </div>
            </section>
          )}

          {chosenStatus === 'member' && (
            <section className="grid gap-3 rounded-2xl border border-foreground/[.12] p-4" aria-label="Membership" data-testid="sheet-member">
              <div className="grid gap-1">
                <strong className="text-[15px] font-bold">{first} is a member of {universeName}</strong>
                {membership.status === 'ready' && <span className="text-sm text-muted-foreground">Joined {dayWord(new Date(membership.value.joinedAt))}</span>}
              </div>
              {membership.status === 'ready' && roles.status === 'ready' && (
                <RoleSummaryPills summary={summariseRoles(membership.value, roles.value.byId, worldNames)} />
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" className="h-11 px-5" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
                {membership.status === 'ready' && (membership.value.canGive || membership.value.canRemove) && (
                  <Button asChild variant={membership.value.canGive ? 'default' : 'outline'} className="h-11 px-5">
                    <Link href={`/admin/universes/${encodeURIComponent(chosenUniverse)}/members/${encodeURIComponent(picked.userId)}`}>{membership.value.canGive ? 'Change roles' : 'Remove from universe'}</Link>
                  </Button>
                )}
              </div>
            </section>
          )}

          {!chosenStatus && (
            <>
          <section className="grid gap-2" aria-labelledby="invite-roles">
            <h3 id="invite-roles" className="text-[15px] font-bold">{ar ? 'الأدوار' : 'Roles'}</h3>
            <p className="text-sm text-muted-foreground">
              {hasRoles ? (ar ? 'كل من ينضم يصبح عضوًا. يمكنك اختيار أدوار إضافية تُجمع صلاحياتها.' : 'Everyone who joins is a Member. Pick more roles if you want; they add up.') : (ar ? 'كل من ينضم يصبح عضوًا.' : 'Everyone who joins is a Member.')}
            </p>
            {givable.builtIn.length > 0 && (
              <div className="grid gap-2" role="group" aria-label="Built in">
                <span className="text-[13px] font-semibold text-muted-foreground">{ar ? 'الأساسية' : 'Built in'}</span>
                <div className="flex flex-wrap gap-2">
                  {givable.builtIn.map((role) => (
                    <PickChip key={role.id} picked={roleIds.includes(role.id)} color={role.color} disabled={everyWorldOnly(role.id)} onClick={() => toggleRole(role.id)}>
                      {role.name}
                    </PickChip>
                  ))}
                </div>
              </div>
            )}
            {givable.custom.length > 0 && (
              <div className="grid gap-2" role="group" aria-label="Your roles">
                <span className="text-[13px] font-semibold text-muted-foreground">{ar ? 'أدوارك' : 'Your roles'}</span>
                <div className="flex flex-wrap gap-2">
                  {givable.custom.map((role) => (
                    <PickChip key={role.id} picked={roleIds.includes(role.id)} color={role.color} disabled={everyWorldOnly(role.id)} onClick={() => toggleRole(role.id)}>
                      {role.name}
                    </PickChip>
                  ))}
                </div>
              </div>
            )}
            {(adminPicked || [...givable.builtIn, ...givable.custom].some((role) => everyWorldOnly(role.id))) && (
              <p className="text-[13px] text-muted-foreground">{ar ? 'تسري صلاحيات المسؤول في كل عالم' : 'Administrator works in every world'}</p>
            )}
          </section>

          <section className="grid gap-2" aria-labelledby="invite-where">
            <h3 id="invite-where" className="text-[15px] font-bold">{ar ? 'نطاق الصلاحيات' : 'Works in'}</h3>
            <Segmented
              aria-labelledby="invite-where"
              value={shownAll ? 'all' : 'some'}
              onChange={(value) => setAll(value === 'all')}
              options={[
                { value: 'all', label: (ar ? 'كل العوالم' : 'All worlds'), disabled: !allowed.all },
                { value: 'some', label: (ar ? 'بعض العوالم' : 'Some worlds'), disabled: adminPicked },
              ]}
              className="justify-self-start"
            />
            {!shownAll && (
              <div className="flex flex-wrap gap-2" role="group" aria-label="Worlds">
                {universeWorlds.filter((world) => allowed.ids.includes(world.id)).map((world) => (
                  <PickChip key={world.id} picked={chosenWorlds.includes(world.id)} onClick={() => toggleWorld(world.id)}>
                    {world.name}
                  </PickChip>
                ))}
                {allowed.ids.length === 0 && me.status === 'ready' && <p className="text-sm text-muted-foreground">{ar ? 'يتطلب صلاحية دعوة الأشخاص وإزالتهم في عالم.' : 'Needs Invite and remove people in a world.'}</p>}
              </div>
            )}
          </section>

          <label className="grid gap-1.5">
            <span className="text-[15px] font-bold">{ar ? 'الرسالة ' : 'Message '}<span className="font-normal text-muted-foreground">{ar ? '· اختياري' : '· optional'}</span></span>
            <Textarea
              rows={1}
              value={message}
              maxLength={500}
              onChange={(event) => setMessage(event.target.value)}
              placeholder={ar ? 'اكتب سبب دعوتك' : 'Say why you’re inviting them'}
              className="rounded-2xl"
            />
          </label>
          <p className="text-sm text-muted-foreground">
            {picked.email
              ? (ar ? `ستصله رسالة بالبريد الإلكتروني وينضم إلى ${universeName} بعد تسجيل الدخول بهذا العنوان وقبول الدعوة.${byEmail ? ` مدة صلاحية الدعوة بالأيام: ${byEmail.expiryDays}.` : ""}` : `They get an email, and join ${universeName} once they sign in with this address and accept.${byEmail ? ` It expires in ${byEmail.expiryDays} days.` : ''}`)
              : `They get it in Orbit and in the game, and join ${universeName} once they accept.`}
          </p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" className="h-11 px-5" onClick={() => onOpenChange(false)}>
              {ar ? 'إلغاء' : 'Cancel'}
            </Button>
            <Button className="h-11 px-5" disabled={!ready} onClick={send}>
              {sending ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : (ar ? 'إرسال الدعوة' : 'Send invite')}
            </Button>
          </div>
            </>
          )}
        </>
      )}
    </FormSheet>
  );
}
