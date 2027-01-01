'use client';

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PickCard, Radio } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { LoadError, SectionHeader, StatLine } from '../../components/ds';
import styles from '../../components/ds/ds.module.css';
import { connectWords, connectWordsAr, type RefusalReason } from '@/lib/app-demand-words';
import { addedWords, addedWordsAr, addedErrorAr } from '@/lib/added-apps/words';
import type { AddedAccess } from '@/lib/added-apps/values';
import type { AddedAppView, CheckedAction } from '@/lib/added-apps/admin';
import type { FindLinkResult } from '@/lib/mcp/find-link';

/** "Added by us": the Apps a super admin added from here, and the sheet that adds, changes and removes one (lib/added-apps). */

const languageChanges = (notify: () => void) => {
  window.addEventListener('languagechange', notify);
  return () => window.removeEventListener('languagechange', notify);
};

export function useAddedWords() {
  const arabic = useSyncExternalStore(languageChanges, () => navigator.language.startsWith('ar'), () => false);
  return arabic ? { words: addedWordsAr, lang: 'ar', dir: 'rtl' } as const : { words: addedWords, lang: 'en', dir: 'ltr' } as const;
}

function messageFor(lang: string, name: string, message: string) {
  if (lang !== 'ar') return message;
  for (const key of Object.keys(connectWords.refusals) as RefusalReason[]) {
    if (message === connectWords.refusals[key](name)) return connectWordsAr.refusals[key](name);
  }
  return addedErrorAr(message);
}

/** `null` until the first read; `failed` when it could not be read. */
export function useAddedApps() {
  const [apps, setApps] = useState<AddedAppView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/added-apps');
      if (!response.ok) throw new Error('load');
      const list = ((await response.json()) as { apps?: unknown }).apps;
      // Anything but a list is a failed read, said as one: it never takes the rest of the page down
      if (!Array.isArray(list)) throw new Error('load');
      setApps(list as AddedAppView[]);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return { apps, failed, load };
}

