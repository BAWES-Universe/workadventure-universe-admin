'use client';

/*
 * House rules of a universe, world or room: the button on its page and the screen it opens. Only the place's admins get
 * the rules from Orbit, so whether that read succeeds is what shows the button (who that is differs by level).
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Check, Lock, ShieldCheck } from 'lucide-react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadingRows, PageHeader, SettingSwitch, Settings } from '@/app/admin/components/ds';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/client-auth';
import { cn } from '@/lib/utils';
import type { HouseRules, HouseRulesChange, PlaceLevel } from '@/lib/house-rules';
import { ruleSource } from '@/lib/house-rules-levels';
import { houseRulesWords } from '@/lib/house-rules-words';

interface Answer {
  name: string;
  rules: HouseRules;
  above: { level: PlaceLevel; id: string; name: string; rules: HouseRules }[];
}

const PATHS: Record<PlaceLevel, string> = { universe: 'universes', world: 'worlds', room: 'rooms' };
const apiOf = (level: PlaceLevel, id: string) => `/api/admin/${PATHS[level]}/${id}/house-rules`;
export const houseRulesPage = (level: PlaceLevel, id: string) => `/admin/${PATHS[level]}/${id}/house-rules`;

/** Whether this person may set the place's rules. */
export function useMaySetHouseRules(level: PlaceLevel, id: string): boolean {
  const [allowed, setAllowed] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    authenticatedFetch(apiOf(level, id))
      .then((response) => {
        if (!cancelled) setAllowed(response.ok ? id : null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [level, id]);
  return allowed === id;
}

export function HouseRulesButton({ level, id }: { level: PlaceLevel; id: string }) {
  return (
    <Button variant="outline" asChild>
      <Link href={houseRulesPage(level, id)}>
        <ShieldCheck aria-hidden="true" />
        House rules
      </Link>
    </Button>
  );
}

const listen = (changed: () => void) => {
  window.addEventListener('languagechange', changed);
  return () => window.removeEventListener('languagechange', changed);
};

type Option = 'none' | 'members' | 'off';

interface Choice {
  value: Option;
  label: string;
  note: string;
  checked: boolean;
  locked: boolean;
}

function Choices({ name, title, choices, pick, busy }: { name: string; title: string; choices: Choice[]; pick: (value: Option) => void; busy: boolean }) {
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="mb-2 p-0 text-lg font-bold">{title}</legend>
      <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
        {choices.map((choice) => (
          <label
            key={choice.value}
            className={cn(
              'relative flex min-h-16 items-center gap-3 px-4 py-3 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring',
              choice.locked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
              choice.checked && 'bg-primary/10',
            )}
          >
            <input
              type="radio"
              name={name}
              value={choice.value}
              className="sr-only"
              checked={choice.checked}
              disabled={choice.locked || busy}
              // A click also reaches the choice already marked, which a change never does.
              onClick={() => pick(choice.value)}
              onChange={() => {}}
            />
            <span
              aria-hidden="true"
              className={cn(
                'grid h-7 w-7 shrink-0 place-items-center rounded-full border border-foreground/25',
                choice.checked && 'border-foreground bg-foreground text-background',
              )}
            >
              {choice.checked ? <Check size={16} /> : choice.locked ? <Lock size={13} /> : null}
            </span>
            <span className="grid min-w-0 gap-0.5">
              <strong className="text-sm font-semibold">{choice.label}</strong>
              <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{choice.note}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function HouseRulesScreen({ level }: { level: PlaceLevel }) {
  const id = useParams().id as string;
  const replace = useReplacePage();
  const ar = useSyncExternalStore(listen, () => navigator.language.startsWith('ar'), () => false);
  const words = houseRulesWords[ar ? 'ar' : 'en'];
  const [data, setData] = useState<Answer | null>(null);
  /** This place's own rules as the screen has them, saved or not. */
  const [draft, setDraft] = useState<HouseRules>({});
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<'saved' | 'saveFailed' | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const response = await authenticatedFetch(apiOf(level, id), { cache: 'no-store' });
      // Not theirs to set, or not there: back to the place's page.
      if (response.status === 403 || response.status === 404) return replace(`/admin/${PATHS[level]}/${id}`);
      if (!response.ok) throw new Error('house rules');
      const answer: Answer = await response.json();
      setData(answer);
      setDraft(answer.rules);
    } catch {
      setFailed(true);
    }
  }, [level, id, replace]);

  useEffect(() => {
    void load();
  }, [load]);

  function change(next: HouseRules) {
    setDraft(next);
    setResult(null);
  }

  async function save() {
    if (!data) return;
    // Only what was changed here is sent, so a change someone else saved meanwhile stays.
    const body: HouseRulesChange = {};
    if (draft.rings !== data.rules.rings) body.rings = draft.rings ?? null;
    if (draft.friendRequests !== data.rules.friendRequests) body.friendRequests = draft.friendRequests ?? null;
    if (draft.findByName !== data.rules.findByName) body.findByName = draft.findByName ?? null;
    if (draft.hideRoomName !== data.rules.hideRoomName) body.hideRoomName = draft.hideRoomName === true;
    if (Object.keys(body).length === 0) return;
    setSaving(true);
    setResult(null);
    try {
      const response = await authenticatedFetch(apiOf(level, id), { method: 'PATCH', body: JSON.stringify(body) });
      if (!response.ok) throw new Error('house rules');
      const answer: Answer = await response.json();
      setData(answer);
      setDraft(answer.rules);
      setResult('saved');
    } catch {
      setResult('saveFailed');
    } finally {
      setSaving(false);
    }
  }

  function screen(place: Answer) {
    // Whose members a `members` rule of this place lets through: the universe's, else its world's.
    const world = level === 'room' ? (place.above.find((one) => one.level === 'world')?.name ?? '') : place.name;

    const choices = (kind: 'rings' | 'friendRequests'): { choices: Choice[]; pick: (value: Option) => void } => {
      const source = ruleSource(kind, place.above);
      const above = source?.rules[kind];
      const value = draft[kind];
      const selected: Option = value === 'off' || above === 'off' ? 'off' : (value ?? above ?? 'none');
      // Over a world or a room, the universe's `members` is wider than their own: they can still narrow it.
      const narrows = above === 'members' && source?.level === 'universe' && level !== 'universe';
      const note = (option: Option, own: string) => {
        if (!source || selected !== option || above !== option) return own;
        if (!narrows) return words.setBy(source.name);
        return value ? own : words.setByTapFor(source.name, world);
      };
      const invites = kind === 'rings';
      const locked = (option: Option) => (option === 'none' ? !!above : option === 'members' ? above === 'off' : false);
      const choice = (option: Option, label: string, own: string): Choice => ({
        value: option,
        label,
        note: source && locked(option) ? words.stricter(source.name) : note(option, own),
        checked: selected === option,
        locked: locked(option),
      });
      return {
        choices: [
          choice('none', words.decides, words.decidesNote),
          choice('members', words.members, (invites ? words.invitesMembers : words.requestsMembers)(world)),
          choice('off', invites ? words.noInvites : words.nobody, invites ? words.noInvitesNote[level] : words.nobodyNote),
        ],
        pick: (option) => {
          if (option === selected && !(narrows && option === 'members')) return;
          let next = option === 'none' ? undefined : option;
          // Picking what already holds from above adds nothing of this place's own.
          if (next === above && !narrows) next = undefined;
          if (narrows && option === 'members' && selected === 'members' && value === 'members') next = undefined;
          change({ ...draft, [kind]: next });
        },
      };
    };

    const invites = choices('rings');
    const requests = choices('friendRequests');
    const searchSource = ruleSource('findByName', place.above);
    const nameSource = ruleSource('hideRoomName', place.above);

    return (
      <>
        {/* Nothing can be changed while a save is out: its answer replaces what the screen holds */}
        <Choices name="invites" title={words.invites} choices={invites.choices} pick={invites.pick} busy={saving} />
        <Choices name="friend-requests" title={words.friendRequests} choices={requests.choices} pick={requests.pick} busy={saving} />
        <div className="grid min-w-0 gap-2">
          <h2 className="text-lg font-bold">{words.privacy}</h2>
          <Settings label={words.privacy}>
            <SettingSwitch
              id="house-rules-find-by-name"
              label={words.findByName}
              hint={searchSource ? words.setBy(searchSource.name) : words.findByNameNote}
              checked={!!searchSource || draft.findByName === 'off'}
              disabled={!!searchSource || saving}
              onChange={(on) => change({ ...draft, findByName: on ? 'off' : undefined })}
            />
            <SettingSwitch
              id="house-rules-hide-room-name"
              label={words.hideRoomName[level]}
              hint={nameSource ? words.setBy(nameSource.name) : words.hideRoomNameNote(level, place.name, world)}
              checked={!!nameSource || !!draft.hideRoomName}
              disabled={!!nameSource || saving}
              onChange={(on) => change({ ...draft, hideRoomName: on ? true : undefined })}
            />
          </Settings>
        </div>
        <p className="text-sm text-muted-foreground">{words.footer}</p>
        <p role="status" className={cn('text-sm font-semibold empty:hidden', result === 'saveFailed' && 'text-destructive')}>
          {result && words[result]}
        </p>
        <Button className="h-12 w-full rounded-full text-base" onClick={save} disabled={saving}>
          {words.save}
        </Button>
      </>
    );
  }

  return (
    <section lang={ar ? 'ar' : 'en'} dir={ar ? 'rtl' : 'ltr'} className="mx-auto grid w-full min-w-0 max-w-xl gap-6">
      <PageHeader
        kind={level}
        title={words.title}
        context={data ? <span className="text-sm text-muted-foreground">{words.forEveryone(level, data.name)}</span> : undefined}
      />
      {failed ? (
        <div role="alert" className="grid justify-items-start gap-2">
          <p>{words.loadFailed}</p>
          <Button variant="outline" onClick={() => void load()}>
            {words.retry}
          </Button>
        </div>
      ) : data ? (
        screen(data)
      ) : (
        <LoadingRows label={words.loading} rows={3} />
      )}
    </section>
  );
}
