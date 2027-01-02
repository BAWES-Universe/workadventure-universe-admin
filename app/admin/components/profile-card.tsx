'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import { ExternalLink, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { authenticatedFetch } from '@/lib/client-auth';
import { DraftNotice } from './draft-notice';
import { useDraft } from '../hooks/use-draft';
import { clearDraft } from '@/lib/drafts';
import { announceProfileName, gameMaxNameLength, openLinkInGame, useLinksOpeningInGame } from './orbit-bridge';
import { useMyWoka } from '../admin-bootstrap-context';
import { englishProfileWords, useProfileWords, type ProfileWords } from './profile-words';
import { KindIcon } from './ds';
import { nameColour } from '@/lib/name-colour';
import { PROFILE_FIELDS, sameField } from '@/lib/profile-fields';
import styles from './profile-card.module.css';

export interface ProfileLink {
  label: string;
  url: string;
}
interface Profile {
  name: string;
  bio: string;
  links: ProfileLink[];
  /** The web address of your page: the part after /makers/. Empty where there is no page. */
  address: string;
}

const EMPTY: Profile = { name: '', bio: '', links: [], address: '' };
/** The server's limit; inside the game, the game's own (usually shorter) limit applies. */
const MAX_NAME_LENGTH = 64;

// Where this tab keeps what was typed and not saved. The card before this one would put the whole of such a draft back,
// so that going back to that Orbit cannot undo a later save, this one writes under its own key and removes the other
const DRAFT_KEY = 'visit-card-v2';
const OLD_DRAFT_KEY = 'visit-card';

/** The shape of a page address; the server also keeps some words for itself. */
const ADDRESS = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;

/** A profile as the server answers it; anything it leaves out is as `otherwise` has it. */
function asProfile(data: Record<string, unknown>, otherwise: Profile): Profile {
  return {
    name: typeof data.name === 'string' ? data.name : otherwise.name,
    bio: typeof data.bio === 'string' ? data.bio : data.bio === null ? '' : otherwise.bio,
    links: Array.isArray(data.links) ? data.links : otherwise.links,
    address: typeof data.address === 'string' ? data.address : otherwise.address,
  };
}

/**
 * Typed words moved onto a newer profile: a field stays as typed only when it was changed here and nowhere else since `base` was loaded.
 * Everything else reads as the profile does now.
 */
function rebase(typed: Profile, base: Profile, now: Profile): Profile {
  const next = { ...now };
  for (const field of PROFILE_FIELDS) {
    if (!sameField(field, typed[field], base[field]) && sameField(field, now[field], base[field])) Object.assign(next, { [field]: typed[field] });
  }
  return next;
}

/** A draft keeps what was loaded beside what was typed over it. */
type Draft = Profile & { base?: Profile };

const readProfile = async (otherwise: Profile) => {
  const response = await authenticatedFetch('/api/admin/profile');
  if (!response.ok) throw new Error('Profile unavailable');
  const data = await response.json();
  return { data, profile: asProfile(data, otherwise) };
};