export function AddedAppsList({ apps, failed, retry, query, onEdit }: { apps: AddedAppView[] | null; failed: boolean; retry: () => void; query: string; onEdit: (app: AddedAppView) => void }) {
  const { words, lang, dir } = useAddedWords();
  if (failed) return (
    <div dir={dir} lang={lang}>
      <LoadError label={words.label} retry={retry} said={lang === 'ar' ? `تعذّر تحميل ${words.label}.` : undefined} again={lang === 'ar' ? connectWordsAr.tryAgain : undefined} />
    </div>
  );
  const q = query.trim().toLowerCase();
  const shown = (apps ?? []).filter((app) => !q || [app.name, app.company, app.blurb].some((field) => field.toLowerCase().includes(q)));
  if (shown.length === 0) return null;
  return (
    <section lang={lang} dir={dir} aria-labelledby="apps-added" className="min-w-0" data-testid="apps-added">
      <SectionHeader id="apps-added" title={words.title} count={shown.length} />
      <div className="grid min-w-0 gap-0.5">
        {shown.map((app) => (
          <button key={app.id} type="button" className={`${styles.row} text-start`} onClick={() => onEdit(app)} data-testid={`apps-added-row-${app.key}`}>
            <div className={styles.rowText}>
              <strong className="text-sm font-semibold leading-snug">{app.name}</strong>
              <StatLine items={[app.blurb]} />
              <StatLine items={[words.used(app.access, app.actions)]} />
            </div>
            <div className={styles.aside}>
              <span className={styles.pill}>{words.edit}</span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

/** A price as typed ("0.40") in micros, or null when it is not an amount. Free requires an explicit zero. */
function micros(typed: string): number | null {
  const value = typed.trim().replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit))).replace(/٫/g, '.');
  if (!value) return null;
  if (!/^(\d{1,3}(\.\d{0,6})?|\.\d{1,6})$/.test(value)) return null;
  const amount = Math.round(Number(value) * 1_000_000);
  return amount <= 100_000_000 ? amount : null;
}

const asTyped = (value: number) => (value === 0 ? '0' : (value / 1_000_000).toFixed(6).replace(/0+$/, '').replace(/\.(\d)$/, '.$10').replace(/\.$/, ''));

type Checked =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'reached'; actions: CheckedAction[]; signIn: boolean; needsKey: boolean; tokenHost?: string; tokenElsewhere?: boolean }
  | { state: 'refused'; message: string };

type Found = Extract<FindLinkResult, { status: 'found' }>;
type Link =
  | { state: 'idle' | 'looking' | 'not_found' | 'refused' | 'failed' }
  /** A link to use as it is: typed as a link, or found for a website and confirmed. */
  | { state: 'address'; address: string; found?: Found; name?: string }
  /** Found for a website: nothing is checked until it is confirmed. How people use it may not be known yet. */
  | { state: 'website'; found: Pick<Found, 'serverUrl' | 'name' | 'logo'> & { auth?: Found['auth'] } };

/**
 * The MCP link for what is typed. A link typed as one is used as given; one found for a website has to be confirmed first, so that
 * Universe's key only ever goes to an address the person has seen. `known` is the address already saved or confirmed.
 */
function useLink(typed: string, known: string): [Link, () => void] {
  const [answer, setAnswer] = useState<{ for: string; link: Link }>({ for: '', link: { state: 'idle' } });
  const [again, setAgain] = useState(0);
  const latest = useRef(0);
  const text = typed.trim();
  const settled = !!text && text === known;
  // Something with a dot in it and no spaces: anything less is still being typed
  const looks = /^\S+\.\S{2,}$/.test(text);
  useEffect(() => {
    const mine = ++latest.current;
    if (settled || !looks) return;
    setAnswer({ for: text, link: { state: 'looking' } });
    const timer = setTimeout(async () => {
      let link: Link = { state: 'failed' };
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch('/api/admin/added-apps/find-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address: text }),
        });
        const found = response.ok ? ((await response.json()) as FindLinkResult) : null;
        if (found?.status === 'found') link = found.foundBy === 'given' ? { state: 'address', address: found.serverUrl, found } : { state: 'website', found };
        else if (found?.status === 'unknown') {
          // The finder could not tell how it works. Typed as it stands it is used as given; found for a website it is confirmed first
          const typedOne = found.serverUrl === (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
          link = typedOne ? { state: 'address', address: found.serverUrl, name: found.name } : { state: 'website', found: { serverUrl: found.serverUrl, name: found.name, logo: null } };
        }
        else if (found) link = { state: found.status };
      } catch {
        // Said as a search that failed
      }
      if (mine === latest.current) setAnswer({ for: text, link });
    }, 700);
    return () => clearTimeout(timer);
  }, [text, settled, looks, again]);
  const link: Link = settled ? { state: 'address', address: text } : !looks ? { state: 'idle' } : answer.for === text ? answer.link : { state: 'looking' };
  return [link, () => setAgain((n) => n + 1)];
}

/** What was typed, as a link of its own to use: only when it was written as one, with https:// or a path. */
function asLink(typed: string): string | null {
  const text = typed.trim();
  const full = /^https?:\/\//i.test(text);
  if (!full && !/^[^/\s]+\/[^\s]+$/.test(text)) return null;
  return full ? text : `https://${text}`;
}

/** What is at the address: asked a moment after the address, the way people use it or the key was last changed. */
function useCheck(address: string, access: AddedAppView['access'], key: string, id: string | null, skip: boolean): [Checked, () => void] {
  const [checked, setChecked] = useState<Checked>({ state: 'idle' });
  const [again, setAgain] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    const mine = ++latest.current;
    const serverUrl = address.trim();
    if (skip || !/^https:\/\/[^\s/]+\.[^\s/]+/i.test(serverUrl)) {
      setChecked({ state: 'idle' });
      return;
    }
    setChecked({ state: 'checking' });
    const timer = setTimeout(async () => {
      let next: Checked = { state: 'refused', message: addedWords.checkFailed };
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch('/api/admin/added-apps/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverUrl, access, ...(access === 'universe' && key.trim() ? { key: key.trim() } : {}), ...(id ? { id } : {}) }),
        });
        const body = (await response.json().catch(() => null)) as { error?: string; actions?: CheckedAction[]; signIn?: boolean; needsKey?: boolean; tokenHost?: string; tokenElsewhere?: boolean } | null;
        if (response.ok && body?.actions) next = { state: 'reached', actions: body.actions, signIn: !!body.signIn, needsKey: !!body.needsKey, tokenHost: body.tokenHost, tokenElsewhere: !!body.tokenElsewhere };
        else if (body?.error) next = { state: 'refused', message: body.error };
      } catch {
        // Said as a check that failed
      }
      if (mine === latest.current) setChecked(next);
    }, 700);
    return () => clearTimeout(timer);
  }, [address, access, key, id, skip, again]);
  return [checked, () => setAgain((n) => n + 1)];
}

