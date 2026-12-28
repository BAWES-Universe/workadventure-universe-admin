'use client';

/**
 * A universe's own emojis: the list, adding one (a picture and a name, with a look at how it will show), removing one, and
 * for super admins the limits every universe keeps to. Also the short row of them on the universe's own page.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ImageIcon, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import { authenticatedFetch } from '@/lib/client-auth';
import { cleanEmojiName, MAX_EMOJI_NAME, noRoomFor, type EmojiLimits } from '@/lib/emoji';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/toast';
import { InContext, LoadError, LoadingRows, PageHeader } from './ds';
import { FormSheet } from './form-sheet';
import { useJson } from './universe-people';
import styles from './recent-visitors.module.css';

interface Emoji {
  id: string;
  name: string;
  url: string;
  animated: boolean;
  addedByName: string | null;
  canRemove: boolean;
}

interface Answer {
  emojis: Emoji[];
  canAdd: boolean;
  limits: EmojiLimits;
  universeName: string;
  canSetLimits: boolean;
}

const SHOWN_IN_ROW = 12;

const read = (body: Answer): Answer => {
  if (!Array.isArray(body?.emojis)) throw new Error('not an emoji list');
  return body;
};
const listPath = (universeId: string) => `/api/admin/universes/${encodeURIComponent(universeId)}/emojis`;

function Picture({ src, name, size }: { src: string; name: string; size: number }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={name ? `:${name}:` : ''} width={size} height={size} className="flex-none object-contain" style={{ width: size, height: size }} />;
}

/** The list, and a way to ask again that keeps what is on screen until the new answer is in. */
function useEmojiList(universeId: string) {
  const [shown, setShown] = useState<Answer | null>(null);
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let cancelled = false;
    authenticatedFetch(listPath(universeId))
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const answer = read(await response.json());
        if (cancelled) return;
        setShown(answer);
        setFailed(false);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [universeId, asked]);
  const reload = useCallback(() => {
    setFailed(false);
    setAsked((times) => times + 1);
  }, []);
  return { shown, failed, reload };
}

/** False once a sheet has gone: an answer that comes late must not close the one opened since. */
function useStillOpen() {
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  return open;
}

