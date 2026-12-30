'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AppWindow, CircleCheck, ExternalLink, Loader2, Monitor, ZapOff, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LoadError, LoadingRows, PageHeader } from '../components/ds';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { useToast } from '@/components/ui/toast';
import type { Stop, Working } from '@/lib/stops';

/**
 * What works and what has stopped. Each stop says what broke, who it reaches, what fixes it and what happens next, with one
 * button to the fix. Nothing on this page can stop anything. Super admins only.
 */

interface Status {
  checkedAt: string;
  stops: Stop[];
  working: Working[];
  checked: string[];
  missing: string[];
  lastFullAt: string | null;
  said?: string | null;
}

const REFRESH_MS = 30_000;
const NUMBERS = ['one', 'two', 'three', 'four', 'five'];
const WORKING_ICON: Record<string, LucideIcon> = { computers: Monitor, instant: AppWindow };

export function statusTitle(stops: number, incomplete = false): string {
  if (incomplete) return 'Status incomplete';
  if (stops === 0) return 'No problems found';
  const number = NUMBERS[stops - 1] ?? String(stops);
  return `${number.charAt(0).toUpperCase()}${number.slice(1)} ${stops === 1 ? 'problem' : 'problems'} found`;
}

/** This long without a fresh answer and what is on screen is old. */
const OLD_AFTER_MS = 4 * REFRESH_MS;
/** A read that has not answered by now is given up, so the next one can be made. */
const GIVE_UP_MS = 2 * REFRESH_MS;