/** The host an address goes to, or '' while there is none. */
function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return '';
  }
}

const ACCESS: AddedAccess[] = ['signin', 'own_key', 'universe'];

const newRequestId = (): string => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** The sheet: `app` is null to add one. */
export function AddedAppSheet({ open, app, onClose, onSaved }: { open: boolean; app: AddedAppView | null; onClose: () => void; onSaved: () => Promise<unknown> }) {
  // While a save or a removal is on its way the sheet stays: closed, it would look dropped when it may well happen
  const { lang, dir } = useAddedWords();
  const busy = useRef(false);
  return (
    <Sheet open={open} onOpenChange={(next) => !next && !busy.current && onClose()}>
      <SheetContent
        side="bottom"
        dir={dir}
        lang={lang}
        className="max-h-[92dvh] overflow-y-auto rtl:[&>button]:right-auto rtl:[&>button]:left-4"
        data-testid="apps-added-sheet"
        // Opening an App to change it lands on the sheet, not on its address, where the next key typed would replace it
        onOpenAutoFocus={(event) => {
          if (!app) return;
          event.preventDefault();
          (event.target as HTMLElement).focus();
        }}
      >
        {open && <Form key={app?.id ?? 'new'} app={app} busy={busy} onClose={onClose} onSaved={onSaved} />}
      </SheetContent>
    </Sheet>
  );
}

