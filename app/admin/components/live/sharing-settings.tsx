'use client';

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { authenticatedFetch } from '@/lib/client-auth';
import {
  NAME_ON_PAGES_KEY,
  SHARE_PASSPORT_KEY,
  SHARE_ROOM_KEY,
  SHARING_KEYS,
  shareRoomFromRows,
  sharePassportFromRows,
  type Audience,
} from '@/lib/people-settings';
import styles from '../../sharing/sharing.module.css';

const LABEL: Record<Audience, string> = { everyone: 'Everyone', friends: 'Friends', nobody: 'No one' };
const CHOICES: Audience[] = ['everyone', 'friends', 'nobody'];

type Choices = { room: Audience; passport: Audience; name: boolean };

const KEY: Record<keyof Choices, string> = { room: SHARE_ROOM_KEY, passport: SHARE_PASSPORT_KEY, name: NAME_ON_PAGES_KEY };

/** `set` with `field` in it or not, as a new set. */
function marked<T>(set: ReadonlySet<T>, field: T, on: boolean): ReadonlySet<T> {
  const next = new Set(set);
  if (on) next.add(field);
  else next.delete(field);
  return next;
}

/** The caller's sharing choices, saved the moment one changes; a failed save puts the old choice back. */
function useSharing() {
  const [choices, setChoices] = useState<Choices | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  // The choices whose last save failed, so each says so beside itself
  const [failed, setFailed] = useState<ReadonlySet<keyof Choices>>(new Set());
  // The choices with a save on its way: the ref refuses a second tap at once, the state marks the control as saving
  const inFlight = useRef(new Set<keyof Choices>());
  const [saving, setSaving] = useState<ReadonlySet<keyof Choices>>(new Set());

  useEffect(() => {
    let cancelled = false;
    authenticatedFetch('/api/me/preferences')
      .then(async (response) => {
        if (!response.ok) throw new Error(`Preferences answered ${response.status}`);
        const data = (await response.json()) as { preferences?: Record<string, unknown> };
        const rows = SHARING_KEYS.map((key) => ({ key, value: data.preferences?.[key] }));
        const name = data.preferences?.[NAME_ON_PAGES_KEY] !== false;
        if (!cancelled) setChoices({ room: shareRoomFromRows(rows), passport: sharePassportFromRows(rows), name });
      })
      .catch(() => {
        if (!cancelled) setUnreadable(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const change = async <K extends keyof Choices>(field: K, value: Choices[K]) => {
    // One save of a choice at a time: two on their way at once can land out of order and keep the older one
    if (!choices || inFlight.current.has(field)) return;
    inFlight.current.add(field);
    setSaving(new Set(inFlight.current));
    const before = choices[field];
    // Only this choice is set, and only it is put back: another saved meanwhile keeps its own answer
    setChoices((now) => (now ? { ...now, [field]: value } : now));
    setFailed((now) => marked(now, field, false));
    try {
      const response = await authenticatedFetch('/api/me/preferences', {
        method: 'PUT',
        body: JSON.stringify({ key: KEY[field], value }),
      });
      if (!response.ok) throw new Error(`Preferences answered ${response.status}`);
    } catch {
      setChoices((now) => (now ? { ...now, [field]: before } : now));
      setFailed((now) => marked(now, field, true));
    } finally {
      inFlight.current.delete(field);
      setSaving(new Set(inFlight.current));
    }
  };
  return { choices, unreadable, failed, saving, change };
}

/** The name a shared page would show for the caller, or null while it is unknown or there is none. */
function useShownName() {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    authenticatedFetch(`/api/me/preferences?key=${NAME_ON_PAGES_KEY}`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`Preferences answered ${response.status}`);
        const data = (await response.json()) as { shownName?: unknown };
        if (!cancelled && typeof data.shownName === 'string') setName(data.shownName);
      })
      // Only the quoted line is missing then; the switch itself reads and saves on its own
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return name;
}

/**
 * The dropdown that opens the three answers, behaving like the game's device list: it closes on a tap or click anywhere
 * else (which also closes it when the other one is opened), on Escape and on Tab; arrow keys move, Enter picks, and the
 * list opens upward when there is no room under the field.
 */
function AudiencePick({ id, label, value, disabled, busy, onPick }: { id: string; label: string; value: Audience | null; disabled: boolean; busy: boolean; onPick: (value: Audience) => void }) {
  const [open, setOpen] = useState(false);
  const [upward, setUpward] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLUListElement>(null);

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) head.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        head.current?.focus();
      }
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const options = () => (panel.current ? Array.from(panel.current.querySelectorAll<HTMLButtonElement>('[role=option]')) : []);
  const focusOption = (index: number) => {
    const buttons = options();
    buttons[Math.min(Math.max(index, 0), buttons.length - 1)]?.focus();
  };

  const show = () => {
    if (disabled || busy || !head.current) return;
    const rect = head.current.getBoundingClientRect();
    const listHeight = CHOICES.length * 46 + 12;
    setUpward(rect.bottom + listHeight + 8 > window.innerHeight && rect.top - listHeight - 8 > 0);
    setOpen(true);
  };

  // Opening puts the focus on the chosen row
  useEffect(() => {
    if (open) focusOption(Math.max(0, CHOICES.indexOf(value as Audience)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const onHeadKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      if (open) close();
      else show();
    }
  };

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    const buttons = options();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let handled = true;
    if (event.key === 'ArrowDown') focusOption(index + 1);
    else if (event.key === 'ArrowUp') focusOption(index - 1);
    else if (event.key === 'Home') focusOption(0);
    else if (event.key === 'End') focusOption(buttons.length - 1);
    else if (event.key === 'Escape') close();
    else if (event.key === 'Tab') {
      close(false);
      handled = false;
    } else handled = false;
    if (handled) event.preventDefault();
  };

  return (
    <div className={styles.pickWrap} ref={root}>
      <button
        type="button"
        ref={head}
        className={styles.pick}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${id}-label ${id}-value`}
        disabled={disabled}
        // Not `disabled` while saving: that would drop the keyboard focus
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={() => (open ? close() : show())}
        onKeyDown={onHeadKeyDown}
        data-testid={id}
      >
        <span id={`${id}-value`} className={styles.value}>
          {value ? LABEL[value] : '…'}
        </span>
        <ChevronDown size={16} className={styles.chevron} data-open={open} aria-hidden="true" />
      </button>
      {open && (
        <ul className={styles.menu} data-upward={upward} role="listbox" aria-label={label} ref={panel} onKeyDown={onPanelKeyDown}>
          {CHOICES.map((choice) => (
            <li key={choice} role="presentation">
              <button
                type="button"
                role="option"
                aria-selected={choice === value}
                className={styles.option}
                onClick={() => {
                  close();
                  if (choice !== value) onPick(choice);
                }}
              >
                <span className={styles.optionLabel}>{LABEL[choice]}</span>
                {choice === value && <Check size={18} aria-hidden="true" />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const SAVE_FAILED = 'Couldn’t save that. Try again.';

/** Under a choice: its save on the way, told to screen readers only (the control dims), or that it failed. Always there, so changes are read out. */
function SaveState({ id, saving, failed }: { id: string; saving: boolean; failed: boolean }) {
  return (
    <p className={styles.hint} role="status" data-testid={`${id}-state`}>
      {saving ? <span className="sr-only">Saving…</span> : failed ? SAVE_FAILED : null}
    </p>
  );
}

/** Who sees which room you are in, who sees your passport, and whether shared pages name you. On, or everyone, until you choose otherwise. */
export function SharingSettings() {
  const { choices, unreadable, failed, saving, change } = useSharing();
  const myName = useShownName();
  // Only a choice that could not be read is locked: after a failed save it can be tried again
  const unread = choices === null;
  return (
    <section className={styles.card} aria-label="Sharing" id="sharing">
      <div className={styles.line}>
        <div>
          <h2 id="share-room-label" className={styles.q}>
            Share which room I’m in with
          </h2>
          <p className={styles.hint} id="share-room-hint">
            Shows in Live now and your friends’ list.
          </p>
          <SaveState id="share-room" saving={saving.has('room')} failed={failed.has('room')} />
        </div>
        <AudiencePick id="share-room" label="Share which room I’m in with" value={choices?.room ?? null} disabled={unread} busy={saving.has('room')} onPick={(value) => change('room', value)} />
      </div>
      <div className={styles.line}>
        <div>
          <h2 id="share-passport-label" className={styles.q}>
            Show my passport to
          </h2>
          <p className={styles.hint} id="share-passport-hint">
            The stamps on your profile.
          </p>
          <SaveState id="share-passport" saving={saving.has('passport')} failed={failed.has('passport')} />
        </div>
        <AudiencePick id="share-passport" label="Show my passport to" value={choices?.passport ?? null} disabled={unread} busy={saving.has('passport')} onPick={(value) => change('passport', value)} />
      </div>
      <div className={styles.line}>
        <div>
          <h2 id="share-name-label" className={styles.q}>
            Show my name on pages I share
          </h2>
          <p className={styles.hint} id="share-name-hint">
            {myName ? <>“By <bdi>{myName}</bdi> with Brick”. Off: </> : null}“By Brick”. For all your pages, old and new.
          </p>
          <SaveState id="share-name" saving={saving.has('name')} failed={failed.has('name')} />
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={choices?.name ?? false}
          aria-labelledby="share-name-label"
          aria-describedby="share-name-hint"
          className={styles.switch}
          disabled={unread}
          aria-disabled={saving.has('name') || undefined}
          aria-busy={saving.has('name') || undefined}
          onClick={() => change('name', !choices?.name)}
          data-testid="share-name"
        />
      </div>
      {unreadable && (
        <p className={styles.hint} role="status">
          {SAVE_FAILED}
        </p>
      )}
    </section>
  );
}
