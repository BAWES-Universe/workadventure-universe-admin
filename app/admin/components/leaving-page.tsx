'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/client-auth';
import { signOut } from '../logout-button';
import { accountCopy, dayOf } from './account-copy';

interface Held {
  language: string | null;
  heldBy: 'administrator' | 'shared' | null;
}

/**
 * What someone sees anywhere in Orbit while their account waits to be deleted (Orbit #509): the day, "Keep my account" and
 * "Sign out". Signing in alone keeps nothing.
 */
export default function LeavingPage({ dueAt, language }: { dueAt: string; language?: string | null }) {
  const [account, setAccount] = useState<Held | null>(null);
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // Only for the language and why it waits: the page works without the answer
    void authenticatedFetch('/api/me/account')
      .then(async (response) => (response.ok ? setAccount((await response.json()) as Held) : undefined))
      .catch(() => undefined)
      .finally(() => setAsked(true));
  }, []);
  if (!asked) return null;
  const { t, dir, lang } = accountCopy(account?.language ?? language);

  async function keep() {
    setBusy(true);
    setFailed(false);
    try {
      const response = await authenticatedFetch('/api/me/account/deletion', { method: 'DELETE' });
      // Their pages ended when they asked: they sign in once more, and keep it from there
      if (response.status === 401) return window.location.replace('/admin/login?redirect=%2Fadmin%2Fyou');
      // 409: there is nothing left to take back, which the reload shows
      if (response.ok || response.status === 409) return window.location.reload();
      setFailed(true);
    } catch {
      setFailed(true);
    }
    setBusy(false);
  }

  return (
    <div dir={dir} lang={lang} className="grid min-h-dvh place-items-center bg-background p-6">
      <div className="grid w-full max-w-[420px] gap-4 text-center">
        <h1 className="orbit-display text-3xl font-bold leading-tight">{t.leaving(dayOf(dueAt, lang))}</h1>
        <p className="text-[15px] leading-snug text-muted-foreground">{t.leavingText}</p>
        {account?.heldBy && <p className="text-[15px] leading-snug">{account.heldBy === 'shared' ? t.heldShared : t.heldAdmin}</p>}
        {failed && <p role="alert" className="text-sm text-destructive">{t.failed}</p>}
        <Button className="mt-2 h-12 rounded-full" disabled={busy} onClick={keep}>{t.keepAccount}</Button>
        <Button variant="outline" className="h-12 rounded-full" disabled={busy} onClick={signOut}>{t.signOut}</Button>
      </div>
    </div>
  );
}
