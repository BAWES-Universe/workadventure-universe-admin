'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { companyOf } from '@/lib/decisions/companies';
import type { ConnectionView } from '@/lib/decisions/connections';
import type { DecisionScreen } from '@/lib/decisions/screen';
import type { RevisionView } from '@/lib/decisions/config';
import { FormSheet } from '../../components/form-sheet';
import type { Words } from './words';

export type Answer<T> = { ok: true; data: T } | { ok: false; status: number; code: string | null };

export async function callDecisions<T>(url: string, body?: unknown, method: 'GET' | 'POST' | 'PATCH' = body === undefined ? 'GET' : 'POST'): Promise<Answer<T>> {
  try {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(url, { method, cache: 'no-store', ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => null);
    if (!response.ok) return { ok: false, status: response.status, code: (data as { code?: string } | null)?.code ?? null };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, code: null };
  }
}

export const problemLine = (w: Words, answer: { status: number; code: string | null }): string =>
  answer.status === 0 ? w.unreachable : answer.status === 409 ? w.changed : w.problems[answer.code ?? ''] ?? w.failed;

/** What the screens show, loaded once and again after every change. */
export function useDecisionScreen(enabled = true) {
  const [screen, setScreen] = useState<DecisionScreen | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void callDecisions<DecisionScreen>('/api/admin/decisions').then((answer) => {
      if (!current) return;
      const usable = answer.ok && Array.isArray(answer.data?.slots) && Array.isArray(answer.data.connections);
      if (usable) setScreen(answer.data);
      setFailed(!usable);
    });
    return () => {
      current = false;
    };
  }, [round, enabled]);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  return { screen, failed, reload };
}

/** A company's brand name, or the words for your own server. */
export const companyName = (w: Words, id: string): string => companyOf(id)?.name || w.own;

/** The connected model a setting names; a removed one is known by the model id it was tried with. */
export function modelOf(connections: ConnectionView[], revision: RevisionView) {
  const connection = connections.find((item) => item.id === revision.providerId);
  return { connection, name: connection?.name ?? revision.model };
}

export const money = (micros: number, locale: string): string =>
  (micros / 1_000_000).toLocaleString(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 });

export const day = (iso: string, locale: string): string => new Date(iso).toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone: 'Asia/Kuwait' });

export function Dot({ tone }: { tone: 'on' | 'trying' }) {
  return <span aria-hidden="true" className={'inline-block h-2 w-2 shrink-0 rounded-full ' + (tone === 'on' ? 'bg-emerald-500' : 'bg-amber-500')} />;
}

export function Confirm({ open, title, text, go, cancel, busy, failure, onClose, onGo, dir, lang }: {
  open: boolean; title: string; text: string; go: string; cancel: string; busy: boolean; failure: string | null;
  onClose: () => void; onGo: () => void; dir: 'ltr' | 'rtl'; lang: string;
}) {
  return (
    <FormSheet open={open} onOpenChange={(next) => !next && !busy && onClose()} title={<span dir={dir} lang={lang}>{title}</span>}>
      <div dir={dir} lang={lang} className="grid gap-4">
        <p className="text-sm text-muted-foreground">{text}</p>
        {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={onClose}>{cancel}</Button>
          <Button className="h-11 px-5" disabled={busy} onClick={onGo}>
            {busy && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
            {go}
          </Button>
        </div>
      </div>
    </FormSheet>
  );
}
