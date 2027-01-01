'use client';

import { useState } from 'react';
import { CircleAlert, CircleCheck, KeyRound, Loader2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { DEFAULT_KEY_HEADER, GOOGLE_KEY_HEADER, isGoogleApi } from '@/lib/mcp/key-header';
import { KEY_SAVE_LIMIT_MS, MCP_REQUEST_MS } from '@/lib/mcp/test-result';
import type { McpServer } from './app-card';
import type { AppCardWords } from './app-card-words';

/** `unchecked`: saved, with no result of a check to show. `unknown`: neither the save's answer nor the App could be read. */
type Outcome = 'refused' | 'accepted' | 'cant-tell' | 'silent' | 'unchecked' | 'unknown' | null;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.toLowerCase();

/** This long after a save was sent Orbit writes nothing more for it: its own limit, and one request's time to send and write. */
const SETTLED_MS = KEY_SAVE_LIMIT_MS + MCP_REQUEST_MS;

/** A save whose answer was lost: when the key was last saved before it, when it was sent, and whether Orbit is done with it. */
type Lost = { before: string | null; sentAt: number; ended: boolean };

const FIELD = 'h-[52px] rounded-2xl px-4 text-base';

/**
 * Replace the key of a Brick's own app, without removing the app: the new key (and the header it goes under) is checked first, and one
 * the app refuses is not saved. The key box may stay empty to keep the saved key and change only the header name.
 */
export function ReplaceKeySheet({ botId, server, words, arabic, onClose }: { botId: string; server: McpServer; words: AppCardWords; arabic: boolean; onClose: (changed: boolean) => void }) {
  const apiKey = server.authType === 'api-key';
  // The header as last saved: what an edit is compared with
  const [start, setStart] = useState(server.keyHeader || DEFAULT_KEY_HEADER);
  const [key, setKey] = useState('');
  const [header, setHeader] = useState(start);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [error, setError] = useState<string | null>(null);
  const [typedKeyRefused, setTypedKeyRefused] = useState(false);
  const [saved, setSaved] = useState(false);
  // Kept once an answer was lost: the card behind is then read again on closing, whatever was found
  const [lost, setLost] = useState<Lost | null>(null);

  const google = apiKey && isGoogleApi(server.serverUrl);
  const suggest = google && !same(header, GOOGLE_KEY_HEADER);
  const changed = !!key.trim() || (apiKey && !!header.trim() && !same(header, start));
  const finished = outcome === 'accepted' || outcome === 'cant-tell' || outcome === 'silent' || outcome === 'unchecked';
  const close = () => onClose(saved || !!lost);

  const edit = (set: (value: string) => void) => (value: string) => {
    set(value);
    setOutcome(null);
    setError(null);
  };

  /** This App as Orbit has it now, or null when that can't be read. Asks Orbit only, never the App. */
  async function readApp(): Promise<McpServer | null> {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers`);
      if (!response.ok) return null;
      const list = (await response.json()) as McpServer[];
      return list.find((one) => one.id === server.id) ?? null;
    } catch {
      return null;
    }
  }

  function keptSaved() {
    setSaved(true);
    if (apiKey && header.trim()) setStart(header.trim());
  }

  /** The save's answer never arrived, and it may have been written all the same, or be about to: the App says which. */
  async function look({ before, sentAt, ended }: Lost) {
    const now = await readApp();
    if (!now) {
      setOutcome('unknown');
      return;
    }
    if ((now.reconnectedAt ?? null) === before) {
      // Unchanged proves nothing while Orbit may still be checking the key
      const settled = ended || Date.now() - sentAt >= SETTLED_MS;
      setOutcome(settled ? null : 'unknown');
      if (settled) setError(words.saveFailed);
      return;
    }
    keptSaved();
    // Only a check made since that save is about this key
    const result = Date.parse(now.lastTestedAt ?? '') >= Date.parse(now.reconnectedAt ?? '') ? now.lastTestResult : null;
    setOutcome(!result ? 'unchecked' : result.check === 'accepted' ? 'accepted' : result.success ? 'cant-tell' : 'silent');
  }

  async function lookAgain() {
    if (!lost) return;
    setBusy(true);
    await look(lost);
    setBusy(false);
  }

  async function save() {
    setBusy(true);
    setOutcome(null);
    setError(null);
    const known = await readApp();
    const before = (known ? known.reconnectedAt : server.reconnectedAt) ?? null;
    const sentAt = Date.now();
    // Orbit's own error answers the request: nothing more is written after it
    let ended = false;
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${server.id}/key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(key.trim() ? { key: key.trim() } : {}), ...(apiKey ? { header: header.trim() } : {}) }),
      });
      const data = await response.json().catch(() => null);
      // A server error can come after the key was written, so like an answer that can't be read it says nothing
      ended = response.status === 500 && typeof data?.error === 'string';
      if (!data || response.status >= 500 || (response.ok && typeof data.saved !== 'boolean')) throw new Error('unreadable');
      if (!response.ok) {
        setError(data.code === 'needs-https' ? words.needsHttps : (data.error ?? words.saveFailed));
        return;
      }
      if (data.saved) keptSaved();
      // Not saved, though not refused: the app answered with an error, so nothing is known about the key
      if (!data.saved && data.check !== 'refused') {
        setError(key.trim() ? `${words.saveFailed} ${words.oldKeyKept}` : words.saveFailed);
        return;
      }
      if (!data.saved || data.check === 'refused') {
        setTypedKeyRefused(!data.saved && !!key.trim());
        setOutcome('refused');
      } else if (data.check === 'accepted') setOutcome('accepted');
      else setOutcome(data.success ? 'cant-tell' : 'silent');
    } catch {
      setLost({ before, sentAt, ended });
      await look({ before, sentAt, ended });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && close()}>
      <DialogContent dir={arabic ? 'rtl' : undefined} lang={arabic ? 'ar' : undefined} className="content-start gap-0 sm:max-w-[430px]">
        <div className="flex items-center justify-between gap-3">
          <DialogTitle className="text-xl">{words.replaceKey}</DialogTitle>
          <button type="button" aria-label={words.close} onClick={close} disabled={busy} className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-muted hover:bg-muted/70">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <DialogDescription className="text-[15px]">
          <bdi>{server.name}</bdi>
        </DialogDescription>

        <form
          className="grid min-w-0"
          onSubmit={(event) => {
            event.preventDefault();
            if (changed && !busy && !finished && outcome !== 'unknown') void save();
          }}
        >
          <Label htmlFor="replace-key" className="mb-2 mt-5 text-[15px] font-semibold">
            {words.newKey}
          </Label>
          <div className="relative">
            <KeyRound className="absolute start-4 top-[17px] h-[18px] w-[18px] text-muted-foreground" aria-hidden="true" />
            <Input id="replace-key" type="password" autoComplete="off" dir="ltr" className={cn(FIELD, 'ps-11')} placeholder={words.pasteKey} value={key} disabled={busy} onChange={(event) => edit(setKey)(event.target.value)} />
          </div>
          <p className="mt-2 text-sm leading-snug text-muted-foreground">{words.findKey}</p>

          {apiKey && (
            <>
              <Label htmlFor="replace-header" className="mb-2 mt-5 text-[15px] font-semibold">
                {words.headerName}
              </Label>
              <Input id="replace-header" autoComplete="off" spellCheck={false} dir="ltr" className={FIELD} value={header} disabled={busy} onChange={(event) => edit(setHeader)(event.target.value)} />
              {suggest ? (
                <div className="mt-2.5 flex items-center justify-between gap-3 rounded-2xl border border-[#8629fc]/40 bg-[#8629fc]/10 py-2.5 dark:border-[#a78bfa]/40 dark:bg-[#8629fc]/15 pe-2.5 ps-4 text-sm leading-snug">
                  <span>
                    {words.googleUses} <b className="whitespace-nowrap">{GOOGLE_KEY_HEADER}</b>.
                  </span>
                  <Button type="button" variant="outline" size="sm" className="h-11 shrink-0" onClick={() => edit(setHeader)(GOOGLE_KEY_HEADER)} disabled={busy}>
                    {words.useIt}
                  </Button>
                </div>
              ) : (
                google && <p className="mt-2 text-sm leading-snug text-muted-foreground">{words.googleName}</p>
              )}
            </>
          )}

          {outcome === 'refused' && (
            <div role="alert" className="mt-5 flex gap-3 rounded-2xl border border-red-500/45 bg-red-500/10 p-4">
              <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-red-600 dark:text-red-300" aria-hidden="true" />
              <div>
                <p className="text-[15px] font-semibold">{words.refusedTitle}</p>
                <p className="mt-1 text-sm leading-snug">
                  {suggest
                    ? `${words.refusedHeader(server.name)}${typedKeyRefused ? ` ${words.oldKeyKept}` : ''}`
                    : typedKeyRefused
                      ? words.newKeyRejected(server.name)
                      : words.refusedKey(server.name)}
                </p>
              </div>
            </div>
          )}
          {outcome === 'accepted' && (
            <div role="status" className="mt-5 flex gap-3 rounded-2xl border border-green-500/45 bg-green-500/10 p-4">
              <CircleCheck className="mt-0.5 h-5 w-5 shrink-0 text-green-600 dark:text-green-300" aria-hidden="true" />
              <div>
                <p className="text-[15px] font-semibold">{words.acceptedTitle}</p>
                <p className="mt-1 text-sm leading-snug">{words.acceptedLine(server.name)}</p>
              </div>
            </div>
          )}
          {(outcome === 'cant-tell' || outcome === 'silent' || outcome === 'unchecked') && (
            <div role="status" className="mt-5 flex gap-3 rounded-2xl border border-amber-500/45 bg-amber-500/10 p-4">
              <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-300" aria-hidden="true" />
              <div>
                <p className="text-[15px] font-semibold">{words.uncheckedTitle}</p>
                <p className="mt-1 text-sm leading-snug">{outcome === 'silent' ? words.uncheckedSilent(server.name) : outcome === 'unchecked' ? words.savedNotChecked : words.cantTell(server.name)}</p>
              </div>
            </div>
          )}
          {outcome === 'unknown' && (
            <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">
              {words.cantTellSaved}
            </p>
          )}
          {error && (
            <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">
              {error}
            </p>
          )}

          {finished ? (
            <Button type="button" className="mt-5 h-[52px] text-base" onClick={() => onClose(true)}>
              {words.done}
            </Button>
          ) : outcome === 'unknown' ? (
            <Button type="button" className="mt-5 h-[52px] text-base" onClick={() => void lookAgain()} disabled={busy}>
              {busy && <Loader2 className="animate-spin" aria-hidden="true" />}
              {words.lookAgain}
            </Button>
          ) : (
            <Button type="submit" className="mt-5 h-[52px] text-base" disabled={!changed || busy}>
              {busy && <Loader2 className="animate-spin" aria-hidden="true" />}
              {busy ? words.checking : words.saveAndCheck}
            </Button>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
