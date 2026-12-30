'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Download, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/client-auth';
import { isInsideFrame } from '@/lib/orbit-frame';
import { cn } from '@/lib/utils';
import { accountCopy, dayOf, sizeOf } from './account-copy';
import { SectionHeader } from './ds';
import { FormSheet } from './form-sheet';
import LeavingPage from './leaving-page';
import { ListGroup, ListRow } from './shell/list-row';

interface Shared {
  id: string;
  kind: 'universe' | 'brick';
  name: string;
  people: number;
  /** A Brick with a computer can only be deleted, not handed on. */
  computer?: boolean;
}

interface Account {
  file: 'none' | 'making' | 'ready' | 'failed';
  fileSize: number | null;
  fileUntil: string | null;
  blocked: Shared[];
  undoDays: number;
  language: string | null;
  administrator: boolean;
  signInHost: string | null;
}

/** What the person signs in again for: each sign-in is good for one of these, once. */
type Purpose = 'file' | 'download' | 'delete';
type Step = 'again' | 'file' | 'shared' | 'delete' | 'admin';
type Problem = 'popups' | 'failed' | null;

const PURPOSES: Purpose[] = ['file', 'download', 'delete'];
const DAY_MS = 24 * 60 * 60 * 1000;

const readAccount = async (): Promise<Account | null> => {
  const response = await authenticatedFetch('/api/me/account');
  if (!response.ok) return null;
  const found = (await response.json()) as Account | null;
  // Anything else is not the account: the two rows stay away rather than break the page they sit on
  return found && typeof found.undoDays === 'number' && Array.isArray(found.blocked) ? found : null;
};

const post = (url: string, body: object) => authenticatedFetch(url, { method: 'POST', body: JSON.stringify(body) });

function Lines({ items }: { items: string[] }) {
  return (
    <ul className="grid gap-2 text-[15px] leading-snug">
      {items.map((item) => (
        <li key={item} className="flex gap-2.5"><i aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-foreground/40" />{item}</li>
      ))}
    </ul>
  );
}

function Choice({ on, onPick, title, line }: { on: boolean; onPick: () => void; title: string; line: string }) {
  return (
    <label className={cn('flex w-full cursor-pointer items-center gap-3 rounded-2xl border px-4 py-3 text-start has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring', on ? 'border-primary bg-primary/10' : 'border-border')}>
      <input type="radio" name="messages" className="sr-only" checked={on} onChange={onPick} />
      <span aria-hidden="true" className={cn('grid h-5 w-5 shrink-0 place-items-center rounded-full border-2', on ? 'border-primary' : 'border-foreground/40')}>{on && <i className="h-2.5 w-2.5 rounded-full bg-primary" />}</span>
      <span className="grid gap-0.5"><b className="text-[15px] font-semibold leading-tight">{title}</b><small className="text-[13px] leading-snug text-muted-foreground">{line}</small></span>
    </label>
  );
}

