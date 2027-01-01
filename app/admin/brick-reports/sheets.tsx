'use client';

import React, { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { LoadError } from '../components/ds';
import { FormSheet } from '../components/form-sheet';
import { areaName } from '@/lib/report-words';
import type { CloseWay, Inbox, Level, ProblemDetail, ProblemRow, ReportKind } from './brick-reports-types';
import { closeWords, figure, kindWords, levelWords, screenWords } from './brick-reports-words';
import { LevelBars } from './Level';
import type { ListView } from './list-data';
import { headlineOf, keeps, matches, type Filters } from './row-words';
import type { Change } from './moves';
import styles from './brick-reports.module.css';

const CLOSE_WAYS: CloseWay[] = ['fixed', 'ignored', 'not_planned', 'not_a_problem', 'same_as', 'quiet'];
const KINDS: ReportKind[] = ['problem', 'cant_do', 'friction', 'idea'];

export const wayLabel = (value: CloseWay | ReportKind, ar: boolean): string => ({ ...kindWords(ar), ...closeWords(ar) } as Record<string, string>)[value];

/** The newest version a problem was first reported in, when there is an older one to tell it from. */
export const newestVersion = (rows: ProblemRow[]): string | null => rows.find((row) => row.startedInNewest)?.firstVersion ?? null;

/** A sheet reads in the reader's direction: it is drawn outside the page that says so. */
function Sheet({ ar, title, children, open, onOpenChange }: { ar: boolean; title: string; children: React.ReactNode; open: boolean; onOpenChange: (open: boolean) => void }) {
  const dir = ar ? 'rtl' : 'ltr';
  return (
    <FormSheet open={open} onOpenChange={onOpenChange} title={<span dir={dir} className="block text-lg">{title}</span>} description={<span>{title}</span>} className="overflow-y-auto [&>p]:sr-only">
      <div dir={dir} lang={ar ? 'ar-SA' : 'en-US'} className={styles.sheet}>{children}</div>
    </FormSheet>
  );
}

function Chip({ on, onClick, children, testid }: { on: boolean; onClick: () => void; children: React.ReactNode; testid?: string }) {
  return <button type="button" className={styles.chipBtn} aria-pressed={on} onClick={onClick} data-testid={testid}>{children}</button>;
}

type SheetProps = { open: boolean; onOpenChange: (open: boolean) => void; ar: boolean };

interface FilterProps {
  rows: ProblemRow[];
  view: ListView;
  newest: string | null;
  ar: boolean;
  apply: (change: Partial<ListView>) => void;
}

/** "Show only some": the part, the kind (or on Closed how it was closed) and the version, each with how many it would leave. */
export function FilterSheet({ open, onOpenChange, ...rest }: SheetProps & FilterProps) {
  return (
    <Sheet ar={rest.ar} title={screenWords(rest.ar).showSheet} open={open} onOpenChange={onOpenChange}>
      <FilterBody {...rest} done={() => onOpenChange(false)} />
    </Sheet>
  );
}

// A sheet's content is made when it opens and gone when it closes, so what is chosen in it starts afresh each time by itself
function FilterBody({ rows, view, newest, ar, apply, done }: FilterProps & { done: () => void }) {
  const t = screenWords(ar);
  const [draft, setDraft] = useState<Filters>(view);
  const closed = view.tab === 'closed';
  const count = (change: Partial<Filters>) => rows.filter((row) => keeps(row, { ...draft, ...change })).length;
  const n = (value: number) => figure(value, ar);
  // The parts with the most first, and by name where they have as many
  const held = (area: string) => rows.filter((row) => row.area === area).length;
  const parts = [...new Set(rows.map((row) => row.area))].sort((a, b) => held(b) - held(a) || areaName(a, ar).localeCompare(areaName(b, ar), ar ? 'ar' : 'en'));
  const seconds = closed ? CLOSE_WAYS.filter((way) => rows.some((row) => row.state === way)) : KINDS.filter((kind) => rows.some((row) => row.kind === kind));
  const second = closed ? draft.way : draft.kind;
  const pickSecond = (value: CloseWay | ReportKind | null): Partial<Filters> => (closed ? { way: value as CloseWay | null } : { kind: value as ReportKind | null });
  return (
    <>
      <fieldset>
        <legend>{t.part}</legend>
        <Chip on={!draft.part} onClick={() => setDraft({ ...draft, part: null })}>{t.all} {n(count({ part: null }))}</Chip>
        {parts.map((part) => <Chip key={part} on={draft.part === part} onClick={() => setDraft({ ...draft, part })} testid={`filter-part-${part}`}>{areaName(part, ar)} {n(count({ part }))}</Chip>)}
      </fieldset>
      <fieldset>
        <legend>{closed ? t.closedSection : t.kind}</legend>
        <Chip on={!second} onClick={() => setDraft({ ...draft, ...pickSecond(null) })}>{t.all} {n(count(pickSecond(null)))}</Chip>
        {seconds.filter((value) => second === value || count(pickSecond(value)) > 0).map((value) => <Chip key={value} on={second === value} onClick={() => setDraft({ ...draft, ...pickSecond(value) })} testid={`filter-kind-${value}`}>{wayLabel(value, ar)} {n(count(pickSecond(value)))}</Chip>)}
      </fieldset>
      <fieldset>
        <legend>{t.version}</legend>
        <Chip on={!draft.newSince} onClick={() => setDraft({ ...draft, newSince: false })}>{t.anyVersion}</Chip>
        {newest && <Chip on={draft.newSince} onClick={() => setDraft({ ...draft, newSince: true })} testid="filter-new">{t.newSince(newest)} {n(count({ newSince: true }))}</Chip>}
      </fieldset>
      <div className={styles.foot}>
        <button type="button" className={styles.tab} onClick={() => setDraft({ ...draft, part: null, kind: null, way: null, newSince: false })}>{t.clearAll}</button>
        <button
          type="button"
          className={`${styles.tab} ${styles.go}`}
          data-testid="filter-show"
          onClick={() => {
            apply({ part: draft.part, kind: draft.kind, way: draft.way, newSince: draft.newSince });
            done();
          }}
        >
          {t.showCount(count({}))}
        </button>
      </div>
    </>
  );
}

function Option({ title, text, onClick, disabled, testid }: { title: React.ReactNode; text?: string; onClick: () => void; disabled?: boolean; testid?: string }) {
  return (
    <button type="button" className={styles.option} onClick={onClick} disabled={disabled} data-testid={testid}>
      <span><b>{title}</b>{text && <small>{text}</small>}</span>
      <ChevronRight aria-hidden className="h-4 w-4 rtl:rotate-180" />
    </button>
  );
}

/** Five ways to close, each saying what happens next. */
export function CloseSheet({ open, onOpenChange, ar, busy, choose }: { open: boolean; onOpenChange: (open: boolean) => void; ar: boolean; busy: boolean; choose: (way: 'fixed' | 'ignored' | 'not_planned' | 'not_a_problem' | 'same_as') => void }) {
  const t = screenWords(ar);
  return (
    <Sheet ar={ar} title={t.closeThis} open={open} onOpenChange={onOpenChange}>
      <div className={styles.options}>
        {(Object.keys(t.ways) as (keyof typeof t.ways)[]).map((way) => <Option key={way} title={t.ways[way][0]} text={t.ways[way][1]} disabled={busy} onClick={() => choose(way)} testid={`close-${way}`} />)}
      </div>
    </Sheet>
  );
}

/** "High / Medium / Low" by hand, or back to the rules. */
export function LevelSheet({ open, onOpenChange, ar, busy, current, byHand, choose }: { open: boolean; onOpenChange: (open: boolean) => void; ar: boolean; busy: boolean; current: Level | null; byHand: boolean; choose: (level: Level | null) => void }) {
  const t = screenWords(ar);
  return (
    <Sheet ar={ar} title={t.howUrgent} open={open} onOpenChange={onOpenChange}>
      <div className={styles.options}>
        {(['high', 'medium', 'low'] as const).map((level) => (
          <button key={level} type="button" className={styles.option} aria-pressed={current === level} disabled={busy} onClick={() => choose(level)} data-testid={`level-${level}`}>
            <span className={styles.level}><LevelBars level={level} /><b>{levelWords(ar)[level]}</b></span>
          </button>
        ))}
        {byHand && <Option title={t.backToAutomatic} disabled={busy} onClick={() => choose(null)} testid="level-automatic" />}
      </div>
    </Sheet>
  );
}

type SameAsProps = { busy: boolean; rows: ProblemRow[] | null; failed: boolean; retry: () => void; self: string; choose: (id: string) => void };

/** The open problems this one could be moved into. */
export function SameAsSheet({ open, onOpenChange, ar, ...rest }: SheetProps & SameAsProps) {
  return (
    <Sheet ar={ar} title={screenWords(ar).whichProblem} open={open} onOpenChange={onOpenChange}>
      <SameAsBody ar={ar} {...rest} />
    </Sheet>
  );
}

function SameAsBody({ ar, busy, rows, failed, retry, self, choose }: { ar: boolean } & SameAsProps) {
  const t = screenWords(ar);
  const [query, setQuery] = useState('');
  const others = (rows ?? []).filter((row) => row.id !== self && row.tab !== 'closed' && matches(row, query, ar)).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  return (
    <>
      <input className={styles.field} value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t.searchProblems} placeholder={t.searchProblems} dir="auto" />
      <div className={styles.options}>
        {others.map((row) => <Option key={row.id} title={headlineOf(row, ar)} text={`${areaName(row.area, ar)} · ${t.reportsCount(row.times)}`} disabled={busy} onClick={() => choose(row.id)} testid="same-as-option" />)}
      </div>
      {!rows && failed && <LoadError label={t.brickReports} retry={retry} />}
      {rows && others.length === 0 && <p className={styles.note}>{t.noOtherProblem}</p>}
    </>
  );
}