function Form({ app, busy, onClose, onSaved }: { app: AddedAppView | null; busy: React.RefObject<boolean>; onClose: () => void; onSaved: () => Promise<unknown> }) {
  const { words, lang } = useAddedWords();
  const [serverUrl, setServerUrl] = useState(app?.serverUrl ?? '');
  const [name, setName] = useState(app?.name ?? '');
  // The App as it was when this opened, and this Add's own id: a save never writes over a newer one, and Add sent twice makes one
  const [revision] = useState(app?.revision);
  const [requestId] = useState(newRequestId);
  const [company, setCompany] = useState(app?.company ?? '');
  const [blurb, setBlurb] = useState(app?.blurb ?? '');
  const [access, setAccess] = useState<AddedAppView['access']>(app?.access ?? 'signin');
  // The way people use it is filled in from what the address says, until the admin picks one
  const picked = useRef(!!app);
  const filledName = useRef('');
  const [known, setKnown] = useState(app?.serverUrl ?? '');
  const [link, lookAgain] = useLink(serverUrl, known);
  const address = link.state === 'address' ? link.address : '';
  const [key, setKey] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [prices, setPrices] = useState<Record<string, string>>(() => Object.fromEntries((app?.actions ?? []).map((action) => [action.name, asTyped(action.priceMicros)])));
  const [pending, setPending] = useState<'save' | 'remove' | null>(null);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const moved = !!app && serverUrl.trim() !== app.serverUrl;
  const newKey = !!key.trim();
  // Editing without touching the address or the key asks nothing of the App: its words and prices can be changed while it is down
  const [recheck, setRecheck] = useState(false);
  // New sign-in codes go to the address's token host, so it is looked at again before they are saved
  const newClient = access === 'signin' && !!clientId.trim();
  const skip = !!app && !moved && !newKey && !newClient && !recheck;
  // A typed key goes to an address only when the admin taps for it: never by itself while either is still being changed
  const [sending, setSending] = useState<{ address: string; key: string } | null>(null);
  const typedKey = access === 'universe' ? key.trim() : '';
  const sendable = !typedKey || (sending?.address === address && sending.key === typedKey);
  const [checked, checkAgain] = useCheck(sendable ? address : '', access, sendable ? typedKey : '', app?.id ?? null, skip);
  // A key tapped for one host is not offered to another: it is typed again
  useEffect(() => {
    if (!sending || !address || hostOf(address) === hostOf(sending.address)) return;
    setKey('');
    setSending(null);
  }, [address, sending]);

  const fill = link.state === 'website' ? link.found : link.state === 'address' ? link.found : undefined;
  const fillName = fill?.name ?? (link.state === 'address' ? link.name : undefined);
  const fillAuth = fill?.auth;
  useEffect(() => {
    if (app) return;
    if (fillName) {
      // What the admin typed stays; a name filled in here follows the address
      const before = filledName.current;
      const next = fillName.slice(0, 60);
      filledName.current = next;
      setName((now) => (!now || now === before ? next : now));
    }
    if (fillAuth && !picked.current) setAccess(fillAuth === 'signIn' ? 'signin' : 'own_key');
  }, [app, fillName, fillAuth]);
  // A website with no link takes back the name filled in for the one before
  useEffect(() => {
    if (app || link.state !== 'not_found') return;
    const before = filledName.current;
    setName((now) => (now === before ? '' : now));
  }, [app, link.state]);

  const confirm = (chosen: string) => {
    setKnown(chosen);
    setServerUrl(chosen);
  };
  // A link of its own that the search did not take for one (an unusual path, a plain refusal) can still be used, on the admin's word
  const typedLink = link.state === 'website' || link.state === 'not_found' || link.state === 'failed' ? asLink(serverUrl) : null;

  const actions: { name: string; title: string }[] = access !== 'universe' ? [] : checked.state === 'reached' ? checked.actions : skip ? (app?.actions ?? []) : [];
  const priced = actions.map((action) => [action.name, micros(prices[action.name] ?? '')] as const);
  const allPriced = priced.every(([, price]) => price !== null);
  // Leaving a field empty keeps Save unavailable. Show a format error only for an amount the owner entered.
  const invalidPrices = new Set(priced.filter(([name, price]) => price === null && prices[name]?.trim()).map(([name]) => name));
  const reached = skip || checked.state === 'reached';
  const needsClientId = access === 'signin' && !!clientSecret.trim() && !clientId.trim();
  const ready = !needsClientId && !!name.trim() && !!blurb.trim() && !!address && reached && allPriced && (access !== 'universe' || actions.length > 0);

  const finishes = access === 'signin' && checked.state === 'reached' ? checked : null;
  const tokenHost = finishes?.tokenHost;

  const send = async (path: string, init: RequestInit): Promise<boolean> => {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(path, init);
    if (response.ok) return true;
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    setError(body?.error ?? words.saveFailed);
    // What is shown is no longer what is saved: the list is read again, so opening it next shows it as it is
    if (response.status === 409) await onSaved();
    return false;
  };

  const start = (what: 'save' | 'remove') => {
    busy.current = true;
    setPending(what);
  };
  const finish = () => {
    busy.current = false;
    setPending(null);
  };

  const save = async () => {
    if (!ready) return;
    start('save');
    setError(null);
    try {
      const set = Object.fromEntries(priced);
      const shared = {
        name: name.trim(),
        company: company.trim(),
        blurb: blurb.trim(),
        serverUrl: address,
        ...(access === 'universe' ? { ...(newKey ? { key: key.trim() } : {}), prices: set } : {}),
        ...(access === 'signin' && clientId.trim() ? { clientId: clientId.trim(), clientSecret: clientSecret.trim() || undefined } : {}),
        ...(tokenHost ? { tokenHost } : {}),
      };
      const done = await send(app ? `/api/admin/added-apps/${app.id}` : '/api/admin/added-apps', {
        method: app ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(app ? { ...shared, revision, ...(recheck ? { recheck: true } : {}) } : { ...shared, access, requestId }),
      });
      if (done) {
        await onSaved();
        onClose();
      } else if (tokenHost) {
        // Where sign-ins finish may be what moved: looked at again, so the next save goes by what is shown
        checkAgain();
      }
    } catch {
      setError(words.saveFailed);
    } finally {
      finish();
    }
  };

  const remove = async () => {
    if (!app) return;
    start('remove');
    setError(null);
    try {
      if (await send(`/api/admin/added-apps/${app.id}`, { method: 'DELETE' })) {
        await onSaved();
        onClose();
      }
    } catch {
      setError(words.saveFailed);
    } finally {
      finish();
    }
  };

  const field = (id: string, label: string, value: string, set: (next: string) => void, more: React.ComponentProps<typeof Input> = {}) => (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} data-testid={id} autoComplete="off" className="h-11" value={value} onChange={(event) => set(event.target.value)} {...more} />
    </div>
  );

  return (
    // Nothing changes under a request on its way: what is shown is what was sent
    <fieldset disabled={!!pending} className="m-0 grid min-w-0 gap-4 border-0 p-0 pb-2">
      <div className="grid gap-1">
        <SheetTitle className="text-2xl font-bold">{app ? app.name : words.add}</SheetTitle>
        <SheetDescription>{words.everyone}</SheetDescription>
      </div>

      <div className="grid gap-1.5">
        {/* An address reads left to right in every language */}
        {field('apps-added-address', words.address, serverUrl, setServerUrl, { inputMode: 'url', autoCapitalize: 'none', spellCheck: false, dir: 'ltr', placeholder: words.addressExample })}
        {link.state === 'idle' && <p className="text-xs text-muted-foreground">{words.either}</p>}
        <div role="status" data-testid="apps-added-link">
          {link.state === 'looking' && <p className="text-xs text-muted-foreground">{words.looking}</p>}
          {link.state === 'refused' && <p className="text-xs text-destructive">{words.notPublic}</p>}
          {link.state === 'failed' && <p className="text-xs text-destructive">{words.lookFailed}</p>}
          {link.state === 'not_found' && (
            <div className="grid gap-1 rounded-2xl border bg-card p-3">
              <p className="text-sm font-semibold">{words.notFound}</p>
              <p className="text-xs text-muted-foreground">{words.notFoundLine}</p>
            </div>
          )}
          {link.state === 'website' && (
            <div className="grid gap-3 rounded-2xl border bg-card p-3" data-testid="apps-added-found">
              <p className="flex items-center gap-1 text-sm font-semibold">
                <Check size={14} aria-hidden="true" />
                {words.found(link.found.name)}
              </p>
              <div className="flex items-center gap-3">
                {link.found.logo && (
                  // eslint-disable-next-line @next/next/no-img-element -- Orbit's own copy of the App's logo, already small
                  <img src={link.found.logo} alt="" width={40} height={40} className="size-10 flex-none rounded-lg bg-white p-1" />
                )}
                <p className="min-w-0 break-all text-sm" dir="ltr">
                  {link.found.serverUrl}
                </p>
              </div>
              <Button className="h-11" onClick={() => confirm(link.found.serverUrl)} data-testid="apps-added-use-link">
                {words.useLink}
              </Button>
            </div>
          )}
        </div>
        {typedLink && (
          <button type="button" className="min-h-11 justify-self-start text-sm font-semibold text-primary" onClick={() => confirm(typedLink)} data-testid="apps-added-use-typed">
            {words.useTyped}
          </button>
        )}
        {link.state === 'failed' && (
          <button type="button" className="min-h-11 justify-self-start text-sm font-semibold text-primary" onClick={lookAgain}>
            {words.checkAgain}
          </button>
        )}
        <p className="text-xs text-muted-foreground" role="status" data-testid="apps-added-checked">
          {checked.state === 'checking' && words.checking}
          {checked.state === 'reached' && (
            <span className="inline-flex items-center gap-1">
              <Check size={14} aria-hidden="true" />
              {words.reached(access, checked)}
            </span>
          )}
          {checked.state === 'refused' && <span className="text-destructive">{messageFor(lang, name, checked.message)}</span>}
        </p>
        {checked.state === 'refused' && (
          <button type="button" className="min-h-11 justify-self-start text-sm font-semibold text-primary" onClick={checkAgain}>
            {words.checkAgain}
          </button>
        )}
        {app?.access === 'universe' && skip && (
          <button type="button" className="min-h-11 justify-self-start text-sm font-semibold text-primary" onClick={() => setRecheck(true)} data-testid="apps-added-recheck">
            {words.recheck}
          </button>
        )}
      </div>

      {field('apps-added-name', words.name, name, setName, { maxLength: app ? 255 : 60 })}
      {field('apps-added-company', words.company, company, setCompany, { maxLength: 120 })}
      {field('apps-added-blurb', words.blurb, blurb, setBlurb, { maxLength: 200 })}

      <div className="grid gap-2" role={access === 'none' ? 'group' : 'radiogroup'} aria-label={words.how}>
        <h3 className="text-sm font-semibold">{words.how}</h3>
        {access !== 'none' && ACCESS.map((way) => (
          <PickCard
            key={way}
            role="radio"
            picked={access === way}
            indicator={<Radio checked={access === way} />}
            title={words.ways[way]}
            description={way === 'universe' ? words.nothingToConnect : undefined}
            disabled={!!app && access !== way}
            onClick={() => {
              if (app) return;
              picked.current = true;
              setAccess(way);
            }}
            data-testid={`apps-added-way-${way}`}
          />
        ))}
        {app && <p className="text-xs text-muted-foreground">{access === 'none' ? words.used(access, []) : words.wayFixed}</p>}
      </div>

      {access === 'signin' && (
        <div className="grid gap-3">
          {tokenHost && finishes?.tokenElsewhere && (
            <p className="text-sm text-amber-400 [overflow-wrap:anywhere]" data-testid="apps-added-elsewhere">
              {words.elsewhere(tokenHost)}
            </p>
          )}
          <button type="button" className="flex min-h-11 items-center gap-2 text-start text-sm" aria-expanded={advanced} onClick={() => setAdvanced((now) => !now)}>
            <ChevronDown size={16} aria-hidden="true" className={advanced ? '' : '-rotate-90 rtl:rotate-90'} />
            <span className="font-semibold">{words.advanced}</span>
            <span className="text-xs text-muted-foreground">{words.advancedLine}</span>
          </button>
          {advanced && (
            <>
              {tokenHost && !finishes?.tokenElsewhere && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{words.finishes(tokenHost)}</p>}
              {field('apps-added-client-id', words.clientId, clientId, setClientId, { required: !!clientSecret.trim(), 'aria-invalid': needsClientId })}
              {field('apps-added-client-secret', words.clientSecret, clientSecret, setClientSecret, { type: 'password' })}
            </>
          )}
        </div>
      )}

      {access === 'universe' && (
        <div className="grid gap-3 rounded-2xl border bg-card p-3" data-testid="apps-added-universe">
          <div className="grid gap-1.5">
            {field('apps-added-key', words.key, key, setKey, { type: 'password', dir: 'ltr', autoComplete: 'new-password', placeholder: app?.hasKey ? words.keySaved : undefined })}
            <p className="text-xs text-muted-foreground">{words.keyLine}</p>
            {!!address && !sendable && (
              <Button variant="outline" className="h-11" onClick={() => setSending({ address, key: typedKey })} data-testid="apps-added-check-key">
                {words.checkKey(hostOf(address))}
              </Button>
            )}
          </div>
          <div className="grid gap-2">
            <h3 className="text-sm font-semibold">{words.price}</h3>
            {actions.map((action) => (
              <div key={action.name} className="flex items-center justify-between gap-3">
                <Label htmlFor={`price-${action.name}`} className="min-w-0 flex-1 break-words font-normal">
                  {action.title}
                </Label>
                <div className="relative w-32 flex-none" dir="ltr">
                  <span aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                    $
                  </span>
                  <Input
                    id={`price-${action.name}`}
                    data-testid={`apps-added-price-${action.name}`}
                    inputMode="decimal"
                    className="h-11 pl-7"
                    aria-invalid={invalidPrices.has(action.name) || undefined}
                    value={prices[action.name] ?? ''}
                    onChange={(event) => setPrices((now) => ({ ...now, [action.name]: event.target.value }))}
                  />
                </div>
              </div>
            ))}
            {actions.length === 0 && <p className="text-xs text-muted-foreground">{words.priceAfter}</p>}
            {invalidPrices.size > 0 && (
              <p role="alert" className="text-xs text-destructive">
                {words.badPrice}
              </p>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{words.priceLine}</p>
        </div>
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive" data-testid="apps-added-error">
          {messageFor(lang, name, error)}
        </p>
      )}
      {removing && app && (
        <p role="alert" className="text-sm text-destructive" data-testid="apps-added-remove-line">
          {app.access === 'universe' ? words.removePaid(app.name) : words.removeOwn(app.name)}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {app && (
          <Button variant="ghost" className="me-auto h-11" onClick={() => (removing ? remove() : setRemoving(true))} disabled={!!pending} data-testid="apps-added-remove">
            {pending === 'remove' ? words.removing : removing ? words.removeYes : words.remove}
          </Button>
        )}
        <Button variant="outline" className="h-11" onClick={onClose} disabled={!!pending}>
          {words.cancel}
        </Button>
        <Button className="h-11" onClick={save} disabled={!!pending || !ready} data-testid="apps-added-save">
          {pending === 'save' ? words.saving : words.save}
        </Button>
      </div>
    </fieldset>
  );
}
