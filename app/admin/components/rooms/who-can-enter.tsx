'use client';

import { useEffect, useState } from 'react';
import { AudioLines } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PickChip, RolePill } from '@/components/ui/choice';
import { authenticatedFetch } from '@/lib/client-auth';
import { FormSheet } from '../form-sheet';
import { WokaAvatar } from '../profile-card';

export interface EntryRole {
  id: string;
  key: string;
  name: string;
  color: string;
}

/** The roles "Who can enter" offers this viewer, and how many saved roles are kept from their view. */
export function useEntryRoles(roomId: string, wanted: boolean) {
  const [entry, setEntry] = useState<{ roles: EntryRole[]; hidden: number } | null>(null);
  // The room the roles could not be loaded for: a later try that works clears it
  const [failedFor, setFailedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    authenticatedFetch(`/api/admin/rooms/${roomId}/entry`)
      .then(async (response) => {
        const body = response.ok ? await response.json() : null;
        if (cancelled) return;
        if (Array.isArray(body?.roles)) setEntry(body);
        setFailedFor(Array.isArray(body?.roles) ? null : roomId);
      })
      .catch(() => !cancelled && setFailedFor(roomId));
    return () => {
      cancelled = true;
    };
  }, [roomId, wanted]);
  return { entry, failed: failedFor === roomId };
}

/**
 * The roles a private room is open to. `saved` is what the room has; `chosen` is what the person has tapped since (null:
 * nothing yet, so the room's choice is left alone on save). No role chosen means Member: everyone who joined.
 */
export function WhoCanEnter({
  entry,
  saved,
  chosen,
  onChoose,
}: {
  entry: { roles: EntryRole[]; hidden: number };
  saved: string[];
  chosen: string[] | null;
  onChoose: (ids: string[]) => void;
}) {
  const { roles, hidden } = entry;
  const picked = (chosen ?? saved).filter((id) => roles.some((role) => role.id === id && role.key !== 'member'));
  const member = roles.find((role) => role.key === 'member');
  // A saved list can name only roles since deleted, or hidden from this viewer: that is not every member
  const everyMember =
    chosen !== null ? (chosen.length === 0 && hidden === 0) || (!!member && chosen.includes(member.id)) : saved.length === 0 && hidden === 0;
  const names = roles.filter((role) => picked.includes(role.id));
  const adminPicked = names.some((role) => role.key === 'admin');

  function toggle(role: EntryRole) {
    // Member is said out loud, so unticking the last role somebody can see never opens a room a hidden role keeps
    if (role.key === 'member') return onChoose([role.id]);
    const base = everyMember ? [] : picked;
    onChoose(base.includes(role.id) ? base.filter((id) => id !== role.id) : [...base, role.id]);
  }

  return (
    <div className="grid gap-3 pt-3">
      <h3 id="who-can-enter-roles" className="text-sm font-semibold">
        Roles
      </h3>
      <div role="group" aria-labelledby="who-can-enter-roles" className="flex flex-wrap gap-2">
        {roles.map((role) => (
          <PickChip
            key={role.id}
            color={role.color}
            picked={role.key === 'member' ? everyMember : !everyMember && picked.includes(role.id)}
            onClick={() => toggle(role)}
          >
            {role.name}
          </PickChip>
        ))}
      </div>
      <p className="text-sm text-muted-foreground">Member is everyone who joined.</p>
      <p className="rounded-2xl bg-foreground/[.05] px-3.5 py-3 text-sm leading-8" data-testid="who-can-enter-summary">
        {everyMember ? (
          'Open to everyone who joined this world, and the owner.'
        ) : (
          <>
            Open to{' '}
            {names.map((role) => (
              <RolePill key={role.id} name={role.name} color={role.color} className="ms-1 align-middle first-of-type:ms-0" />
            ))}
            {hidden > 0 && ` ${hidden} hidden ${hidden === 1 ? 'role' : 'roles'}`}
            {names.length + hidden > 0 ? (adminPicked ? ' and the owner.' : ', admins and the owner.') : 'admins and the owner.'}
          </>
        )}
      </p>
    </div>
  );
}

export interface LeavingPreview {
  leaving: { name: string; woka: string[]; role: { name: string; color: string } | null; inTalk?: boolean }[];
  /** People who must leave too but don't share where they are with this viewer. */
  unnamed: number;
  /** The room would be open to chosen roles only, not to every member. */
  restricted?: boolean;
  /** The game could not say who is inside. */
  unknown?: boolean;
}

/** Before saving: who is inside now and will have to leave. */
export function LeavingSheet({
  preview,
  roomName,
  roles,
  saving,
  onSave,
  onCancel,
}: {
  preview: LeavingPreview | null;
  roomName: string;
  /** The chosen roles the people leaving don't have. */
  roles: EntryRole[];
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
}) {
  const count = preview ? preview.leaving.length + preview.unnamed : 0;
  return (
    <FormSheet
      open={!!preview}
      onOpenChange={(open) => !open && !saving && onCancel()}
      title={preview?.unknown ? 'Couldn’t check who is inside' : `${count} ${count === 1 ? 'person' : 'people'} will leave ${roomName}`}
    >
      <p className="text-sm leading-7 text-muted-foreground">
        {preview?.unknown ? (
          `Anyone in ${roomName} who may no longer enter will leave it.`
        ) : !preview?.restricted ? (
          'They’re inside now and haven’t joined this world.'
        ) : roles.length === 0 ? (
          'They’re inside now, without a role that opens it.'
        ) : (
          <>
            They’re inside now, without{' '}
            {roles.map((role) => (
              <RolePill key={role.id} name={role.name} color={role.color} className="mx-0.5 align-middle" />
            ))}
          </>
        )}
      </p>
      <ul className="grid max-h-[40dvh] gap-2 overflow-y-auto" aria-label="People who will leave">
        {preview?.leaving.map((person, index) => (
          <li key={`${person.name}-${index}`} className="flex min-h-14 items-center gap-3 rounded-2xl border border-foreground/[.08] px-3 py-2">
            <WokaAvatar layers={person.woka} name={person.name} size={40} tinted round />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-base font-semibold">{person.name}</span>
              {person.inTalk && (
                <span className="flex items-center gap-1.5 text-sm text-amber-700 dark:text-amber-400">
                  <AudioLines className="size-3.5" aria-hidden />
                  In a talk now
                </span>
              )}
            </span>
            {person.role && <RolePill name={person.role.name} color={person.role.color} />}
          </li>
        ))}
      </ul>
      {!!preview?.unnamed && (
        <p className="text-sm text-muted-foreground">
          {preview.leaving.length > 0 ? 'And ' : ''}
          {preview.unnamed} who {preview.unnamed === 1 ? 'doesn’t' : 'don’t'} share where they are.
        </p>
      )}
      {!preview?.unknown && preview?.restricted && <p className="text-sm text-muted-foreground">To keep someone, give them the role first.</p>}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" className="h-11 px-5" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button className="h-11 px-5" onClick={onSave} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </FormSheet>
  );
}