const VERSION = /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const withV = (version: string) => (version.startsWith('v') ? version : 'v' + version);
/** The version after the live one, as the usual next release. It can be typed where it is something else. */
export function nextVersion(live: string): string {
  const [major, minor, patch] = live.replace(/^v/, '').split('.').map(Number);
  return `v${major}.${minor}.${patch + 1}`;
}
const newer = (a: string, b: string) => {
  const x = a.replace(/^v/, '').split('.').map(Number);
  const y = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

type Picked = { by: 'game' | 'orbit'; choice: 'next' | 'live' | 'other' } | { by: 'setting' };

interface FixedProps {
  busy: boolean;
  versions: ProblemDetail['versions'] | Inbox['versions'];
  /** An earlier report (no reason code) may be marked fixed with nothing chosen. */
  earlier: boolean;
  fix: (change: Extract<Change, { state: 'fixed' }>) => void;
}

/** "What fixed it?": a release of the game or of Orbit, or a setting, and one line on what was done. */
export function FixedSheet({ open, onOpenChange, ar, ...rest }: SheetProps & FixedProps) {
  return (
    <Sheet ar={ar} title={screenWords(ar).whatFixedIt} open={open} onOpenChange={onOpenChange}>
      <FixedBody ar={ar} {...rest} />
    </Sheet>
  );
}

function FixedBody({ ar, busy, versions, earlier, fix }: { ar: boolean } & FixedProps) {
  const t = screenWords(ar);
  const [picked, setPicked] = useState<Picked | null>(() => (!earlier && versions.game ? { by: 'game', choice: 'next' } : null));
  const [typed, setTyped] = useState('');
  const [done, setDone] = useState('');
  const release =
    picked && picked.by !== 'setting'
      ? picked.choice === 'other'
        ? VERSION.test(typed.trim()) ? withV(typed.trim()) : null
        : versions[picked.by] ? (picked.choice === 'live' ? withV(versions[picked.by]!) : nextVersion(versions[picked.by]!)) : null
      : null;
  const ready = picked ? picked.by === 'setting' || !!release : earlier;
  const where = picked && picked.by !== 'setting' ? (picked.by === 'orbit' ? t.orbit : t.game) : '';
  const live = picked && picked.by !== 'setting' ? versions[picked.by] : null;
  const isLive = !!release && !!live && !newer(release, live);
  const chips = (by: 'game' | 'orbit') => {
    const now = versions[by];
    const on = (choice: 'next' | 'live' | 'other') => picked?.by === by && picked.choice === choice;
    return (
      <fieldset>
        <legend>{by === 'game' ? t.gameHeading : t.orbit}</legend>
        {now && <Chip on={on('next')} onClick={() => setPicked({ by, choice: 'next' })} testid={`fix-${by}-next`}>{t.nextVersion(nextVersion(now))}</Chip>}
        {now && <Chip on={on('live')} onClick={() => setPicked({ by, choice: 'live' })} testid={`fix-${by}-live`}>{t.liveVersion(withV(now))}</Chip>}
        <Chip on={on('other')} onClick={() => { setPicked({ by, choice: 'other' }); setTyped(''); }} testid={`fix-${by}-other`}>{t.otherVersion}</Chip>
        {on('other') && <input className={styles.field} dir="ltr" value={typed} onChange={(event) => setTyped(event.target.value)} placeholder="v0.6.0" aria-label={t.versionLabel(by === 'orbit' ? t.orbit : t.game)} data-testid="fix-typed" />}
      </fieldset>
    );
  };
  return (
    <>
      {chips('game')}
      {chips('orbit')}
      <fieldset>
        <legend>{t.noNewVersion}</legend>
        <Chip on={picked?.by === 'setting'} onClick={() => setPicked({ by: 'setting' })} testid="fix-setting">{t.fixedBySetting}</Chip>
      </fieldset>
      <label className={styles.label}>
        {t.whatWasDone}
        <input className={styles.field} value={done} maxLength={200} onChange={(event) => setDone(event.target.value)} placeholder={t.whatWasDoneHint} dir="auto" data-testid="fix-done" />
      </label>
      {picked && ready && <p className={styles.note} data-testid="fix-then">{picked.by === 'setting' ? t.settingTold : isLive ? t.alreadyLive(`${where} ${release}`) : t.waitsUntil(`${where} ${release}`)}</p>}
      <button
        type="button"
        className={`${styles.tab} ${styles.go} ${styles.wide}`}
        disabled={busy || !ready}
        data-testid="fix-mark"
        onClick={() => fix({ state: 'fixed', ...(picked ? { by: picked.by } : {}), ...(release ? { release } : {}), ...(done.trim() ? { done: done.trim() } : {}) })}
      >
        {t.markAsFixed}
      </button>
    </>
  );
}