/** "Download my data" and "Delete my account", at the foot of You (Orbit #508, #509). */
export function YourAccount() {
  const [account, setAccount] = useState<Account | null>(null);
  const [step, setStep] = useState<Step | null>(null);
  const [purpose, setPurpose] = useState<Purpose>('file');
  const [messages, setMessages] = useState<'keep' | 'erase' | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [goneAt, setGoneAt] = useState<string | null>(null);
  // The one-time proof of the last sign-in, and what it was for
  const proof = useRef<{ purpose: Purpose; value: string } | null>(null);
  const wanted = useRef<Purpose | null>(null);
  const popup = useRef<Window | null>(null);

  const refresh = useCallback(async () => {
    const found = await readAccount().catch(() => null);
    if (found) setAccount(found);
    return found;
  }, []);

  const close = useCallback(() => {
    wanted.current = null;
    proof.current = null;
    setStep(null);
    setMessages(null);
    setProblem(null);
    setBusy(false);
    setWaiting(false);
  }, []);

  const signInFirst = useCallback((next: Purpose) => {
    setPurpose(next);
    setProblem(null);
    setWaiting(false);
    setStep('again');
  }, []);

  const download = useCallback(async (value: string) => {
    setDownloading(true);
    try {
      const response = await post('/api/me/account/file/download', { proof: value });
      if (!response.ok) throw new Error('refused');
      const address = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = address;
      link.download = 'universe-my-data.zip';
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(address), 60_000);
      close();
    } catch {
      setProblem('failed');
      setWaiting(false);
      setStep('again');
    }
    setDownloading(false);
    await refresh();
  }, [close, refresh]);

  const confirmed = useCallback((of: Purpose, value: string, found: Account) => {
    wanted.current = null;
    proof.current = { purpose: of, value };
    setPurpose(of);
    setProblem(null);
    setWaiting(false);
    if (of === 'download') {
      setStep(null);
      void download(value);
    } else if (of === 'file') setStep('file');
    else setStep(found.blocked.length > 0 ? 'shared' : 'delete');
  }, [download]);

  useEffect(() => {
    void refresh().then((found) => {
      // Back from signing in in this same tab (no window to answer): the proof is after the #, and leaves the address at once
      const answer = new URLSearchParams(window.location.hash.slice(1));
      const value = answer.get('confirmed');
      const of = answer.get('purpose') as Purpose;
      if (!value || !PURPOSES.includes(of)) return;
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
      if (found) confirmed(of, value, found);
    });
  }, [refresh, confirmed]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || !account) return;
      const data = event.data as { type?: unknown; purpose?: unknown; proof?: unknown } | null;
      if (data?.type !== 'universe-account-confirmed' || typeof data.proof !== 'string') return;
      if (!wanted.current || data.purpose !== wanted.current) return;
      confirmed(wanted.current, data.proof, account);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [account, confirmed]);

  async function signInAgain() {
    // Opened at the tap itself, or the browser blocks it
    popup.current = window.open('about:blank', 'universe-confirm', 'popup,width=480,height=720');
    if (!popup.current && isInsideFrame()) return setProblem('popups');
    setProblem(null);
    setBusy(true);
    wanted.current = purpose;
    try {
      const response = await post('/api/me/account/confirm', { purpose });
      if (!response.ok) throw new Error('refused');
      const { url } = (await response.json()) as { url: string };
      // Cancelled while the address was on its way
      if (wanted.current !== purpose) return popup.current?.close();
      if (popup.current) popup.current.location.href = url;
      else window.location.assign(url);
      setWaiting(true);
    } catch {
      popup.current?.close();
      setProblem('failed');
    }
    setBusy(false);
  }

  /** The sign-in ran out, or was for something else: once more. */
  const expired = () => {
    proof.current = null;
    signInFirst(purpose);
  };

  async function makeFile() {
    setBusy(true);
    setProblem(null);
    try {
      const response = await post('/api/me/account/file', { proof: proof.current?.value });
      if (response.status === 403) expired();
      else if (!response.ok) setProblem('failed');
      else {
        setAccount((now) => now && { ...now, file: 'making' });
        close();
      }
    } catch {
      setProblem('failed');
    }
    setBusy(false);
  }

  async function remove() {
    if (!messages) return;
    setBusy(true);
    setProblem(null);
    try {
      const response = await post('/api/me/account/deletion', { proof: proof.current?.value, messages });
      const answer = (await response.json().catch(() => null)) as { goneOn?: string; code?: string; blocked?: Shared[] } | null;
      if (response.ok && answer?.goneOn) setGoneAt(answer.goneOn);
      else if (answer?.code === 'sign_in_again') expired();
      else if (answer?.code === 'administrator') setStep('admin');
      else if (answer?.code === 'shared') {
        setAccount((now) => now && { ...now, blocked: answer.blocked ?? [] });
        setStep('shared');
      } else setProblem('failed');
    } catch {
      setProblem('failed');
    }
    setBusy(false);
  }

  // Asked: every page has ended, so the closing screen covers the whole of Orbit
  if (goneAt) {
    return createPortal(
      <div className="fixed inset-0 z-[9999] overflow-auto bg-background">
        <LeavingPage dueAt={goneAt} language={account?.language} />
      </div>,
      document.body,
    );
  }
  if (!account) return null;
  const { t, dir, lang } = accountCopy(account.language);
  const goneOn = dayOf(new Date(Date.now() + account.undoDays * DAY_MS), lang);
  const fileLine = downloading
    ? t.getting
    : account.file === 'ready'
      ? t.fileReady(dayOf(account.fileUntil ?? new Date(), lang), sizeOf(account.fileSize ?? 0, lang))
      : { none: t.fileNone, making: t.fileMaking, failed: t.fileFailed }[account.file];
  const fileTap = account.file === 'making' || downloading ? undefined : () => signInFirst(account.file === 'ready' ? 'download' : 'file');
  const two = (left: ReactNode, right: ReactNode) => <div className="grid grid-cols-2 gap-3">{left}{right}</div>;
  const quiet = (label: string) => <Button variant="outline" className="h-12 rounded-full" onClick={close}>{label}</Button>;
  const wrong = problem && <p role="alert" className="text-sm text-destructive">{problem === 'popups' ? t.popups : t.failed}</p>;
  const sheet = { dir, lang, onOpenChange: close };

  return (
    <section aria-labelledby="account-heading" data-testid="your-account" dir={dir} lang={lang}>
      <SectionHeader id="account-heading" title={t.section} />
      <ListGroup>
        <ListRow
          icon={Download}
          title={t.file}
          subtitle={<span className="whitespace-normal">{fileLine}</span>}
          onClick={fileTap}
          trailing={account.file === 'ready' && !downloading ? <span className="rounded-full bg-foreground px-4 py-2 text-sm font-semibold text-background">{t.get}</span> : undefined}
        />
        <ListRow icon={Trash2} title={t.del} subtitle={<span className="whitespace-normal">{t.delLine(account.undoDays)}</span>} onClick={() => (account.administrator ? setStep('admin') : signInFirst('delete'))} />
      </ListGroup>

      <FormSheet {...sheet} open={step === 'again'} title={t.again} description="">
        <p className="text-[15px] leading-snug text-muted-foreground">{purpose === 'delete' ? t.againDel : t.againFile}</p>
        {waiting && <p role="status" className="text-sm">{t.waiting}</p>}
        {wrong}
        {two(quiet(t.cancel), <Button className="h-12 rounded-full" disabled={busy} onClick={signInAgain}>{t.signIn}</Button>)}
      </FormSheet>

      <FormSheet {...sheet} open={step === 'file'} title={t.file} description={t.fileDescription}>
        <Lines items={t.fileItems} />
        <p className="text-sm text-muted-foreground">{t.fileNote}</p>
        {wrong}
        {two(quiet(t.cancel), <Button className="h-12 rounded-full" disabled={busy} onClick={makeFile}>{t.make}</Button>)}
      </FormSheet>

      <FormSheet {...sheet} open={step === 'shared'} title={t.sharedTitle} description={t.sharedText}>
        <ListGroup>
          {account.blocked.map((thing) => (
            <ListRow
              key={thing.id}
              href={thing.kind === 'universe' ? `/admin/universes/${thing.id}` : `/admin/bots/${thing.id}`}
              title={thing.name}
              subtitle={<span className="whitespace-normal">{thing.kind === 'universe' ? t.universe(thing.people) : t.brick(thing.people)}{thing.computer && <><br />{t.brickComputer}</>}</span>}
            />
          ))}
        </ListGroup>
        <Button variant="outline" className="h-12 rounded-full" onClick={close}>{t.done}</Button>
      </FormSheet>

      <FormSheet {...sheet} open={step === 'admin'} title={t.adminTitle} description={t.adminText}>
        <Button variant="outline" className="h-12 rounded-full" onClick={close}>{t.close}</Button>
      </FormSheet>

      <FormSheet {...sheet} open={step === 'delete'} title={t.title} description={t.gone(goneOn)}>
        <Lines items={t.goneItems} />
        <div role="radiogroup" aria-labelledby="messages-choice" className="grid gap-2">
          <h3 id="messages-choice" className="text-[15px] font-semibold">{t.messages}</h3>
          <Choice on={messages === 'keep'} onPick={() => setMessages('keep')} title={t.keep} line={t.keepLine} />
          <Choice on={messages === 'erase'} onPick={() => setMessages('erase')} title={t.erase} line={t.eraseLine} />
        </div>
        <p className="text-sm leading-snug">{t.address}</p>
        <p className="text-sm leading-snug text-muted-foreground">{t.stays(account.signInHost)} {t.older}</p>
        {account.file === 'making' ? (
          <p role="status" className="text-sm font-semibold">{t.fileMaking}</p>
        ) : (
          <button type="button" className="justify-self-start text-sm font-semibold underline underline-offset-4" onClick={() => signInFirst(account.file === 'ready' ? 'download' : 'file')}>{t.first}</button>
        )}
        {wrong}
        {two(quiet(t.keepAccount), <Button variant="destructive" className="h-12 rounded-full" disabled={!messages || busy} onClick={remove}>{t.del}</Button>)}
        <p className="text-center text-xs text-muted-foreground">{messages ? t.undo(goneOn) : t.pick}</p>
      </FormSheet>
    </section>
  );
}