/** A link other people can open: http(s) only, and with a label. */
export function profileLinkError(link: ProfileLink, w: ProfileWords = englishProfileWords): string | null {
  if (!link.label.trim()) return w.giveLabel;
  try {
    const url = new URL(link.url.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
  } catch {
    return w.notAddress(link.url || link.label);
  }
  return null;
}

/**
 * Your profile as other people see it when they click you in the game and on your page: your name, a few words
 * and your links, edited in place, with your page's address. A new name reaches the game too. An empty profile says what it's for and invites
 * you to set it up. Nothing here is private: your email lives elsewhere on You.
 */
export function ProfileCard({
  user,
  startEditing = false,
  stats,
  onLoaded,
  onEditEnd,
}: {
  user: { name: string | null };
  startEditing?: boolean;
  /** What people can see about what you've made and joined ("Owns 2 universes · …"). */
  stats?: ReactNode;
  /** Whether the profile has anything in it yet (for You's first steps). */
  onLoaded?: (complete: boolean) => void;
  /** Editing ended (saved or cancelled): lets the page drop an `?edit=profile` intent. */
  onEditEnd?: () => void;
}) {
  const { w, lang, dir } = useProfileWords();
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const [saved, setSaved] = useState<Profile>(EMPTY);
  const [form, setForm] = useState<Profile>(EMPTY);
  const [editing, setEditing] = useState(startEditing);
  const sectionRef = useRef<HTMLElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const onEditEndRef = useRef(onEditEnd);
  onEditEndRef.current = onEditEnd;
  // An edit intent can arrive while You is already open (a first-steps link, the game): open the form then too.
  useEffect(() => {
    if (startEditing) setEditing(true);
  }, [startEditing]);
  // Opening the form brings it into view with the name ready to type.
  useEffect(() => {
    if (!editing || status !== 'ready') return;
    sectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    nameRef.current?.focus({ preventScroll: true });
  }, [editing, status]);
  const stopEditing = useCallback(() => {
    setEditing(false);
    onEditEndRef.current?.();
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addressError, setAddressError] = useState<string | null>(null);
  // A name written on your page before, still shown there until you next save
  const [pageName, setPageName] = useState<string | null>(null);
  const penId = useId();
  const addressErrorId = useId();
  const [justSaved, setJustSaved] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Your Woka comes with the shell (known before this card opens); the profile's own answer only fills in when the
  // shell had none.
  const shellWoka = useMyWoka();
  const [fetchedWoka, setWoka] = useState<string[]>([]);
  const woka = shellWoka.length > 0 ? shellWoka : fetchedWoka;
  const headingId = useId();
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    readProfile({ ...EMPTY, name: user.name ?? '' })
      .then(({ data, profile }) => {
        if (cancelled) return;
        setPageName(typeof data.pageName === 'string' ? data.pageName : null);
        setSaved(profile);
        setForm(profile);
        setWoka(Array.isArray(data.woka) ? data.woka.filter((url: unknown): url is string => typeof url === 'string') : []);
        setStatus('ready');
        onLoadedRef.current?.(Boolean(profile.bio || profile.links.length));
      })
      .catch(() => {
        if (!cancelled) setStatus('error');
      });
    return () => {
      cancelled = true;
    };
    // The name you signed in with is only a starting value; the server's wins once it has loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const draftValue = useMemo<Draft>(() => ({ ...form, base: saved }), [form, saved]);
  const unchanged = useMemo<Draft>(() => ({ ...saved, base: saved }), [saved]);
  const { discard, restored, revert } = useDraft<Draft>(
    DRAFT_KEY,
    draftValue,
    (value) => {
      const typed = { ...value };
      delete typed.base;
      setForm(typed);
    },
    unchanged,
    status === 'ready',
    // A draft that does not say what it was typed over could put back words since changed: it is left behind
    (kept) => {
      const draft = kept as Draft | null;
      return draft?.base ? { ...rebase(draft, draft.base, saved), base: saved } : null;
    },
  );
  // Nothing of an older card's draft is restored here: it does not say what it was typed over
  useEffect(() => clearDraft(OLD_DRAFT_KEY), []);
  // A save was refused because the profile changed since this form loaded it
  const [stale, setStale] = useState(false);
  const [reloading, setReloading] = useState(false);
  // Something you typed earlier and didn't save: pick up where you left off.
  useEffect(() => {
    if (restored) setEditing(true);
  }, [restored]);

  const cancel = useCallback(() => {
    revert();
    setForm(saved);
    setError(null);
    setAddressError(null);
    setStale(false);
    stopEditing();
  }, [revert, saved, stopEditing]);

  async function reload() {
    setReloading(true);
    setError(null);
    try {
      const { data, profile } = await readProfile(saved);
      setForm((typed) => rebase(typed, saved, profile));
      setSaved(profile);
      setPageName(typeof data.pageName === 'string' ? data.pageName : null);
      setStale(false);
      onLoadedRef.current?.(Boolean(profile.bio || profile.links.length));
    } catch {
      setError(w.loadFailed);
    } finally {
      setReloading(false);
    }
  }

  async function save() {
    const links = form.links
      .map((link) => ({ label: link.label.trim(), url: link.url.trim() }))
      .filter((link) => link.label || link.url);
    const name = form.name.trim();
    const renamed = !sameField('name', name, saved.name);
    // Only a changed address is sent: the one you have is not claimed again
    const address = form.address.trim().toLowerCase();
    const moved = saved.address !== '' && address !== saved.address;
    // Only what was changed here is sent, each with what it was loaded as
    const changes = {
      ...(renamed ? { name } : {}),
      ...(sameField('bio', form.bio, saved.bio) ? {} : { bio: form.bio.trim() || null }),
      ...(sameField('links', links, saved.links) ? {} : { links }),
      ...(moved ? { address } : {}),
    };
    const loaded = Object.fromEntries(PROFILE_FIELDS.filter((field) => field in changes).map((field) => [field, saved[field]]));
    const nameLimit = Math.min(gameMaxNameLength() ?? MAX_NAME_LENGTH, MAX_NAME_LENGTH);
    const problem = !name
      ? w.addName
      : renamed && name.length > nameLimit
        ? w.nameLimit(nameLimit)
        : links.map((link) => profileLinkError(link, w)).find(Boolean);
    const badAddress = moved && !ADDRESS.test(address) ? w.addressLetters : null;
    setError(problem || null);
    setAddressError(badAddress);
    setStale(false);
    if (problem || badAddress) return;
    setSaving(true);
    try {
      const response = await authenticatedFetch('/api/admin/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...changes, loaded }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        // Nothing was saved. An address that can't be had is said beside its field.
        if (data.code === 'profile_changed') {
          setStale(true);
          return;
        }
        if (data.error === 'handle_taken') {
          setAddressError(w.addressTaken);
          return;
        }
        if (Array.isArray(data.details) && data.details.some((issue: { path?: unknown[] }) => issue.path?.[0] === 'address')) {
          setAddressError(w.addressUnavailable);
          return;
        }
        // The server's own words are English: another language says its own
        throw new Error(lang === 'en' && typeof data.error === 'string' ? data.error : w.failed);
      }
      // The answer is the profile as it is kept now, changes made elsewhere included
      const next = asProfile(await response.json().catch(() => ({})), { name, bio: form.bio.trim(), links, address: moved ? address : saved.address });
      setPageName(null);
      setSaved(next);
      onLoadedRef.current?.(Boolean(next.bio || next.links.length));
      setForm(next);
      discard();
      stopEditing();
      // Inside the game, the game shows a new name once Orbit closes; otherwise the next time it loads.
      setJustSaved(!renamed ? w.saved : announceProfileName(name) ? w.savedInRoom : w.savedNextTime);
      window.setTimeout(() => setJustSaved(null), 6000);
    } catch (cause) {
      setError(lang === 'en' && cause instanceof Error ? cause.message : w.failed);
    } finally {
      setSaving(false);
    }
  }

  const updateLink = (index: number, field: keyof ProfileLink, value: string) =>
    setForm((current) => ({ ...current, links: current.links.map((link, i) => (i === index ? { ...link, [field]: value } : link)) }));

  const empty = !saved.bio && saved.links.length === 0;

  return (
    <ProfileFrame
      frameRef={sectionRef}
      headingId={headingId}
      layers={woka}
      wokaPending={status === 'loading' && woka.length === 0}
      name={saved.name || user.name || ''}
      stats={stats}
      action={
        status === 'ready' && !editing && !empty ? (
          <Button variant="outline" onClick={() => setEditing(true)} className="h-10 shrink-0 gap-2">
            <Pencil size={15} aria-hidden="true" />
            <span dir={dir} lang={lang}>{w.edit}</span>
          </Button>
        ) : undefined
      }
      testId="profile-card"
    >
      {/* The card's words and form read in their own direction; the name and what is above them stay as the page has them */}
      <div className="contents" dir={dir} lang={lang}>
      {status === 'loading' && (
        <p className={styles.status} role="status">
          {w.loading}
        </p>
      )}
      {status === 'error' && (
        <div className={styles.status} role="alert">
          <p>{w.loadFailed}</p>
          <Button variant="outline" onClick={() => setAttempt((value) => value + 1)} className="h-10 gap-2">
            <RefreshCw size={14} aria-hidden="true" />
            {w.retry}
          </Button>
        </div>
      )}

      {status === 'ready' && !editing && (
        <>
          {empty ? (
            <div className={styles.emptyState} data-testid="profile-empty">
              <p>
                <strong>{w.unknownLead}</strong> {w.unknownText}
              </p>
              <Button onClick={() => setEditing(true)} className="h-11 gap-2 self-start px-5">
                <Plus size={16} aria-hidden="true" />
                {w.setUp}
              </Button>
            </div>
          ) : (
            <div className={styles.public}>
              {saved.bio && <p className={styles.bio}>{saved.bio}</p>}
              <ProfileLinks links={saved.links} />
            </div>
          )}
          <p className={styles.explain}>
            {justSaved ? (
              <span role="status">{justSaved}</span>
            ) : (
              w.seenNow
            )}
          </p>
        </>
      )}

      {status === 'ready' && editing && (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {restored && <DraftNotice onDiscard={cancel} restored={w.restored} discard={w.discard} />}
          <div className={styles.field}>
            <label className={styles.field}>
              <span>{w.name}</span>
              <Input
                value={form.name}
                maxLength={MAX_NAME_LENGTH}
                autoComplete="nickname"
                aria-describedby={pageName ? penId : undefined}
                onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                placeholder={w.namePlaceholder}
                ref={nameRef}
              />
            </label>
            {pageName && (
              <p id={penId} className={styles.hint}>
                {w.pageStillSays} <bdi>{pageName}</bdi>. {w.savingShows}
              </p>
            )}
          </div>
          <label className={styles.field}>
            <span>{w.about}</span>
            <Textarea
              rows={4}
              value={form.bio}
              onChange={(event) => setForm((current) => ({ ...current, bio: event.target.value }))}
              placeholder={w.aboutPlaceholder}
            />
          </label>
          <fieldset className={styles.field}>
            <legend>{w.links}</legend>
            {form.links.length === 0 && <p className={styles.hint}>{w.linksHint}</p>}
            {form.links.map((link, index) => (
              <div key={index} className={styles.linkRow}>
                <Input aria-label={w.linkLabel(index + 1)} placeholder={w.labelPlaceholder} value={link.label} onChange={(event) => updateLink(index, 'label', event.target.value)} />
                <Input aria-label={w.linkAddress(index + 1)} dir="ltr" type="url" inputMode="url" placeholder="https://" value={link.url} onChange={(event) => updateLink(index, 'url', event.target.value)} />
                <button
                  type="button"
                  className={styles.remove}
                  aria-label={w.removeLink(index + 1)}
                  onClick={() => setForm((current) => ({ ...current, links: current.links.filter((_, i) => i !== index) }))}
                >
                  <Trash2 size={16} aria-hidden="true" />
                </button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              className="h-10 gap-2 self-start"
              onClick={() => setForm((current) => ({ ...current, links: [...current.links, { label: '', url: '' }] }))}
            >
              <Plus size={15} aria-hidden="true" />
              {w.addLink}
            </Button>
          </fieldset>
          {saved.address && (
            <div className={styles.field}>
              <label className={styles.field}>
                <span>{w.pageAddress}</span>
                <span className={styles.address} dir="ltr">
                  <span aria-hidden="true">…/makers/</span>
                  <input
                    value={form.address}
                    maxLength={39}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-invalid={addressError ? true : undefined}
                    aria-describedby={addressError ? addressErrorId : undefined}
                    onChange={(event) => {
                      setAddressError(null);
                      setForm((current) => ({ ...current, address: event.target.value }));
                    }}
                  />
                </span>
              </label>
              {addressError && (
                <p id={addressErrorId} className={styles.error} role="alert">
                  {addressError}
                </p>
              )}
            </div>
          )}
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          {stale && (
            <div className={styles.status} role="alert">
              <p className={styles.error}>{w.changedElsewhere}</p>
              <Button type="button" variant="outline" onClick={() => void reload()} disabled={reloading} className="h-10 gap-2">
                <RefreshCw size={14} aria-hidden="true" />
                {w.reload}
              </Button>
            </div>
          )}
          <p className={styles.explain}>{w.seen}</p>
          <div className={styles.actions}>
            <Button type="submit" disabled={saving} className="h-11 px-6">
              {saving ? w.saving : w.save}
            </Button>
            <Button type="button" variant="outline" onClick={cancel} disabled={saving} className="h-11 px-5">
              {w.cancel}
            </Button>
          </div>
        </form>
      )}
      </div>
    </ProfileFrame>
  );
}

/** Someone's Woka, standing and facing you: each layer's front frame drawn over the last, pixel-sharp. */
export function WokaAvatar({
  layers,
  name,
  size = 76,
  tinted = false,
  round = false,
  pending = false,
}: {
  layers: string[];
  name: string;
  size?: number;
  /** Behind the Woka, the colour the game gives this name, instead of the usual dark blue. */
  tinted?: boolean;
  /** A circle, as faces are everywhere people are listed. */
  round?: boolean;
  /** The Woka is still on its way: an empty frame, not the first letter, which would only flash and be replaced. */
  pending?: boolean;
}) {
  const initial = name.trim().charAt(0).toUpperCase() || '?';
  // A layer that can't load would leave a partial Woka: then the whole avatar falls back instead.
  const failed = useWokaLoadFailure(layers);
  const show = layers.length > 0 && !failed;
  return (
    <span
      className={styles.avatar}
      style={{ '--avatar-size': `${size}px`, ...(tinted && nameColour(name) ? { background: nameColour(name) as string } : {}) } as CSSProperties}
      data-size={size < 48 ? 'sm' : undefined}
      data-tinted={tinted && nameColour(name) ? 'true' : undefined}
      data-round={round ? 'true' : undefined}
      data-testid="woka-avatar"
    >
      {show ? (
        <span className={styles.woka} aria-hidden="true">
          {layers.map((url) => (
            <span key={url} className={styles.wokaLayer} style={{ backgroundImage: `url("${url.replace(/"/g, '%22')}")` }} />
          ))}
        </span>
      ) : layers.length > 0 ? (
        <KindIcon kind="people" />
      ) : pending ? null : (
        <span className={styles.initial} aria-hidden="true">
          {initial}
        </span>
      )}
    </span>
  );
}

/**
 * Woka pictures this visit has already loaded. Pages remount on every switch; a picture that loaded once is not
 * checked again (the browser has it and draws it at once). A failure is not remembered: it is tried again next time.
 */
const loadedWokaPictures = new Set<string>();

/** Loads Woka pictures ahead of the page that draws them, and remembers the ones that loaded. */
export function preloadWoka(layers: string[]): void {
  if (typeof Image === 'undefined') return;
  for (const url of layers) {
    if (loadedWokaPictures.has(url)) continue;
    const image = new Image();
    image.onload = () => loadedWokaPictures.add(url);
    image.src = url;
  }
}

/** Whether any of these images fails to load (each picture is checked until it has loaded once this visit). */
function useWokaLoadFailure(layers: string[]): boolean {
  const key = layers.join('\n');
  const [failedKey, setFailedKey] = useState<string | null>(null);
  useEffect(() => {
    if (!key || typeof Image === 'undefined') return;
    let cancelled = false;
    for (const url of key.split('\n')) {
      if (loadedWokaPictures.has(url)) continue;
      const image = new Image();
      image.onload = () => loadedWokaPictures.add(url);
      image.onerror = () => {
        if (!cancelled) setFailedKey(key);
      };
      image.src = url;
    }
    return () => {
      cancelled = true;
    };
  }, [key]);
  return failedKey === key;
}

/**
 * Someone's links as pills. Only web addresses are ever shown. Inside the game, a plain click on a link the game can
 * show opens it in the game's window, in front of Orbit, and that link has no new-tab icon. Every other link, and a
 * Ctrl, Cmd, Shift or middle click, opens a new tab.
 */
export function ProfileLinks({ links }: { links: ProfileLink[] }) {
  const shown = links.filter((link) => /^https?:\/\//i.test(link.url));
  const opensHere = useLinksOpeningInGame(shown.map((link) => link.url));
  if (shown.length === 0) return null;
  return (
    <ul className={styles.links}>
      {shown.map((link, index) => {
        const here = opensHere.has(link.url);
        return (
          <li key={`${link.url}-${index}`}>
            <a
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (!here || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                if (openLinkInGame(link.url)) event.preventDefault();
              }}
            >
              {link.label}
              {!here && <ExternalLink size={13} aria-hidden="true" />}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A person's profile card: a starry banner, their Woka, their name and what they own and belong to, then whatever
 * the page adds (bio, links, an edit form). The same on You and on anyone's page.
 */
export function ProfileFrame({
  frameRef,
  headingId,
  layers,
  wokaPending = false,
  name,
  stats,
  action,
  actions,
  testId,
  children,
}: {
  frameRef?: Ref<HTMLElement>;
  headingId: string;
  layers: string[];
  /** Your Woka is still loading: no first letter in its place. */
  wokaPending?: boolean;
  name: string;
  stats?: ReactNode;
  action?: ReactNode;
  /** A person's buttons (`ProfileActions`): after everything else, shown beside the name on a wide screen. */
  actions?: ReactNode;
  testId?: string;
  children?: ReactNode;
}) {
  return (
    <section ref={frameRef} className={styles.card} aria-labelledby={headingId} data-testid={testId} data-actions={actions ? '' : undefined}>
      <div className={styles.banner} aria-hidden="true" />
      <div className={styles.identity}>
        <WokaAvatar layers={layers} name={name} pending={wokaPending} />
        <div className={styles.who}>
          <h1 id={headingId} className="orbit-display">
            {name || 'You'}
          </h1>
          {stats}
        </div>
        {action}
      </div>
      {children}
      {actions}
    </section>
  );
}

/** Pill buttons on a profile card (pass as the card's `actions`): in a row beside the name, last on the card on a phone. */
export function ProfileActions({ count, children }: { count: number; children: ReactNode }) {
  return (
    <div className={styles.pills} data-count={count}>
      {children}
    </div>
  );
}

/**
 * A person in a list: their Woka when we have it, otherwise the people chip. `face` makes it a circle on the colour
 * the game gives their name, as in Recent visitors.
 */
export function PersonIcon({ woka, name, size = 40, face = false }: { woka?: string[] | null; name?: string | null; size?: number; face?: boolean }) {
  if (woka && woka.length > 0) return <WokaAvatar layers={woka} name={name ?? ''} size={size} tinted={face} round={face} />;
  return <KindIcon kind="people" />;
}