/** The time, or the day and time when it is not today, in the viewer's own time. */
function clock(at: string | null): string | null {
  if (!at) return null;
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return when.toDateString() === new Date().toDateString() ? time : `${when.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

const peopleWords = (people: number): string => (people === 0 ? 'Nobody yet.' : people === 1 ? '1 person. Their Brick can’t use it for now.' : `${people.toLocaleString()} people. Their Bricks can’t use it for now.`);

/** How long ago the page last looked. */
function ago(at: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000);
  if (!(minutes >= 1)) return 'just now';
  return minutes === 1 ? 'a minute ago' : `${minutes} minutes ago`;
}

/** Where the viewer's own day began, so "today" on the page is their today. */
const startOfToday = (): string => new Date(new Date().setHours(0, 0, 0, 0)).toISOString();

export function readStatus(answer: unknown): Status | null {
  const value = answer as Partial<Status> | null;
  return value && Array.isArray(value.stops) && Array.isArray(value.working) && Array.isArray(value.checked) && Array.isArray(value.missing) && typeof value.checkedAt === 'string' ? (value as Status) : null;
}

/** "tomorrow" was said for a day that may since have come, in the viewer's own time. */
export const afterWords = (stop: Pick<Stop, 'after' | 'tomorrowAt'>, now = new Date()): string =>
  stop.tomorrowAt && new Date(stop.tomorrowAt).toDateString() === now.toDateString() ? stop.after.replace('tomorrow', 'later today') : stop.after;

function Column({ label, children }: { label: string; children: string }) {
  return (
    <div className="grid min-w-0 content-start gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-semibold leading-snug">{children}</dd>
    </div>
  );
}

function StopCard({ stop, busy, run }: { stop: Stop; busy: string | null; run: (stop: Stop, action: string) => void }) {
  const at = clock(stop.since);
  const retry = clock(stop.retryAt);
  const main = stop.link ? 'link' : stop.action;
  const spinner = (action: string) => busy === `${stop.key}:${action}` && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />;
  return (
    <section className="grid min-w-0 gap-4 rounded-[22px] border border-amber-500/40 bg-amber-500/5 p-4 sm:p-6" data-testid={`stop-${stop.key}`} aria-labelledby={`stop-${stop.key}-title`}>
      <div className="flex min-w-0 items-start gap-4">
        <span aria-hidden="true" className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-amber-500/15 text-amber-500">
          <ZapOff className="h-5 w-5" />
        </span>
        <div className="grid min-w-0 gap-1.5">
          <h2 id={`stop-${stop.key}-title`} className="orbit-display text-lg leading-tight">
            {stop.title}
          </h2>
          <p className="max-w-prose text-sm leading-relaxed">
            {at ? `Since ${at}. ` : ''}
            {stop.cause}
          </p>
        </div>
      </div>
      <dl className="grid min-w-0 gap-3 sm:grid-cols-3 sm:gap-6">
        <Column label="Who notices">{stop.who ?? peopleWords(stop.people)}</Column>
        <Column label="What fixes it">{stop.jobsWaiting ? `${stop.fix} ${stop.jobsWaiting === 1 ? '1 job is' : `${stop.jobsWaiting} jobs are`} waiting and will carry on.` : stop.fix}</Column>
        <Column label="After that">{retry ? `${stop.after} Next try after ${retry}.` : afterWords(stop)}</Column>
      </dl>
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap">
        {stop.link &&
          (stop.link.href.startsWith('https://') ? (
            <Button asChild className="h-11">
              <a href={stop.link.href} target="_blank" rel="noreferrer">
                {stop.link.label}
                <ExternalLink aria-hidden="true" className="ml-2 h-4 w-4" />
              </a>
            </Button>
          ) : (
            <Button asChild className="h-11">
              <Link href={stop.link.href}>{stop.link.label}</Link>
            </Button>
          ))}
        {stop.action && (
          <Button variant={main === stop.action ? 'default' : 'outline'} className="h-11" disabled={busy !== null} onClick={() => run(stop, stop.action as string)}>
            {spinner(stop.action)}
            {stop.action === 'try-again' ? 'Try again now' : 'Start again'}
          </Button>
        )}
        <Button variant="outline" className="h-11" disabled={busy !== null} onClick={() => run(stop, 'explain')}>
          {spinner('explain')}
          Ask my Brick to explain
        </Button>
      </div>
    </section>
  );
}

function checkedLine(status: Status, old: boolean): string {
  if (!old && status.missing.length === 0) return [`Checked ${ago(status.checkedAt)}`, status.checked.join(' and ')].filter(Boolean).join(' · ');
  const full = clock(old && status.missing.length === 0 ? status.checkedAt : status.lastFullAt);
  const waiting = `Still waiting for ${old ? 'Universe' : status.missing.join(' and ')}`;
  return full ? `Last successful check ${full} · ${waiting}` : waiting;
}

export default function StatusPage() {
  const replacePage = useReplacePage();
  const { addToast } = useToast();
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  // When what is on screen arrived, and the time as of the last tick: together, how old it is
  const [receivedAt, setReceivedAt] = useState(0);
  const [now, setNow] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  // Only an answer newer than what was asked after it is shown, so a slow read never puts back what a button changed
  const latest = useRef(0);
  // One read at a time: a slow one is waited for, never overtaken by the next
  const reading = useRef(false);
  // Nothing is asked while a button's change is on its way: an ask made then could answer with what the change replaced
  const acting = useRef(false);

  const show = useCallback((next: Status) => {
    setStatus(next);
    setFailed(false);
    setReceivedAt(Date.now());
    setNow(Date.now());
  }, []);

  const load = useCallback(async () => {
    if (reading.current || acting.current) return;
    reading.current = true;
    const mine = ++latest.current;
    const giveUp = new AbortController();
    const limit = setTimeout(() => giveUp.abort(), GIVE_UP_MS);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/stops?today=${encodeURIComponent(startOfToday())}`, { signal: giveUp.signal });
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return;
      }
      const next = response.ok ? readStatus(await response.json()) : null;
      if (!next) throw new Error('load');
      if (mine !== latest.current) return;
      show(next);
    } catch {
      if (mine === latest.current) setFailed(true);
    } finally {
      clearTimeout(limit);
      reading.current = false;
    }
  }, [replacePage, show]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      setNow(Date.now());
      void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function run(stop: Stop, action: string) {
    setBusy(`${stop.key}:${action}`);
    // Whatever was asked before this is out of date from now
    acting.current = true;
    const mine = ++latest.current;
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/stops?today=${encodeURIComponent(startOfToday())}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: stop.key, action }) });
      const next = response.ok ? readStatus(await response.json()) : null;
      if (!next) throw new Error('action');
      if (mine === latest.current) show(next);
      if (next.said) addToast({ description: next.said, duration: 4000 });
    } catch {
      addToast({ description: 'That didn’t work. Try again.', variant: 'error' });
      acting.current = false;
      void load();
    } finally {
      acting.current = false;
      setBusy(null);
    }
  }

  // Old: nothing fresh has arrived for a while. Incomplete: it answers, but a check did not
  const old = !!status && now - receivedAt >= OLD_AFTER_MS;
  const incomplete = old || !!status?.missing.length;

  return (
    <div className="grid min-w-0 gap-4">
      <PageHeader title={status ? statusTitle(status.stops.length, incomplete) : 'Status'} context={status ? <span>{checkedLine(status, old)}</span> : undefined} />
      {failed && <LoadError label="what is working" retry={() => void load()} />}
      {!status ? (
        !failed && <LoadingRows label="what is working" rows={4} />
      ) : (
        <>
          {status.stops.map((stop) => (
            <StopCard key={stop.key} stop={stop} busy={busy} run={(one, action) => void run(one, action)} />
          ))}
          {status.working.length > 0 && (
            <ul className="grid min-w-0 rounded-[22px] border border-border bg-card px-4">
              {status.working.map((row) => {
                const Icon = WORKING_ICON[row.key] ?? AppWindow;
                return (
                  <li key={row.key} className="flex min-w-0 items-center gap-3 border-b border-border py-3.5 last:border-0" data-testid={`working-${row.key}`}>
                    <span aria-hidden="true" className={`grid h-10 w-10 shrink-0 place-items-center rounded-full ${row.proven ? 'bg-green-500/10 text-green-500' : 'bg-muted text-muted-foreground'}`}>
                      <Icon className="h-4 w-4" />
                    </span>
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <strong className="text-sm font-semibold leading-snug">{row.name}</strong>
                      <span className="text-xs leading-snug text-muted-foreground">{row.proven ? `Working. ${row.detail}` : row.detail}</span>
                    </span>
                    {row.proven && <CircleCheck aria-hidden="true" className="h-5 w-5 shrink-0 text-green-500" />}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
