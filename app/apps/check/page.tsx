'use client';

import { useEffect, useState } from 'react';
import { authenticatedFetch } from '@/lib/client-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { AddressDetails, ManualAddresses } from '@/lib/mcp/address-metadata';

type Ref = { botId?: string; serverId?: string; catalogKey?: string; connectionId?: string };
type Repair = { name: string; reason: string; target: Ref };
type Entry = { name: string; address: string; authType: string; typed: ManualAddresses };
type Preview = Entry & { listed?: boolean; hasHeaders?: boolean };
type Card = AddressDetails & { ticket: string; callback?: string; needsClient?: boolean; clientId?: string };
const blank: Entry = { name: '', address: '', authType: 'oauth', typed: {} };
const fields = {
  authorizeUrl: 'Sign-in address', tokenUrl: 'Token address', registrationUrl: 'Registration address',
  revocationUrl: 'Disconnect address', clientId: 'Registered client ID', scopes: 'Requested access (scopes)',
};
const fieldsOf = Object.keys(fields) as Array<keyof typeof fields>;
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Check this connection and try again.';
const host = (address: string) => { try { return new URL(address).host; } catch { return ''; } };
const api = '/api/me/apps/address';

async function call<T>(path: string, body?: unknown): Promise<T> {
  const response = await authenticatedFetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const answer = await response.json().catch(() => null);
  if (!response.ok || !answer) throw new Error(response.status === 401 ? 'Sign in to open Apps.' : answer?.error || 'Apps could not check this connection.');
  return answer as T;
}