export function UniverseEmojiPage() {
  const { id } = useParams<{ id: string }>();
  const { shown, failed, reload } = useEmojiList(id);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Emoji | null>(null);
  const [settingLimits, setSettingLimits] = useState(false);

  if (!shown) {
    return failed ? <LoadError label="the emojis" retry={reload} /> : <LoadingRows label="emojis" rows={3} />;
  }

  const still = shown.emojis.filter((emoji) => !emoji.animated).length;
  const moving = shown.emojis.length - still;

  return (
    <div className="grid gap-5">
      <PageHeader
        title="Emojis"
        context={<InContext parts={[{ label: shown.universeName, href: `/admin/universes/${id}`, kind: 'universe' }]} />}
        stats={
          <p className="text-sm text-muted-foreground">
            {still} of {shown.limits.maxStill} still, {moving} of {shown.limits.maxAnimated} moving
          </p>
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {shown.canAdd && (
              <Button className="h-11 px-4" onClick={() => setAdding(true)}>
                <Plus aria-hidden="true" />
                Add emoji
              </Button>
            )}
            {shown.canSetLimits && (
              <Button variant="outline" className="h-11 px-4" onClick={() => setSettingLimits(true)}>
                <SlidersHorizontal aria-hidden="true" />
                Limits
              </Button>
            )}
          </div>
        }
      />

      {/* What is on screen stays; it may be from before the last change */}
      {failed && <LoadError label="the latest emojis" retry={reload} />}

      {shown.emojis.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="no-emojis">
          No emojis yet.{shown.canAdd ? ' Add one and everyone in this universe can use it.' : ''}
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2 lg:grid-cols-3" data-testid="emoji-list">
          {shown.emojis.map((emoji) => (
            <li key={emoji.id} className="flex min-h-16 min-w-0 items-center gap-3 rounded-2xl border border-foreground/10 py-2 pl-3 pr-2">
              <Picture src={emoji.url} name={emoji.name} size={40} />
              <span className="min-w-0 flex-1">
                <strong className="block truncate text-[15px]" dir="ltr">
                  :{emoji.name}:
                </strong>
                <span className="block truncate text-[13px] text-muted-foreground">
                  {emoji.addedByName ? `Added by ${emoji.addedByName}` : 'Added by someone who left'}
                </span>
              </span>
              {emoji.canRemove && (
                <Button variant="ghost" className="h-11 w-11 flex-none p-0" aria-label={`Remove :${emoji.name}:`} onClick={() => setRemoving(emoji)}>
                  <Trash2 aria-hidden="true" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {adding && (
        <AddEmojiSheet universeId={id} universeName={shown.universeName} noRoom={noRoomFor(shown.emojis, shown.limits)} onClose={() => setAdding(false)} onAdded={reload} />
      )}
      {removing && <RemoveEmojiSheet universeId={id} emoji={removing} onClose={() => setRemoving(null)} onRemoved={reload} />}
      {settingLimits && <LimitsSheet limits={shown.limits} onClose={() => setSettingLimits(false)} onSaved={reload} />}
    </div>
  );
}

function AddEmojiSheet({
  universeId,
  universeName,
  noRoom,
  onClose,
  onAdded,
}: {
  universeId: string;
  universeName: string;
  /** Why no picture of any kind would fit, when none would. */
  noRoom: string | undefined;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState('');
  const [name, setName] = useState('');
  const [problem, setProblem] = useState('');
  // The server found no room for this picture's kind: another picture may be of the other kind
  const [refused, setRefused] = useState('');
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const stillOpen = useStillOpen();

  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const choose = (picked: File | undefined) => {
    if (saving || !picked) return;
    setFile(picked);
    setProblem('');
    setRefused('');
    // A start for the name, from the file's own
    setName((typed) => typed || cleanEmojiName(picked.name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')).slice(0, MAX_EMOJI_NAME));
  };

  const add = async () => {
    if (!file || saving || noRoom || refused) return;
    setSaving(true);
    setProblem('');
    const form = new FormData();
    form.set('name', name);
    form.set('picture', file);
    try {
      const response = await authenticatedFetch(listPath(universeId), { method: 'POST', body: form });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const said = typeof body?.message === 'string' ? body.message : 'That did not work. Try again.';
        return body?.error === 'full' ? setRefused(said) : setProblem(said);
      }
      onAdded();
      if (stillOpen.current) onClose();
    } catch {
      setProblem('That did not work. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormSheet open onOpenChange={(open) => !open && !saving && onClose()} title={`Add an emoji to ${universeName}`}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <div className="flex items-center gap-4">
          <button
            type="button"
            disabled={saving}
            onClick={() => input.current?.click()}
            aria-label="Choose a picture"
            className="grid h-24 w-24 flex-none place-items-center rounded-2xl border border-dashed border-primary/60 bg-primary/10"
          >
            {preview ? <Picture src={preview} name="" size={64} /> : <ImageIcon aria-hidden="true" className="h-7 w-7 text-muted-foreground" />}
          </button>
          <div className="grid min-w-0 gap-2 justify-items-start">
            <Button type="button" variant="outline" className="h-11" disabled={saving} onClick={() => input.current?.click()}>
              <ImageIcon aria-hidden="true" />
              {file ? 'Change picture' : 'Choose picture'}
            </Button>
            <p className="text-[13px] text-muted-foreground">Any picture or GIF. We resize it for you.</p>
          </div>
          <input
            ref={input}
            type="file"
            disabled={saving}
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            tabIndex={-1}
            aria-label="Picture"
            data-testid="emoji-picture"
            onChange={(event) => choose(event.target.files?.[0])}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="emoji-name">Name</Label>
          <div className="relative" dir="ltr">
            <span aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
              :
            </span>
            <Input
              id="emoji-name"
              disabled={saving}
              value={name}
              maxLength={MAX_EMOJI_NAME}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="h-11 px-6"
              onChange={(event) => {
                setName(event.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'));
                setProblem('');
              }}
            />
            <span aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">
              :
            </span>
          </div>
        </div>
        {preview && (
          <div className="grid gap-2">
            <p className="text-sm font-medium">How it looks</p>
            <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-foreground/5 p-3">
              <span className="inline-flex items-center gap-2 rounded-2xl bg-foreground/10 px-3 py-2 text-[15px]">
                Tea time <Picture src={preview} name={name} size={22} />
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/50 bg-primary/15 px-3 py-1 text-sm font-semibold">
                <Picture src={preview} name={name} size={18} /> 2
              </span>
            </div>
          </div>
        )}
        {(noRoom || refused || problem) && (
          <p role="alert" className="text-sm text-destructive">
            {noRoom || refused || problem}
          </p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Button type="button" variant="outline" className="h-11" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="h-11" disabled={!file || name.length < 2 || saving || !!noRoom || !!refused}>
            {saving ? 'Adding…' : 'Add emoji'}
          </Button>
        </div>
      </form>
    </FormSheet>
  );
}

function RemoveEmojiSheet({ universeId, emoji, onClose, onRemoved }: { universeId: string; emoji: Emoji; onClose: () => void; onRemoved: () => void }) {
  const { addToast } = useToast();
  const [removing, setRemoving] = useState(false);
  const stillOpen = useStillOpen();
  const remove = async () => {
    if (removing) return;
    setRemoving(true);
    const response = await authenticatedFetch(`${listPath(universeId)}/${emoji.id}`, { method: 'DELETE' }).catch(() => null);
    const problem = response && !response.ok ? await response.json().catch(() => null) : null;
    // Gone already is gone. A universe that is no longer theirs answers 404 too, and nothing was removed then
    const gone = response?.status === 404 && problem?.error === 'not_found';
    if (!response || (!response.ok && !gone)) {
      addToast({ description: typeof problem?.message === 'string' ? problem.message : 'That did not work. Try again.', variant: 'error' });
      setRemoving(false);
      return;
    }
    onRemoved();
    if (stillOpen.current) onClose();
  };
  return (
    <FormSheet
      open
      onOpenChange={(open) => !open && !removing && onClose()}
      title={
        <span className="flex items-center">
          <span className="mr-2">Remove</span>
          <Picture src={emoji.url} name={emoji.name} size={32} />?
        </span>
      }
      description="Here, messages that used it will show its name instead. Copies already sent can still show elsewhere. This can’t be undone."
    >
      <div className="grid grid-cols-2 gap-3">
        <Button type="button" variant="outline" className="h-11" disabled={removing} onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" variant="destructive" className="h-11" disabled={removing} onClick={() => void remove()}>
          <span aria-live="polite">{removing ? 'Removing…' : 'Remove'}</span>
        </Button>
      </div>
    </FormSheet>
  );
}

const LIMIT_FIELDS: readonly { key: keyof EmojiLimits; label: string }[] = [
  { key: 'maxStill', label: 'Still emojis per universe' },
  { key: 'maxAnimated', label: 'Moving emojis per universe' },
  { key: 'maxKilobytes', label: 'Largest picture (KB)' },
  { key: 'maxDimension', label: 'Picture size (pixels)' },
];

function LimitsSheet({ limits, onClose, onSaved }: { limits: EmojiLimits; onClose: () => void; onSaved: () => void }) {
  const [values, setValues] = useState<Record<keyof EmojiLimits, string>>({
    maxStill: String(limits.maxStill),
    maxAnimated: String(limits.maxAnimated),
    maxKilobytes: String(limits.maxKilobytes),
    maxDimension: String(limits.maxDimension),
  });
  const [problem, setProblem] = useState('');
  const [saving, setSaving] = useState(false);
  const stillOpen = useStillOpen();
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setProblem('');
    const body = Object.fromEntries(LIMIT_FIELDS.map(({ key }) => [key, Number(values[key])]));
    const response = await authenticatedFetch('/api/admin/emoji-limits', { method: 'PUT', body: JSON.stringify(body) }).catch(() => null);
    setSaving(false);
    if (!response?.ok) return setProblem('Check the numbers and try again.');
    onSaved();
    if (stillOpen.current) onClose();
  };
  return (
    <FormSheet open onOpenChange={(open) => !open && !saving && onClose()} title="Emoji limits" description="These apply to every universe.">
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {LIMIT_FIELDS.map(({ key, label }) => (
          <div key={key} className="grid gap-1.5">
            <Label htmlFor={`limit-${key}`}>{label}</Label>
            <Input
              id={`limit-${key}`}
              type="number"
              disabled={saving}
              inputMode="numeric"
              className="h-11"
              value={values[key]}
              onChange={(event) => setValues({ ...values, [key]: event.target.value })}
            />
          </div>
        ))}
        {problem && (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Button type="button" variant="outline" className="h-11" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="h-11" disabled={saving}>
            Save
          </Button>
        </div>
      </form>
    </FormSheet>
  );
}

/** The universe page's short row of emojis, with the way to all of them. Nothing for someone who can't add and sees none. */
export function UniverseEmojiRow({ universeId, className }: { universeId: string; className?: string }) {
  const [answer] = useJson<Answer>(listPath(universeId), read);
  if (answer.status !== 'ready') return null;
  const { emojis, canAdd, canSetLimits } = answer.value;
  if (emojis.length === 0 && !canAdd && !canSetLimits) return null;
  return (
    <section className={cn(styles.section, className)} aria-labelledby="universe-emojis">
      <div className={styles.head}>
        <h2 id="universe-emojis" className="orbit-display text-lg font-bold">
          Emojis <span className="ml-1 text-sm font-semibold text-muted-foreground">{emojis.length.toLocaleString()}</span>
        </h2>
        <Link href={`/admin/universes/${universeId}/emoji`} className={cn('orbit-press', styles.seeAllPill)}>
          {emojis.length === 0 && canAdd ? 'Add emoji' : 'See all'}
        </Link>
      </div>
      {emojis.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0" data-testid="emoji-row">
          {emojis.slice(0, SHOWN_IN_ROW).map((emoji) => (
            <li key={emoji.id} title={`:${emoji.name}:`}>
              <Picture src={emoji.url} name={emoji.name} size={32} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
