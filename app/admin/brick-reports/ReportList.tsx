'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows } from '../components/ds';
import { areaName } from '@/lib/report-words';
import type { ProblemRow, ReportTab } from './brick-reports-types';
import { figure, levelWords, screenWords, tabWords } from './brick-reports-words';
import { LevelBars } from './Level';
import { listScroll, useListView, type useInbox } from './list-data';
import { GROUPS, REPORT_NUMBER, grouped, headlineOf, inOrder, keeps, matches, rowLines, type Bit, type GroupKey } from './row-words';
import { FilterSheet, newestVersion, wayLabel } from './sheets';
import { moveProblem } from './moves';
import styles from './brick-reports.module.css';

const TABS: ReportTab[] = ['new', 'working', 'closed'];

export const Bits = ({ bits }: { bits: Bit[] }) => (
  <>
    {bits.map((bit, i) => (
      <React.Fragment key={i}>
        {i > 0 && ' · '}
        <bdi className={bit.tone ? styles[bit.tone] : undefined}>{bit.text}</bdi>
      </React.Fragment>
    ))}
  </>
);

function Row({ row, ar, searching, selected, onUndo, busy }: { row: ProblemRow; ar: boolean; searching: boolean; selected: boolean; onUndo: (id: string) => void; busy: boolean }) {
  const { date, second, third } = rowLines(row, ar, searching);
  const t = screenWords(ar);
  return (
    <div className={styles.row} data-selected={selected} data-testid="brick-reports-row">
      <div className={styles.rowHead}>
        <Link href={`/admin/brick-reports/${row.id}`} className={styles.cover} aria-current={selected ? 'page' : undefined}>
          <strong>{headlineOf(row, ar)}</strong>
        </Link>
        <span className={styles.date}><bdi>{date}</bdi></span>
      </div>
      <div className={styles.line}><Bits bits={second} /></div>
      <div className={styles.line}>
        <Bits bits={third} />
        {row.state === 'same_as' && <> · <button type="button" className={styles.undo} disabled={busy} onClick={() => onUndo(row.id)} data-testid="brick-reports-undo">{t.undo}</button></>}
      </div>
    </div>
  );
}

/**
 * Brick reports, the list (pictures "Find it" and "On a computer"): what Bricks hit, the most urgent first. Super admins only. Counts
 * only: no names and no chat words, and no screen says which Brick, owner, world or room sent a note.
 */
