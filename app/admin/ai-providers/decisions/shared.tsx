'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { companyOf } from '@/lib/decisions/companies';
import type { ConnectionView } from '@/lib/decisions/connections';
import type { JobId } from '@/lib/decisions/jobs';
import type { DecisionScreen } from '@/lib/decisions/screen';
import type { SlotTest } from '@/lib/decisions/setup';
import type { RevisionView } from '@/lib/decisions/config';
import { FormSheet } from '../../components/form-sheet';
import { useDecisionWords, type Words } from './words';

export type Failure = { ok: false; status: number; code: string | null; atMostMicros?: number };
export type Answer<T> = { ok: true; data: T } | Failure;

export async function callDecisions<T>(url: string, body?: unknown, method: 'GET' | 'POST' | 'PATCH' = body === undefined ? 'GET' : 'POST'): Promise<Answer<T>> {
  try {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(url, { method, cache: 'no-store', ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const refusal = data as { code?: string; atMostMicros?: number } | null;
      return { ok: false, status: response.status, code: refusal?.code ?? null, atMostMicros: refusal?.atMostMicros };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, code: null };
  }
}

export const money = (micros: number, locale: string): string =>
  (micros / 1_000_000).toLocaleString(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 });

export function problemLine(w: Words, answer: Failure, locale: string): string {
  if (answer.status === 0) return w.unreachable;
  if (answer.atMostMicros !== undefined) return w.tooDear(money(answer.atMostMicros, locale));
  if (answer.status === 409) return w.changed;
  return w.problems[answer.code ?? ''] ?? w.failed;
}

export const testProblem = (w: Words, code: string | null): string => w.problems[code ?? ''] ?? w.problems.other;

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

export const jobPath = (job: JobId) => `/admin/ai-providers/decisions/${job}`;

/** A company's brand name, or the words for your own server. */
export const companyName = (w: Words, id: string): string => companyOf(id)?.name || w.own;

/** The connected model a setting names; a removed one is known by the model id it was tried with. */
export function modelOf(connections: ConnectionView[], revision: RevisionView) {
  const connection = connections.find((item) => item.id === revision.providerId);
  return { connection, name: connection?.name ?? revision.model };
}

export const day = (iso: string, locale: string): string => new Date(iso).toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone: 'Asia/Kuwait' });

export function Dot({ tone }: { tone: 'on' | 'trying' }) {
  return <span aria-hidden="true" className={'inline-block h-2 w-2 shrink-0 rounded-full ' + (tone === 'on' ? 'bg-emerald-500' : 'bg-amber-500')} />;
}

export function Spinner({ busy }: { busy: boolean }) {
  return busy ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : null;
}

/** A typed value that starts from what is saved and follows it when it changes. */
export function useDraft(saved: string) {
  const [draft, setDraft] = useState<{ from: string; value: string }>({ from: saved, value: saved });
  const value = draft.from === saved ? draft.value : saved;
  return [value, (next: string) => setDraft({ from: saved, value: next }), value.trim() !== saved] as const;
}

export function Field({ label, hint, value, onChange, onSave, busy, changed, mode = 'decimal', placeholder }: {
  label: string; hint?: string; value: string; onChange: (value: string) => void; onSave: () => void; busy: boolean; changed: boolean; mode?: 'decimal' | 'numeric'; placeholder?: string;
}) {
  const { w } = useDecisionWords();
  return (
    <form className="grid gap-1" onSubmit={(event) => { event.preventDefault(); if (changed && !busy) onSave(); }}>
      <label className="grid gap-1.5 text-sm font-medium">
        {label}
        <span className="flex items-center gap-2">
          <Input className="h-11 w-40" dir="ltr" inputMode={mode} placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
          {changed && <Button type="submit" variant="outline" className="h-11 px-4" disabled={busy}>{w.save}</Button>}
        </span>
      </label>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </form>
  );
}

/** The one amount every job shares. It starts empty, and empty means nothing is checked. */
export function MonthAmount({ month, onSaved }: { month: DecisionScreen['month']; onSaved: () => void }) {
  const { w, locale } = useDecisionWords();
  const saved = month.limitMicros === null ? '' : String(month.limitMicros / 1_000_000);
  const [value, setValue, changed] = useDraft(saved);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setFailure(null);
    const answer = await callDecisions('/api/admin/decisions', { action: 'month', amount: value.trim() === '' ? null : value.trim() });
    setBusy(false);
    if (answer.ok) onSaved();
    else setFailure(answer.code === 'invalid_limit' ? w.failed : problemLine(w, answer, locale));
  }
  return (
    <div className="grid gap-1" data-testid="month-amount">
      <Field
        label={w.monthMay}
        placeholder={w.youType}
        hint={month.limitMicros === null ? w.monthHint : `${w.monthHint} ${w.monthSpent(money(month.spentMicros, locale))}`}
        value={value}
        onChange={setValue}
        changed={changed}
        busy={busy}
        onSave={() => void save()}
      />
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
    </div>
  );
}

/** The right answers of a job's checks together: the text and the pictures of community pages are one test to a person. */
export function scoreLine(w: Words, scores: Array<SlotTest['score']>): string | null {
  const counted = scores.filter((score): score is NonNullable<SlotTest['score']> => !!score);
  if (!counted.length) return null;
  return w.of(counted.reduce((sum, score) => sum + score.right, 0), counted.reduce((sum, score) => sum + score.total, 0));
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
            <Spinner busy={busy} />
            {go}
          </Button>
        </div>
      </div>
    </FormSheet>
  );
}
