'use client';

import React, { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { PickCard, Radio } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { signInWords as words } from '@/lib/app-demand-words';
import type { OwnSignInView } from '@/lib/app-own-sign-in';

/** What the super admin has chosen on an App's sheet for new sign-ins, beside what is saved. */
export function useOwnSignIn(appKey: string) {
  const [saved, setSaved] = useState<OwnSignInView | null>(null);
  const [own, setOwn] = useState(false);
  const [address, setAddress] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  // The server asked before saving an address that is not secure: the next save says it was chosen
  const [insecure, setInsecure] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch(`/api/admin/apps-sign-in/${encodeURIComponent(appKey)}`);
        // An App that is not in the directory has no choice to make: the sheet is as it was
        if (!response.ok) return;
        const view = (await response.json()) as OwnSignInView;
        if (!alive || typeof view.available !== 'boolean') return;
        setSaved(view);
        setOwn(view.on);
        setAddress(view.address);
      } catch {
        // Not known: the sheet is as it was
      }
    })();
    return () => {
      alive = false;
    };
  }, [appKey]);

  const view = saved?.available ? saved : null;
  const changed = !!view && (own !== view.on || (own && (address.trim() !== view.address || !!clientId.trim() || !!clientSecret.trim())));

  /** Saves the choice: null when it is saved, else what to say. */
  const save = async (): Promise<string | null> => {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(`/api/admin/apps-sign-in/${encodeURIComponent(appKey)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(own ? { on: true, serverUrl: address.trim(), clientId: clientId.trim() || undefined, clientSecret: clientSecret.trim() || undefined, acceptInsecure: insecure || undefined } : { on: false }),
    });
    if (response.status === 409) {
      setInsecure(true);
      return words.insecure;
    }
    if (response.status === 422) return ((await response.json().catch(() => null)) as { message?: string } | null)?.message ?? words.failed;
    if (!response.ok) return words.failed;
    setSaved((await response.json()) as OwnSignInView);
    setClientId('');
    setClientSecret('');
    return null;
  };

  return {
    view,
    own,
    setOwn,
    address,
    setAddress: (next: string) => {
      setAddress(next);
      // The choice was about the address as it was
      setInsecure(false);
    },
    clientId,
    setClientId,
    clientSecret,
    setClientSecret,
    insecure: own && insecure,
    changed,
    /** True while the own sign-in is picked and has no address to check. */
    incomplete: !!view && own && !address.trim(),
    save,
  };
}

export type OwnSignInChoice = ReturnType<typeof useOwnSignIn>;

/** "New sign-ins use": the two choices, and the address (with an optional client) of the App's own. */
export function OwnSignInFields({ choice }: { choice: OwnSignInChoice }) {
  const [advanced, setAdvanced] = useState(false);
  const { view, own } = choice;
  if (!view) return null;

  // A radio group moves with the arrow keys
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(event.key)) return;
    event.preventDefault();
    choice.setOwn(!own);
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-testid="apps-sign-in-${own ? 'ready' : 'own'}"]`)?.focus();
  };

  const client = (id: string, label: string, value: string, set: (next: string) => void, type: 'text' | 'password') => (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} data-testid={id} type={type} autoComplete="off" className="h-11" value={value} onChange={(event) => set(event.target.value)} placeholder={view.hasClient ? words.saved : words.onlyIfGiven(view.name)} />
    </div>
  );

  return (
    <div className="grid gap-2">
      <div className="grid gap-2" role="radiogroup" aria-label={words.title} onKeyDown={move}>
        <h3 className="text-sm font-semibold">{words.title}</h3>
        <PickCard role="radio" tabIndex={own ? -1 : 0} picked={!own} indicator={<Radio checked={!own} />} title={words.readyMade} description={words.readyMadeLine} onClick={() => choice.setOwn(false)} data-testid="apps-sign-in-ready" />
        <PickCard role="radio" tabIndex={own ? 0 : -1} picked={own} indicator={<Radio checked={own} />} title={words.own(view.name)} description={words.ownLine} onClick={() => choice.setOwn(true)} data-testid="apps-sign-in-own" />
      </div>
      {own && (
        <div className="grid gap-3 rounded-2xl border bg-card p-3">
          <div className="grid gap-1.5">
            <Label htmlFor="apps-sign-in-address">{words.address(view.name)}</Label>
            {/* An address reads left to right in every language */}
            <Input id="apps-sign-in-address" data-testid="apps-sign-in-address" type="url" dir="ltr" autoComplete="off" className="h-11" value={choice.address} onChange={(event) => choice.setAddress(event.target.value)} placeholder="https://" />
            <p className="text-xs text-muted-foreground">{words.addressLine}</p>
          </div>
          <button type="button" className="flex min-h-11 items-center gap-2 text-start text-sm" aria-expanded={advanced} onClick={() => setAdvanced((open) => !open)} data-testid="apps-sign-in-advanced">
            <ChevronDown size={16} aria-hidden="true" className={advanced ? '' : '-rotate-90 rtl:rotate-90'} />
            <span className="font-semibold">{words.advanced}</span>
            <span className="text-xs text-muted-foreground">{words.advancedLine}</span>
          </button>
          {advanced && (
            <>
              {client('apps-sign-in-client-id', words.clientId, choice.clientId, choice.setClientId, 'text')}
              {client('apps-sign-in-client-secret', words.clientSecret, choice.clientSecret, choice.setClientSecret, 'password')}
            </>
          )}
        </div>
      )}
    </div>
  );
}
