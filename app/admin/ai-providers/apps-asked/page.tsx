'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Copy, ExternalLink, HandHeart } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Figure, Figures, LoadError, LoadingRows, PageHeader, SectionHeader, StatLine } from '../../components/ds';
import styles from '../../components/ds/ds.module.css';
import { askedBy, askedLine, askedWords } from '@/lib/app-asked-words';
import type { AskedReport } from '@/lib/provider-apps/asks';

type Row = AskedReport['needsSetup'][number];
type ExtraField = { name: string; label: string; secret: boolean; hint: string | null };
type Setup = { key: string; name: string; callbackUrl: string | null; canSetUp: boolean; extraFields: ExtraField[]; done: boolean; guideUrl: string | null };

/**
 * "Apps people asked for" (Apps section of a super admin): the Apps that need a one-time sign-in setup, most asked first, with "Set up" beside
 * each, and the names asked for that are not on the list at all. The client secret is typed into a field that is never filled back in.
 */
export default function AppsAskedPage() {
  const replacePage = useReplacePage();
  const [report, setReport] = useState<AskedReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async (): Promise<boolean> => {
    const mine = ++latest.current;
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      // Cleared only after the first wait, so a load started from an effect never sets state while the effect runs
      if (mine === latest.current) setFailed(false);
      const response = await authenticatedFetch('/api/admin/app-asks');
      if (mine !== latest.current) return true;
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return true;
      }
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as AskedReport;
      if (mine === latest.current) setReport(next);
      return true;
    } catch {
      if (mine === latest.current) setFailed(true);
      return false;
    }
  }, [replacePage]);

  useEffect(() => {
    load();
  }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    setRefreshNote(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/provider-apps/refresh', { method: 'POST' });
      const body = (await response.json().catch(() => null)) as { outcome?: { status?: string; count?: number; kept?: number } } | null;
      const status = body?.outcome?.status;
      setRefreshNote(
        !response.ok || status === 'failed' ? askedWords.refreshFailed : status === 'held_back' ? askedWords.refreshHeld(body?.outcome?.count, body?.outcome?.kept) : status === 'busy' ? askedWords.refreshBusy : askedWords.refreshDone,
      );
      // Only a list that was really read changes names and what needs setup: the report is read again then, not after a held back, busy or failed read
      if (response.ok && status === 'refreshed') await load();
    } catch {
      setRefreshNote(askedWords.refreshFailed);
    } finally {
      setRefreshing(false);
    }
  };

  const opened = report?.needsSetup.find((row) => row.key === open) ?? null;

  return (
    <div className="grid min-w-0 gap-6" data-testid="apps-asked-page">
      <PageHeader
        icon={<HandHeart size={30} aria-hidden="true" />}
        title={askedWords.title}
        context={<span className="text-sm text-muted-foreground">{askedWords.intro}</span>}
        stats={
          report && (
            <Figures>
              <Figure value={report.needsSetup.filter((row) => !row.done).length.toLocaleString('en')} label="Apps need setup" />
              <Figure value={report.unknown.length.toLocaleString('en')} label="names not in the list" />
            </Figures>
          )
        }
        actions={
          <>
            <Button asChild variant="outline" className="h-11">
              <Link href="/admin/ai-providers/apps">Apps</Link>
            </Button>
            <Button variant="outline" className="h-11" onClick={refresh} disabled={refreshing} data-testid="apps-asked-refresh">
              {refreshing ? askedWords.refreshing : askedWords.refresh}
            </Button>
          </>
        }
      />
      {refreshNote && (
        <p role="status" className="text-sm text-muted-foreground" data-testid="apps-asked-refresh-note">
          {refreshNote}
        </p>
      )}

      {failed ? (
        <LoadError label="the Apps people asked for" retry={load} />
      ) : !report ? (
        <LoadingRows label="the Apps people asked for" rows={4} />
      ) : (
        <>
          <section aria-labelledby="asked-setup" className="min-w-0" data-testid="apps-asked-setup">
            <SectionHeader id="asked-setup" title={askedWords.needsSetupTitle} count={report.needsSetup.length} />
            <div className="grid min-w-0 gap-0.5">
              {report.needsSetup.map((row) => (
                <div key={row.key} className={styles.row} data-testid={`apps-asked-row-${row.key}`}>
                  <div className={styles.rowText}>
                    <strong className="text-sm font-semibold leading-snug">{row.name}</strong>
                    <StatLine items={[...askedLine(row), row.done ? askedWords.done : row.setupKind === 'oauth' ? askedWords.needs : askedWords.needsOther]} />
                  </div>
                  <div className={styles.aside}>
                    {row.setupKind === 'oauth' ? (
                      <Button className="h-11" variant={row.done ? 'outline' : 'default'} onClick={() => setOpen(row.key)} data-testid={`apps-asked-setup-${row.key}`}>
                        {row.done ? askedWords.setUpAgain : askedWords.setUp}
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
            {report.needsSetup.length === 0 && <p className="text-sm text-muted-foreground">{askedWords.nothingAsked}</p>}
          </section>

          <section aria-labelledby="asked-unknown" className="min-w-0" data-testid="apps-asked-unknown">
            <SectionHeader id="asked-unknown" title={askedWords.unknownTitle} count={report.unknown.length} />
            <div className="grid min-w-0 gap-0.5">
              {report.unknown.map((row) => (
                <div key={row.name} className={styles.row} data-testid="apps-asked-unknown-row">
                  <div className={styles.rowText}>
                    <strong className="text-sm font-semibold leading-snug">{row.name}</strong>
                    <StatLine items={[askedBy(row.people)]} />
                  </div>
                </div>
              ))}
            </div>
            {report.unknown.length === 0 && <p className="text-sm text-muted-foreground">{askedWords.nothingUnknown}</p>}
          </section>
        </>
      )}

      <Sheet open={opened !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <SheetContent side="bottom" data-testid="apps-asked-sheet">
          {opened && (
            <SetupSheet
              key={opened.key}
              row={opened}
              onClose={() => setOpen(null)}
              onSaved={() => {
                void load();
              }}
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** "Set up <App> sign-in": the address to register, the client ID and secret, "Save and test". The secret is never shown again. */
function SetupSheet({ row, onClose, onSaved }: { row: Row; onClose: () => void; onSaved: () => void }) {
  const [info, setInfo] = useState<Setup | null | 'failed'>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  // What else the provider asks for this App (rare), by name
  const [extra, setExtra] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch(`/api/admin/provider-apps/${encodeURIComponent(row.key)}/setup`);
        if (!response.ok) throw new Error('load');
        const body = (await response.json()) as Setup;
        if (alive) setInfo(body);
      } catch {
        if (alive) setInfo('failed');
      }
    })();
    return () => {
      alive = false;
    };
  }, [row.key]);

  const copy = async () => {
    if (info && info !== 'failed' && info.callbackUrl) {
      try {
        await navigator.clipboard.writeText(info.callbackUrl);
        setCopied(true);
      } catch {
        // The address is shown to select by hand
      }
    }
  };

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/provider-apps/${encodeURIComponent(row.key)}/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, clientSecret, ...(info && info !== 'failed' && info.extraFields.length > 0 ? { extra } : {}) }),
      });
      const body = (await response.json().catch(() => null)) as { ok?: boolean; readyFor?: number; message?: string } | null;
      if (response.ok && body?.ok) {
        // The secret leaves the screen the moment it is saved
        setClientSecret('');
        setClientId('');
        setExtra({});
        setMessage({ ok: true, text: askedWords.saved(body.readyFor ?? 0) });
        onSaved();
        return;
      }
      setMessage({ ok: false, text: body?.message ?? 'Could not save. Try again.' });
    } catch {
      setMessage({ ok: false, text: 'Could not save. Try again.' });
    } finally {
      setSaving(false);
    }
  };

  const ready = info !== null && info !== 'failed';
  const extraFields = ready ? info.extraFields : [];
  const filled = !!clientId.trim() && !!clientSecret.trim() && extraFields.every((field) => !!extra[field.name]?.trim());
  return (
    <div className="grid gap-4 pb-2" data-testid="apps-asked-setup-sheet">
      <div className="grid gap-1">
        <SheetTitle className="text-2xl font-bold">Set up {row.name} sign-in</SheetTitle>
        <SheetDescription>{askedWords.oneTime}</SheetDescription>
      </div>
      {info === null && <p className="text-sm text-muted-foreground">Loading…</p>}
      {info === 'failed' && <p role="alert" className="text-sm text-destructive">Could not read what this App needs. Close this and try again.</p>}
      {ready && !info.canSetUp && <p className="text-sm text-muted-foreground">{askedWords.cannotHere}</p>}
      {ready && info.canSetUp && (
        <>
          <ol className="grid list-decimal gap-1 pl-5 text-sm">
            <li>
              {askedWords.stepOpen}
              {info.guideUrl && (
                <>
                  {' '}
                  <a className="inline-flex items-center gap-1 font-semibold text-primary" href={info.guideUrl} target="_blank" rel="noreferrer">
                    Open <ExternalLink size={13} aria-hidden="true" />
                  </a>
                </>
              )}
            </li>
            <li>{askedWords.stepAddress}</li>
          </ol>
          {info.callbackUrl ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-dashed bg-muted/40 px-3 py-2 text-sm" data-testid="apps-asked-callback">
              <code className="min-w-0 break-all select-all">{info.callbackUrl}</code>
              <Button type="button" variant="outline" size="sm" onClick={copy} aria-label="Copy the return address">
                <Copy size={14} aria-hidden="true" className="mr-1" />
                {copied ? askedWords.copied : askedWords.copy}
              </Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground" data-testid="apps-asked-no-callback">{askedWords.noAddress}</p>
          )}
          <div className="grid gap-1">
            <Label htmlFor="apps-asked-client-id">{askedWords.clientId}</Label>
            <Input id="apps-asked-client-id" value={clientId} onChange={(event) => setClientId(event.target.value)} autoComplete="off" spellCheck={false} maxLength={1000} data-testid="apps-asked-client-id" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="apps-asked-client-secret">{askedWords.clientSecret}</Label>
            {/* Write only: a password field that autofill leaves alone, never filled back in from anywhere */}
            <Input id="apps-asked-client-secret" type="password" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} autoComplete="new-password" spellCheck={false} maxLength={1000} data-testid="apps-asked-client-secret" />
            <p className="text-xs text-muted-foreground">{askedWords.secretNote}</p>
          </div>
          {extraFields.map((field) => (
            <div className="grid gap-1" key={field.name}>
              <Label htmlFor={`apps-asked-extra-${field.name}`}>{field.label}</Label>
              <Input
                id={`apps-asked-extra-${field.name}`}
                type={field.secret ? 'password' : 'text'}
                value={extra[field.name] ?? ''}
                onChange={(event) => setExtra((now) => ({ ...now, [field.name]: event.target.value }))}
                autoComplete={field.secret ? 'new-password' : 'off'}
                spellCheck={false}
                maxLength={1000}
                data-testid={`apps-asked-extra-${field.name}`}
              />
              {field.hint && <p className="text-xs text-muted-foreground">{field.hint}</p>}
            </div>
          ))}
        </>
      )}
      {message && (
        <p role={message.ok ? 'status' : 'alert'} className={message.ok ? 'text-sm' : 'text-sm text-destructive'} data-testid="apps-asked-message">
          {message.text}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="outline" className="h-11" onClick={onClose} disabled={saving}>
          {message?.ok ? 'Close' : 'Cancel'}
        </Button>
        {ready && info.canSetUp && !message?.ok && (
          <Button className="h-11" onClick={save} disabled={saving || !filled} data-testid="apps-asked-save">
            {saving ? askedWords.saving : askedWords.save}
          </Button>
        )}
      </div>
    </div>
  );
}
