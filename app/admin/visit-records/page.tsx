'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { LoadError, LoadingRows } from '../components/ds';

interface Setting {
  keepDays: number | null;
  range: { min: number; max: number };
  wouldDelete?: number;
}

const days = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'day' : 'days'}`;

/**
 * Admin → Visit records (super admins only): how long Orbit keeps who visited which room, for every universe on this server.
 * Empty keeps everything. A number that would delete records now asks first, with how many.
 */
export default function VisitRecordsPage() {
  const replacePage = useReplacePage();
  const [setting, setSetting] = useState<Setting | null>(null);
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [confirm, setConfirm] = useState<{ keepDays: number; count: number } | null>(null);

  const request = useCallback(
    async (query = '', init?: RequestInit): Promise<Setting | null> => {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/visit-records${query}`, init);
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return null;
      }
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      return body as Setting;
    },
    [replacePage],
  );

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const next = await request();
      if (!next) return;
      setSetting(next);
      setText(next.keepDays === null ? '' : String(next.keepDays));
    } catch {
      setFailed(true);
    }
  }, [request]);

  useEffect(() => {
    void load();
  }, [load]);

  const typed = text.trim() === '' ? null : Number(text);
  const valid = typed === null || (!!setting && Number.isInteger(typed) && typed >= setting.range.min && typed <= setting.range.max);
  const changed = !!setting && typed !== setting.keepDays;

  /** Runs one step of saving, saying what went wrong instead of leaving the button stuck. */
  async function attempt(step: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await step();
    } catch (error) {
      setMessage({ text: error instanceof Error && error.message ? error.message : 'We couldn’t save that. Try again.', error: true });
    } finally {
      setBusy(false);
    }
  }

  async function write(keepDays: number | null) {
    const next = await request('', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepDays }) });
    if (!next) return;
    setSetting(next);
    setText(next.keepDays === null ? '' : String(next.keepDays));
    setMessage({ text: 'Saved.', error: false });
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!valid || !changed || busy) return;
    await attempt(async () => {
      if (typed === null) return write(null);
      const preview = await request(`?preview=${typed}`);
      if (!preview) return;
      if (preview.wouldDelete) setConfirm({ keepDays: typed, count: preview.wouldDelete });
      else await write(typed);
    });
  }

  return (
    <div className="grid min-w-0 gap-4" data-testid="visit-records-page">
      <header className="grid gap-1">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Admin</div>
        <h1 className="orbit-display text-2xl font-bold leading-tight">Visit records</h1>
        <p className="text-sm text-muted-foreground">Who came to which room, in every universe on this server.</p>
      </header>

      {failed && <LoadError label="this setting" retry={() => void load()} />}
      {!failed && !setting && <LoadingRows label="this setting" />}

      {setting && (
        <form onSubmit={save} className="grid max-w-md gap-3" noValidate>
          <p className="text-sm font-medium" data-testid="visit-records-now">
            {setting.keepDays === null ? 'Now: every record is kept.' : `Now: records are deleted after ${days(setting.keepDays)}.`}
          </p>
          <div className="grid gap-1.5">
            <label htmlFor="keep-days" className="text-sm font-medium">
              Delete visit records after (days)
            </label>
            <Input
              id="keep-days"
              inputMode="numeric"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setMessage(null);
              }}
              placeholder="Keep them all"
              aria-invalid={!valid}
              aria-describedby="keep-days-hint"
            />
            <p id="keep-days-hint" className={`text-sm ${valid ? 'text-muted-foreground' : 'text-destructive'}`}>
              {valid
                ? 'Leave empty to keep them all. Deleted visits also leave visitor lists, visit counts and rankings, last-visit dates and Passport stamps. Old guests show as “Guest” on reports.'
                : `Type a whole number from ${setting.range.min} to ${setting.range.max.toLocaleString()}.`}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Button type="submit" disabled={!valid || !changed || busy}>
              Save
            </Button>
            {message && (
              <span role={message.error ? 'alert' : 'status'} className={`text-sm ${message.error ? 'text-destructive' : 'text-muted-foreground'}`}>
                {message.text}
              </span>
            )}
          </div>
        </form>
      )}

      <AlertDialog open={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          {confirm && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Delete {confirm.count.toLocaleString()} old visit {confirm.count === 1 ? 'record' : 'records'}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Visits older than {days(confirm.keepDays)} are deleted in every universe, starting within the hour. This can’t be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => {
                    const { keepDays } = confirm;
                    setConfirm(null);
                    void attempt(() => write(keepDays));
                  }}
                >
                  Delete and save
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