export function ReportList({ box, selected, ar, onUndone }: { box: ReturnType<typeof useInbox>; selected?: string | null; ar: boolean; onUndone?: () => void }) {
  const { inbox, failed, reload } = box;
  const [view, setView] = useListView();
  const router = useRouter();
  const replacePage = useReplacePage();
  const [sheet, setSheet] = useState(false);
  const [lookup, setLookup] = useState<'gone' | 'failed' | null>(null);
  // The number being looked up. An answer for any other, or after the search changed or the list closed, is dropped
  const looking = useRef<{ number: string } | null>(null);
  useEffect(() => () => void (looking.current = null), []);
  const forgetLookup = () => {
    looking.current = null;
    setLookup(null);
  };
  const [busy, setBusy] = useState(false);
  const [undoFailed, setUndoFailed] = useState(false);
  const t = screenWords(ar);

  // Beside a problem, the list keeps its place
  const pane = useRef<HTMLDivElement>(null);
  const loaded = !!inbox;
  useLayoutEffect(() => {
    if (loaded && pane.current) pane.current.scrollTop = listScroll.get();
  }, [loaded]);

  /** A full report number opens that report, whatever tab and filters are on. */
  const openNumber = async (typed: string) => {
    const mine = { number: typed.trim() };
    if (looking.current?.number === mine.number) return;
    looking.current = mine;
    setLookup(null);
    const stale = () => looking.current !== mine;
    const end = (how: 'gone' | 'failed') => {
      looking.current = null;
      setLookup(how);
    };
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/brick-reports/report/${encodeURIComponent(mine.number)}`);
      if (stale()) return;
      if (response.status === 401 || response.status === 403) return replacePage('/admin');
      if (response.status === 404) return end('gone');
      if (!response.ok) throw new Error('lookup');
      const found = (await response.json()) as { report: { reference: string } };
      if (stale()) return;
      looking.current = null;
      setView({ search: '' });
      router.push(`/admin/brick-reports/report/${found.report.reference}`);
    } catch {
      if (!stale()) end('failed');
    }
  };

  const undo = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setUndoFailed(false);
    if ((await moveProblem(id, { state: 'new' })) !== 'done') setUndoFailed(true);
    await reload();
    onUndone?.();
    setBusy(false);
  };

  const rows = inbox?.problems ?? [];
  const query = view.search.trim();
  const isNumber = REPORT_NUMBER.test(query);
  const searching = query !== '' && !isNumber;
  const here = rows.filter((row) => row.tab === view.tab);
  const shown = searching ? inOrder(rows.filter((row) => matches(row, query, ar)), 'closed').sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)) : inOrder(here.filter((row) => keeps(row, view)), view.tab);
  const newest = newestVersion(rows);
  const filtered = !!(view.part || view.newSince || (view.tab === 'closed' ? view.way : view.kind));
  const row = (one: ProblemRow) => <Row key={one.id} row={one} ar={ar} searching={searching} selected={one.id === selected} onUndo={(id) => void undo(id)} busy={busy} />;
  const groups = grouped(shown);
  const groupName = (key: GroupKey) => (key === 'idea' ? t.ideas : levelWords(ar)[key]);

  return (
    <div ref={pane} className={styles.pane} onScroll={(event) => listScroll.set(event.currentTarget.scrollTop)} data-testid="brick-reports-page">
      <div className={styles.eyebrow}>{t.admin}</div>
      <h1 className="orbit-display mb-3 text-2xl font-bold leading-tight">{t.brickReports}</h1>
      <form
        className={styles.search}
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          if (isNumber) void openNumber(query);
        }}
      >
        <Search aria-hidden className="h-4 w-4" />
        <input
          value={view.search}
          onChange={(event) => {
            forgetLookup();
            setView({ search: event.target.value });
          }}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData('text');
            if (REPORT_NUMBER.test(pasted)) {
              event.preventDefault();
              setView({ search: pasted.trim() });
              void openNumber(pasted);
            }
          }}
          dir="auto"
          aria-label={t.search}
          placeholder={t.search}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          data-testid="brick-reports-search"
        />
        {view.search && <button type="button" aria-label={t.clearSearch} onClick={() => { forgetLookup(); setView({ search: '' }); }}><X aria-hidden className="h-4 w-4" /></button>}
      </form>
      {(lookup === 'gone' || lookup === 'failed') && <p role="alert" className={styles.sub}>{lookup === 'gone' ? t.noSuchReport : t.couldntCompleteThisAction}</p>}
      {undoFailed && <p role="alert" className={styles.sub}>{t.couldntCompleteThisAction}</p>}
      {!searching && (
        <>
          <div className={styles.tabs} role="group" aria-label={t.tabsLabel}>
            {TABS.map((tab) => (
              <button key={tab} type="button" className={styles.tab} aria-pressed={view.tab === tab} onClick={() => setView({ tab })} data-testid={`brick-reports-tab-${tab}`}>
                {tabWords(ar)[tab]}
                {inbox ? ` ${figure(inbox.counts[tab], ar)}` : ''}
              </button>
            ))}
          </div>
          <div className={styles.filters} role="group" aria-label={t.filtersLabel}>
            {[
              view.part ? areaName(view.part, ar) : t.allParts,
              view.tab === 'closed' ? (view.way ? wayLabel(view.way, ar) : t.anyWay) : view.kind ? wayLabel(view.kind, ar) : t.allKinds,
              view.newSince && newest ? t.newSince(newest) : t.anyVersion,
            ].map((label, i) => (
              <button key={i} type="button" aria-haspopup="dialog" onClick={() => setSheet(true)} data-testid="brick-reports-filter">
                <bdi>{label}</bdi>
                <ChevronDown aria-hidden className="h-3.5 w-3.5" />
              </button>
            ))}
            {filtered && <button type="button" className={styles.clear} onClick={() => setView({ part: null, kind: null, way: null, newSince: false })} data-testid="brick-reports-clear">{t.clearAll}</button>}
          </div>
          <FilterSheet open={sheet} onOpenChange={setSheet} rows={here} view={view} newest={newest} ar={ar} apply={setView} />
        </>
      )}
      {failed && !inbox ? (
        <LoadError label={t.brickReports} retry={() => void reload()} />
      ) : !inbox ? (
        <LoadingRows label={t.brickReports} rows={4} />
      ) : searching ? (
        <>
          <p className={styles.found} role="status" data-testid="brick-reports-found">{shown.length ? t.found(shown.length) : t.nothingFound}</p>
          <div className={styles.list}>{shown.map(row)}</div>
        </>
      ) : shown.length === 0 ? (
        <p className={styles.empty} data-testid="brick-reports-empty">{filtered && here.length ? t.noneShown : t.empty[view.tab]}</p>
      ) : view.tab === 'closed' ? (
        <div className={styles.list}>{shown.map(row)}</div>
      ) : (
        GROUPS.filter((key) => groups[key].length > 0).map((key) => (
          <section key={key} className={styles.group} data-testid={`brick-reports-group-${key}`}>
            <h2>
              <button type="button" aria-expanded={view.open[key]} data-open={view.open[key]} onClick={() => setView({ open: { ...view.open, [key]: !view.open[key] } })}>
                {key !== 'idea' && <LevelBars level={key} />}
                <span>{groupName(key)}</span>
                <em>{figure(groups[key].length, ar)}</em>
                {view.open[key] ? <ChevronDown aria-hidden className="h-4 w-4" /> : <ChevronRight aria-hidden className="h-4 w-4 rtl:rotate-180" />}
              </button>
            </h2>
            {view.open[key] && <div className={styles.list}>{groups[key].map(row)}</div>}
          </section>
        ))
      )}
    </div>
  );
}

