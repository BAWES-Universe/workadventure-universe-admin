'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Blocks, Plus, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { resultFromTestAnswer, summarizeTestResult, type McpTestResult } from '@/lib/mcp/test-result';
import type { DirectoryApp } from '@/lib/provider-apps/directory';
import { words, type Language } from './words';

interface App {
  id: string;
  name: string;
  serverUrl: string;
  authType: 'none' | 'bearer' | 'api-key' | 'oauth';
  enabled: boolean;
  connectionId?: string | null;
  mapApp?: boolean;
  oauthConnected?: boolean;
  oauthReconnectRequired?: boolean;
  oauthExpiresAt?: string | null;
  lastTestedAt?: string | null;
  lastTestResult?: McpTestResult | null;
  signInLostAt?: string | null;
  noAnswerAt?: string | null;
}

const editable = (app: App) => app.mapApp === true || !app.connectionId;
const endpoint = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/mcp-servers`;
const appPath = (botId: string, id: string) => `${endpoint(botId)}/${encodeURIComponent(id)}`;

async function api(path: string, init: RequestInit = {}) {
  const { authenticatedFetch } = await import('@/lib/client-auth');
  return authenticatedFetch(path, { cache: 'no-store', ...init });
}

function locale(): Language {
  return /^ar\b/i.test(document.documentElement.lang) || /^ar\b/i.test(navigator.language) ? 'ar-SA' : 'en-US';
}
function subscribe(onChange: () => void) {
  window.addEventListener('languagechange', onChange);
  return () => window.removeEventListener('languagechange', onChange);
}

export default function BotApps({ params }: { params: Promise<{ id: string }> }) {
  const lang = useSyncExternalStore<Language>(subscribe, locale, () => 'en-US');
  const [id, setId] = useState<string>();
  const router = useRouter();
  useEffect(() => {
    let active = true;
    const result = new URLSearchParams(window.location.search).get('oauth');
    if (window.opener && (result === 'success' || result === 'error')) {
      window.close();
      return;
    }
    void Promise.all([params, api('/api/auth/me')]).then(([bot, user]) => {
      if (!active) return;
      if (user.ok) setId(bot.id);
      else router.push('/admin/login');
    }).catch(() => { if (active) router.push('/admin/login'); });
    return () => { active = false; };
  }, [params, router]);
  return id ? <Manage key={id} botId={id} lang={lang} /> : <p>{words[lang].loading}</p>;
}

type Action = 'enable' | 'remove' | 'test' | 'signIn';

function Manage({ botId, lang }: { botId: string; lang: Language }) {
  const t = words[lang];
  const [apps, setApps] = useState<App[]>();
  const [error, setError] = useState<'failed' | 'unavailable' | 'bad' | 'blocked'>();
  const [editing, setEditing] = useState<App | 'new'>();
  const [removing, setRemoving] = useState<App>();
  const [busy, setBusy] = useState<{ id: string; action: Action }>();
  const [tests, setTests] = useState<Record<string, McpTestResult>>({});
  const poll = useRef<number | undefined>(undefined);
  const generation = useRef(0);
  // Each test result is numbered, so a reload keeps the ones that arrived after it began and drops the older ones
  const results = useRef(0);
  const testedAt = useRef<Record<string, number>>({});
  const load = useCallback(async () => {
    const mine = ++generation.current;
    const before = results.current;
    try {
      const response = await api(endpoint(botId));
      if (mine !== generation.current) return;
      if (!response.ok) {
        setError([403, 404].includes(response.status) ? 'unavailable' : 'failed');
        setApps(undefined);
        return;
      }
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('invalid');
      if (mine === generation.current) {
        setApps(rows);
        setTests((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => (testedAt.current[id] ?? 0) > before)));
        setError(undefined);
      }
    } catch {
      if (mine === generation.current) setError('failed');
    }
  }, [botId]);
  useEffect(() => {
    void load();
    return () => window.clearInterval(poll.current);
  }, [load]);

  async function act(app: App, action: Action) {
    if (busy || (action === 'signIn' && !editable(app))) return;
    setBusy({ id: app.id, action });
    setError(undefined);
    const path = appPath(botId, app.id);
    let waiting = false;
    try {
      if (action === 'signIn') {
        const back = location.href.split(/[?#]/)[0];
        const response = await api(`${path}/oauth/start?redirectUrl=${encodeURIComponent(back)}`);
        if (!response.ok) throw new Error('sign-in');
        const { authorizeUrl } = await response.json();
        if (typeof authorizeUrl !== 'string' || new URL(authorizeUrl).protocol !== 'https:') throw new Error('address');
        const popup = window.open(authorizeUrl, 'oauth-popup', 'width=600,height=700');
        if (!popup) { setError('blocked'); return; }
        waiting = true;
        // The previous editor used a 500 ms close poll. Reload the grant, even when sign-in was cancelled.
        poll.current = window.setInterval(() => {
          if (!popup.closed) return;
          window.clearInterval(poll.current);
          void load().finally(() => setBusy(undefined));
        }, 500);
      } else if (action === 'test') {
        const response = await api(`${path}/test`, { method: 'POST' });
        const result = resultFromTestAnswer(response.ok ? await response.json() : { success: false });
        testedAt.current[app.id] = ++results.current;
        setTests((prev) => ({ ...prev, [app.id]: result }));
      } else {
        const response = await api(path, action === 'remove' ? { method: 'DELETE' } : {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !app.enabled }),
        });
        if (!response.ok) throw new Error('write');
        setRemoving(undefined);
        await load();
      }
    } catch {
      setError('bad');
      setRemoving(undefined);
    } finally {
      if (!waiting) setBusy(undefined);
    }
  }

  if (!apps) return error ? <div role="alert">{t[error]} <Button variant="outline" onClick={load}>{t.retry}</Button></div> : <p>{t.loading}</p>;
  return (
    <div className="grid min-w-0 gap-6" dir={lang === 'ar-SA' ? 'rtl' : 'ltr'} lang={lang}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="orbit-display text-2xl font-bold">{t.title}</h1><p className="text-sm text-muted-foreground">{t.scope}</p></div>
        <Button disabled={!!busy} onClick={() => setEditing('new')}><Plus aria-hidden />{t.add}</Button>
      </header>
      {error && <p role="alert">{t[error]} <Button variant="outline" onClick={load}>{t.retry}</Button></p>}
      <section className="grid min-w-0 gap-3">
        <h2 className="font-semibold">{t.list} · {apps.length}</h2>
        {!apps.length && <p className="text-sm text-muted-foreground">{t.empty}</p>}
        {apps.map((app) => {
          const latest = tests[app.id];
          const result = latest ?? app.lastTestResult;
          const summary = summarizeTestResult(result, latest ? {} : {
            testedAt: app.lastTestedAt, oauthExpiresAt: app.oauthExpiresAt, reconnectRequired: app.oauthReconnectRequired,
          });
          const lost = app.authType === 'oauth' && (!app.oauthConnected || !!app.signInLostAt || app.oauthReconnectRequired);
          const status = !app.enabled ? t.off : !latest && (lost || app.signInLostAt) ? t.lost : !latest && app.noAnswerAt ? t.noAnswer : summary.tone === 'stale' ? t.stale :
            !result ? t.notTested : !result.success ? t.failedTest : `${result.incomplete ? t.partial : t.tested} · ${result.toolCount}`;
          const checking = busy?.id === app.id && busy.action === 'test';
          return (
            <article key={app.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-2xl border bg-card p-4">
              <div className="min-w-0">
                <h3 className="break-words font-bold"><bdi>{app.name}</bdi></h3>
                <p className="text-sm text-muted-foreground" aria-live="polite">{checking ? t.testing : status}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={app.enabled} disabled={!!busy}
                  onChange={() => void act(app, 'enable')} />{t.enabled}</label>
                <Button variant="outline" disabled={!!busy} onClick={() => void act(app, 'test')}>{t.test}</Button>
                {editable(app) && <Button variant="outline" disabled={!!busy} onClick={() => setEditing(app)}>{t.edit}</Button>}
                {editable(app) && app.authType === 'oauth' && <Button disabled={!!busy} onClick={() => void act(app, 'signIn')}>{app.oauthConnected ? t.lost : t.signIn}</Button>}
                <Button variant="ghost" disabled={!!busy} onClick={() => setRemoving(app)}>{t.remove}</Button>
              </div>
            </article>
          );
        })}
      </section>
      <Directory lang={lang} />
      {editing && <CustomApp lang={lang} botId={botId} app={editing === 'new' ? undefined : editing}
        close={() => setEditing(undefined)} saved={async (app) => {
          setEditing(undefined);
          await load();
          if (app?.authType === 'oauth') await act(app, 'signIn');
        }} />}
      <Dialog open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(undefined); }}>
        <DialogContent dir={lang === 'ar-SA' ? 'rtl' : 'ltr'}>
          <DialogTitle>{t.removeTitle}</DialogTitle>
          <DialogDescription>{t.removeBody}</DialogDescription>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setRemoving(undefined)}>{t.cancel}</Button>
            <Button variant="destructive" disabled={!!busy} onClick={() => removing && void act(removing, 'remove')}>{t.remove}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Directory({ lang }: { lang: Language }) {
  const t = words[lang];
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<DirectoryApp[]>();
  const [cursor, setCursor] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async (q: string, next?: string) => {
    const mine = ++latest.current;
    const params = new URLSearchParams({ q });
    if (next) params.set('cursor', next);
    try {
      const response = await api(`/api/me/apps/directory?${params}`);
      if (!response.ok) throw new Error('directory');
      const page = await response.json();
      if (!Array.isArray(page.apps)) throw new Error('directory');
      if (mine !== latest.current) return;
      setItems((prev) => next ? [...(prev ?? []), ...page.apps] : page.apps);
      setCursor(page.nextCursor ?? undefined);
      setFailed(false);
    } catch {
      if (mine === latest.current) setFailed(true);
    } finally {
      if (mine === latest.current) setPending(false);
    }
  }, []);
  useEffect(() => { void load(''); }, [load]);
  function ask(q: string, next?: string) {
    setPending(true);
    if (!next) { setItems(undefined); setCursor(undefined); }
    setFailed(false);
    void load(q, next);
  }
  return (
    <section className="grid min-w-0 gap-3">
      <div><h2 className="font-semibold">{t.directory}</h2><p className="text-sm text-muted-foreground">{t.browse}</p></div>
      <form className="flex items-center gap-2" onSubmit={(e) => {
        e.preventDefault();
        const q = String(new FormData(e.currentTarget).get('query') ?? '').trim();
        setSearch(q);
        ask(q);
      }}>
        <Input name="query" type="search" maxLength={100} placeholder={t.search} aria-label={t.search} />
        <Button type="submit" aria-label={t.search} variant="outline"><Search aria-hidden /></Button>
      </form>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {items?.map((item) => (
          <div key={item.key} className="flex min-w-0 items-center gap-3 rounded-2xl border bg-card p-4">
            <Blocks className="shrink-0 text-violet-500 dark:text-violet-300" aria-hidden />
            <div className="min-w-0"><bdi className="break-words font-semibold">{item.name}</bdi>
              <p className="text-sm text-muted-foreground">{t.actions} · {item.actions}</p></div>
          </div>
        ))}
      </div>
      {failed ? <p role="alert">{t.directoryFailed} <Button variant="outline" onClick={() => ask(search, cursor)}>{t.retry}</Button></p> :
        pending || !items ? <p>{t.loading}</p> : !items.length ? <p>{t.empty}</p> :
          cursor && <Button variant="outline" onClick={() => ask(search, cursor)}>{t.more}</Button>}
    </section>
  );
}

type OAuth = { authorizeUrl: string; tokenUrl: string; clientId: string; clientSecret: string; scopes: string };
const blank: OAuth = { authorizeUrl: '', tokenUrl: '', clientId: '', clientSecret: '', scopes: '' };
type Method = 'oauth' | 'key' | 'none';
type SetupProps = {
  lang: Language; botId: string; app?: App; close: () => void; saved: (oauth?: App) => Promise<void>;
};

function CustomApp({ lang, botId, app, close, saved }: SetupProps) {
  const t = words[lang];
  const [link, setLink] = useState(app?.serverUrl ?? '');
  const [name, setName] = useState(app?.name ?? '');
  const [step, setStep] = useState<'address' | 'checking' | 'choose' | 'auto' | 'keep'>(app ? 'keep' : 'address');
  const [method, setMethod] = useState<Method>();
  const [oauth, setOauth] = useState(blank);
  const [metadata, setMetadata] = useState<{ revocationUrl?: string; scopesSupported?: string[] }>({});
  const [key, setKey] = useState('');
  const [sent, setSent] = useState<'bearer' | 'api-key'>('bearer');
  const [replaceHeaders, setReplaceHeaders] = useState(!app);
  const [headers, setHeaders] = useState<{ key: string; value: string }[]>([]);
  const [error, setError] = useState<'bad' | 'invalid' | 'conflict' | 'full'>();
  const [busy, setBusy] = useState(false);
  const discovery = useRef<AbortController | null>(null);
  const identity = useRef<string | undefined>(undefined);
  // What was sent by an add whose answer never came: it may have been saved
  const unanswered = useRef<string | undefined>(undefined);
  useEffect(() => () => { discovery.current?.abort(); discovery.current = null; }, []);

  function changeAddress(value: string) {
    discovery.current?.abort();
    discovery.current = null;
    setMetadata({});
    setLink(value);
    setName('');
    setMethod(undefined);
    setStep('address');
    setKey('');
    setOauth(blank);
    setHeaders([]);
    setError(undefined);
    identity.current = undefined;
    unanswered.current = undefined;
  }

  async function discover() {
    const url = link.trim();
    let address: URL;
    try {
      address = new URL(url);
      if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password || !(address.hostname.includes('.') || address.hostname.startsWith('['))) throw new Error('url');
    } catch { setError('invalid'); return; }
    setError(undefined);
    setStep('checking');
    const controller = new AbortController();
    discovery.current = controller;
    // Same discovery deadline as Game Apps/AddApp.ts. Never send a query-string key to discovery.
    const timer = window.setTimeout(() => controller.abort(), 20_000);
    try {
      if (address.search || address.hash) { setStep('choose'); return; }
      const response = await api(`/api/mcp/oauth-discover?serverUrl=${encodeURIComponent(url)}`, { signal: controller.signal });
      const d = response.ok ? await response.json() : null;
      if (controller.signal.aborted) {
        if (discovery.current === controller) setStep('choose');
        return;
      }
      if (!d?.discovered || !d.authorizeUrl || !d.tokenUrl) { setStep('choose'); return; }
      if (!app && typeof d.name === 'string') setName(d.name);
      setMetadata({
        revocationUrl: d.revocationUrl || undefined,
        scopesSupported: Array.isArray(d.scopesSupported) ? d.scopesSupported : undefined,
      });
      setOauth({
        authorizeUrl: d.authorizeUrl, tokenUrl: d.tokenUrl, clientId: d.clientId || '', clientSecret: d.clientSecret || '',
        scopes: Array.isArray(d.scopesSupported) ? d.scopesSupported.join(' ') : '',
      });
      setMethod('oauth');
      setStep(d.registrationStatus === 'auto' && d.clientId ? 'auto' : 'choose');
    } catch {
      if (discovery.current === controller) setStep('choose');
    } finally {
      window.clearTimeout(timer);
    }
  }

  const updating = step === 'keep';
  const ready = !!name.trim() && (updating || method === 'none' || (method === 'key' && !!key.trim()) ||
    (method === 'oauth' && !!oauth.authorizeUrl.trim() && !!oauth.tokenUrl.trim() && !!oauth.clientId.trim() && (step === 'auto' || !!oauth.clientSecret.trim())));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (step === 'address') { await discover(); return; }
    if (!ready || (app && !editable(app))) return;
    setBusy(true);
    setError(undefined);
    try {
      if (!app) identity.current ??= crypto.randomUUID();
      const body = {
        name: name.trim(),
        ...(!app && { serverUrl: link.trim(), requestKey: identity.current }),
        ...(!updating && {
          authType: method === 'key' ? sent : method,
          authConfig: method === 'oauth' ? JSON.stringify({ ...oauth, ...metadata, clientSecret: oauth.clientSecret || null }) : method === 'key' ? key.trim() : null,
        }),
        ...(replaceHeaders && (app || headers.length) ? { headers: Object.fromEntries(headers.filter((h) => h.key.trim()).map((h) => [h.key.trim(), h.value])) } : {}),
      };
      const send = (url: string, method: 'PATCH' | 'POST', text: string) => api(url, { method, headers: { 'Content-Type': 'application/json' }, body: text });
      // Changed since an add that got no answer: ask for that one first (saved once, under the same key), then save the change onto it.
      // Sending the new values under that key would answer the first one and quietly keep its old key or header
      const text = JSON.stringify(body);
      const first = !app && unanswered.current && unanswered.current !== text ? unanswered.current : undefined;
      let response = await send(app ? appPath(botId, app.id) : endpoint(botId), app ? 'PATCH' : 'POST', first ?? text).catch((cause: unknown) => {
        if (!app) unanswered.current = first ?? text;
        throw cause;
      });
      if (!app) unanswered.current = response.status >= 500 ? (first ?? text) : undefined;
      if (first && response.ok) {
        const made = await response.json();
        const change: Record<string, unknown> = { ...body };
        delete change.requestKey;
        unanswered.current = first;
        response = await send(appPath(botId, made.id), 'PATCH', JSON.stringify(change));
        if (response.ok) unanswered.current = undefined;
      }
      if (!response.ok) {
        setError(response.status === 422 ? 'full' : response.status === 409 ? 'conflict' : response.status === 400 ? 'invalid' : 'bad');
        return;
      }
      const result = await response.json();
      await saved(method === 'oauth' ? { ...result, authType: 'oauth' } : undefined);
    } catch { setError('bad'); } finally { setBusy(false); }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent lang={lang} dir={lang === 'ar-SA' ? 'rtl' : 'ltr'}>
        <div className="flex items-center justify-between gap-2">
          <DialogTitle>{app ? t.edit : t.add}</DialogTitle>
          <Button size="icon" variant="ghost" aria-label={t.cancel} disabled={busy} onClick={close}><X aria-hidden /></Button>
        </div>
        <DialogDescription>{app ? t.keep : t.link}</DialogDescription>
        <form onSubmit={submit} autoComplete="off" className="grid min-w-0 gap-4 text-sm">
          {!app && <label className="grid gap-2">{t.url}
            <Input type="url" dir="ltr" placeholder="https://" required disabled={busy} value={link} onChange={(e) => changeAddress(e.target.value)} />
          </label>}
          {step === 'checking' && <p role="status">{t.checking}</p>}
          {step !== 'address' && step !== 'checking' && <>
            <label className="grid gap-2">{t.name}
              <Input required value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            {updating && <Button type="button" variant="outline" onClick={discover}>{t.replace}</Button>}
            {step === 'auto' && <p>{t.discovered}</p>}
            {step === 'choose' && <fieldset className="grid min-w-0 gap-2">
              <legend className="mb-2">{t.signInHow}</legend>
              <div className="flex flex-wrap gap-2">
                {(['oauth', 'key', 'none'] as const).map((m) => <Button key={m} type="button" aria-pressed={m === method}
                  variant={m === method ? 'default' : 'outline'} onClick={() => { setMethod(m); setKey(''); }}>{t[m]}</Button>)}
              </div>
            </fieldset>}
            {method === 'key' && <>
              <label className="grid gap-2">{t.token}
                <Input type="password" autoComplete="new-password" dir="ltr" value={key} onChange={(e) => setKey(e.target.value)} required />
              </label>
              <label className="grid gap-2">{t.sent}
                <select className="rounded-lg border bg-background p-2" value={sent} onChange={(e) => setSent(e.target.value === 'api-key' ? 'api-key' : 'bearer')}>
                  <option value="bearer">Bearer</option><option value="api-key">X-API-Key</option>
                </select>
              </label>
            </>}
            {method === 'oauth' && (step === 'auto' ? ['scopes'] as const : ['authorizeUrl', 'tokenUrl', 'clientId', 'clientSecret', 'scopes'] as const).map((field) => (
              <label key={field} className="grid gap-2">
                {t[field === 'authorizeUrl' ? 'authorize' : field === 'clientSecret' ? 'secret' : field]}
                <Input type={field === 'clientSecret' ? 'password' : field.endsWith('Url') ? 'url' : 'text'}
                  dir="ltr" value={oauth[field]} onChange={(e) => {
                    const endpoints = field === 'authorizeUrl' || field === 'tokenUrl';
                    if (endpoints) setMetadata({});
                    setOauth({ ...oauth, ...(endpoints && { clientSecret: '', clientId: '' }), [field]: e.target.value });
                  }} />
              </label>
            ))}
            <details>
              <summary className="cursor-pointer py-2">{t.advanced}</summary>
              {step === 'auto' && <Button type="button" variant="outline" onClick={() => { setStep('choose'); setOauth({ ...oauth, clientId: '', clientSecret: '' }); }}>{t.signInHow}</Button>}
              {!!app && <label className="flex items-center gap-2"><input type="checkbox" checked={replaceHeaders} onChange={(e) => setReplaceHeaders(e.target.checked)} />{t.replaceHeaders}</label>}
              {replaceHeaders && <div className="grid gap-2 py-2">
                {app && <p>{t.warn}</p>}
                {headers.map((h, i) => <div key={i} className="flex min-w-0 items-center gap-1">
                  <Input dir="ltr" aria-label={t.field} placeholder={t.field} value={h.key} required onChange={(e) => setHeaders(headers.map((r, j) => j === i ? { ...r, key: e.target.value } : r))} />
                  <Input dir="ltr" type="password" aria-label={t.value} placeholder={t.value} value={h.value} onChange={(e) => setHeaders(headers.map((r, j) => j === i ? { ...r, value: e.target.value } : r))} />
                  <Button type="button" variant="ghost" size="icon" aria-label={t.forget} onClick={() => setHeaders(headers.filter((_, j) => j !== i))}><X aria-hidden /></Button>
                </div>)}
                <Button type="button" variant="outline" onClick={() => setHeaders([...headers, { key: '', value: '' }])}>{t.addHeader}</Button>
              </div>}
            </details>
          </>}
          {error && <p role="alert" className="text-destructive">{t[error]}</p>}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={close}>{t.cancel}</Button>
            <Button type="submit" disabled={busy || (step === 'address' ? !link.trim() : !ready)}>
              {step === 'address' || step === 'checking' ? t.proceed : method === 'oauth' ? t.signIn : app ? t.save : t.create}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