export default function CheckApp() {
  const [target, setTarget] = useState<Ref>({});
  const [entry, setEntry] = useState<Preview>(blank);
  const [source, setSource] = useState('');
  const [game, setGame] = useState('');
  const [repairs, setRepairs] = useState<Repair[]>([]);
  const [card, setCard] = useState<Card>();
  const [lookOnly, setLookOnly] = useState(true);
  const [secret, setSecret] = useState('');
  const [headers, setHeaders] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const [retry, setRetry] = useState<Ref>();
  const [popupOpen, setPopupOpen] = useState(false);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(window.location.hash.slice(1));
    const ref = Object.fromEntries(['connectionId', 'catalogKey', 'botId', 'serverId'].flatMap((key) => params.get(key) ? [[key, params.get(key)!]] : []));
    // The suggestion is text only. Do not fetch the source, ask for an icon or contact the App on page load.
    const initial = { ...blank, address: params.get('address') || '', name: params.get('name') || '', authType: params.get('authType') || 'oauth' };
    setTarget(ref);
    setSource(params.get('source') || '');
    Promise.all([
      call<{ repairs: Repair[]; gameOrigin?: string }>(api + '?gameOrigin=' + encodeURIComponent(params.get('gameOrigin') || '')),
      Object.keys(ref).length ? call<Partial<Preview>>(api, { action: 'preview', target: ref }) : {},
    ]).then(([page, preview]) => {
      if (!active) return;
      setGame(page.gameOrigin ?? '');
      setRepairs(page.repairs);
      setEntry({ ...initial, ...preview });
    }).catch((e) => { if (active) setError(errorText(e)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  function edit() {
    setCard(undefined);
    setError('');
    setSecret('');
    setHeaders('');
    setLookOnly(true);
  }

  async function check() {
    setBusy(true);
    edit();
    try {
      const { name, address, authType, typed } = entry;
      setCard(await call<Card>(api, { action: 'check', input: { ...target, name, address, authType, typed } }));
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  function leave() {
    if (target.botId && !window.opener) {
      window.location.assign('/admin/bots/' + encodeURIComponent(target.botId) + '/mcp-servers');
    } else if (window.opener) {
      window.close();
    } else {
      window.history.back();
    }
  }

  function done(ref: Ref) {
    if (game && ref.connectionId) window.opener?.postMessage({ type: 'app-connected', connectionId: ref.connectionId }, game);
    setConnected(true);
    setBusy(false);
  }

  async function connect() {
    if (!card) return;
    const oauth = entry.authType === 'oauth';
    const popup = oauth ? window.open('about:blank', '_blank', 'popup') : null;
    setBusy(true);
    setError('');
    try {
      if (oauth && !popup) throw new Error('Allow a sign-in window and try Connect again.');
      const extra = headers.trim() ? JSON.parse(headers) : undefined;
      const ref = await call<Ref>(api, { action: 'connect', ticket: card.ticket, secret: secret || undefined, headers: extra, lookOnly });
      setSecret('');
      setHeaders('');
      if (!popup) return done(ref);
      setRetry(ref);
      setPopupOpen(true);
      const path = ref.connectionId
        ? '/api/me/apps/' + encodeURIComponent(ref.connectionId) + '/sign-in'
        : '/api/bots/' + encodeURIComponent(ref.botId!) + '/mcp-servers/' + encodeURIComponent(ref.serverId!) + '/oauth/start';
      const { authorizeUrl } = await call<{ authorizeUrl: string }>(path + '?redirectUrl=' + encodeURIComponent(window.location.origin + '/apps/check'));
      const receive = (event: MessageEvent) => {
        if (event.origin !== window.location.origin || event.source !== popup || !['oauth-success', 'oauth-failure'].includes(event.data?.type)) return;
        window.removeEventListener('message', receive);
        setPopupOpen(false);
        if (event.data.type === 'oauth-success') done(ref);
        else {
          setBusy(false);
          setError('Sign-in stopped. Check the connection again or choose another App. Nothing will run automatically.');
        }
      };
      window.addEventListener('message', receive);
      popup.location.replace(authorizeUrl);
    } catch (e) {
      popup?.close();
      setPopupOpen(false);
      setError(e instanceof SyntaxError ? 'Check the extra headers.' : errorText(e));
      setBusy(false);
    }
  }

  const oauth = entry.authType === 'oauth';
  const site = host(entry.address);
  const signIn = card?.authorizeUrl && host(card.authorizeUrl);
  const go = (ref: Ref) => {
    window.location.hash = new URLSearchParams({ ...ref, ...(game ? { gameOrigin: game } : {}) }).toString();
    window.location.reload();
  };
  return (
    <main className="mx-auto max-w-2xl space-y-5 px-5 py-10">
      <p className="text-sm font-medium text-muted-foreground">Apps / Own connection</p>
      <section className="space-y-5 rounded-2xl border bg-card p-6 text-card-foreground shadow-sm [overflow-wrap:anywhere]">
        <h1 className="text-2xl font-semibold">{connected ? 'Connected' : card ? 'Review this connection' : 'Check an App address'}</h1>
        {connected ? <>
          <p>Your own connection to {entry.name} is ready. Return to Apps to manage access.</p>
          <Button onClick={leave}>Done</Button>
        </> : <>
          <p>You choose this connection. Universe has not checked whether this address belongs to the App.</p>
          {source && <div><strong>Page your Brick read</strong><p dir="ltr">{source}</p></div>}
          {card ? <div><strong>{entry.name}</strong><p dir="ltr">{entry.address}</p></div> : <>
            <label className="block">App name<Input value={entry.name} disabled={busy || entry.listed} onChange={(e) => setEntry({ ...entry, name: e.target.value })} /></label>
            <label className="block">Full address<Input dir="ltr" type="url" value={entry.address} disabled={busy || entry.listed} onChange={(e) => setEntry({ ...entry, address: e.target.value })} /></label>
            {!entry.listed && <p className="text-sm text-muted-foreground">Paste its MCP link, like Firecrawl</p>}
            {entry.address && <p dir="ltr" className="break-all font-mono text-sm">{entry.address}</p>}
          </>}
          {site && <p>Address site <strong dir="ltr">{site}</strong></p>}
          {!card && <>
            <label className="block">How you connect
              <select value={entry.authType} className="block w-full rounded-lg border bg-background p-2" disabled={busy || entry.listed}
                onChange={(e) => setEntry({ ...entry, authType: e.target.value, typed: {} })}>
                <option value="oauth">Sign in to the App</option><option value="bearer">Access token</option><option value="api-key">API key</option><option value="none">No sign-in</option>
              </select>
            </label>
            {oauth && !entry.listed && <details open={!!error || !!entry.typed.clientId}>
              <summary className="cursor-pointer">Enter sign-in details by hand</summary>
              {fieldsOf.map((key) => <label key={key} className="mt-3 block">{fields[key]}
                <Input disabled={busy} dir="ltr" value={entry.typed[key] ?? ''} onChange={(e) => setEntry({ ...entry, typed: { ...entry.typed, [key]: e.target.value || undefined } })} />
              </label>)}
            </details>}
            <p className="text-sm text-muted-foreground">Check connection reads public sign-in details only. It sends no credentials and registers nothing.</p>
          </>}
          {card && <>
            <div><strong>Exact resource</strong><p dir="ltr">{card.resource}</p></div>
            {oauth && <>
              <div><strong>Issuer</strong><p dir="ltr">{card.issuer ?? 'No issuer could be checked. Connect approves only the addresses shown here.'}</p></div>
              <p>Sign-in site <strong dir="ltr">{signIn}</strong></p>
              {signIn && (signIn !== site || (card.issuer && host(card.issuer) !== site)) && <p role="alert" className="rounded-lg border border-amber-500 p-3">Sign-in uses a different site. Check the sites before connecting.</p>}
              {fieldsOf.map((key) => key !== 'scopes' && card[key] ? <div key={key}><strong>{fields[key]}{card.manual.includes(key) && ' · entered by hand'}</strong><p dir="ltr">{card[key]}</p></div> : null)}
              <p>Access requested from the App <strong>{lookOnly && card.offersRead ? 'read' : card.scopes || 'The App’s default access. Review it at sign-in.'}</strong></p>
              {card.clientId && <div><strong>Register this exact return address for this client</strong><p className="select-all font-mono text-sm" dir="ltr">{card.callback}</p></div>}
              {card.needsClient && <p role="alert">Register a client with the App and enter the client ID under sign-in details. Check again to see its return address.</p>}
            </>}
            {!entry.listed && (oauth ? !!card.clientId : entry.authType !== 'none') && <label className="block">{oauth ? 'Client secret, if required' : 'Key or token'}
              <Input type="password" autoComplete="off" disabled={busy} value={secret} onChange={(e) => setSecret(e.target.value)} /></label>}
            {!entry.listed && <details open={entry.hasHeaders}><summary className="cursor-pointer">Extra headers</summary>
              <p>Enter the headers as a JSON object. Previous headers will be replaced.</p>
              <textarea className="w-full rounded border bg-background p-2" disabled={busy} value={headers} onChange={(e) => setHeaders(e.target.value)} />
            </details>}
            <fieldset className="space-y-2 rounded-lg border p-3" disabled={busy}>
              <legend className="px-1 font-semibold">What Bricks may do</legend>
              <label className="block"><input name="access" type="radio" checked={lookOnly} onChange={() => setLookOnly(true)} /> {card.offersRead ? 'Ask the App for read access only' : 'Look only in Universe'}</label>
              {lookOnly && card.offersRead && <p>If the App does not confirm read access only, Universe will still restrict what Bricks may do.</p>}
              <label className="block"><input name="access" type="radio" checked={!lookOnly} onChange={() => setLookOnly(false)} /> Allow wider access under each Brick’s tool settings</label>
            </fieldset>
            <p>No Universe connector fee · uses your own {entry.name} account. Your {entry.name} plan and your Brick’s normal use still apply.</p>
            <p>Connect approves these details for this connection only{target.connectionId ? ' and all Bricks already using it' : ''}.</p>
          </>}
          {error && <p role="alert" className="rounded-lg border p-3">{error}</p>}
          <div className="flex flex-wrap gap-3">
            {retry ? <Button onClick={() => go(retry)}>{popupOpen ? 'Sign-in window closed? Check again' : 'Check this connection again'}</Button> : card ? <>
              <Button disabled={busy || card.needsClient} onClick={connect}>Connect</Button>
              <Button variant="outline" disabled={busy} onClick={edit}>Change details</Button>
            </> : <Button disabled={busy || !site || !entry.name.trim()} onClick={check}>Check connection</Button>}
            <Button variant="outline" onClick={leave}>Cancel</Button>
          </div>
        </>}
      </section>
      {!connected && repairs.length > 0 && <section className="space-y-4 rounded-2xl border p-6">
        <h2 className="font-semibold">Existing Apps to check</h2>
        {repairs.map(({ name, target: ref, reason }) => <div key={ref.serverId ?? ref.connectionId}>
          <strong>{name}</strong><p>{reason}</p>
          <Button variant="outline" onClick={() => go(ref)}>Check {name}</Button>
        </div>)}
      </section>}
    </main>
  );
}
