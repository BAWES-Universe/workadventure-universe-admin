'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows } from '../components/ds';
import type { Inbox, ReportTab } from '@/lib/brick-reports';
import { CaseSummary, useArabic } from './CaseSummary';
import { figure, screenWords, states } from './brick-reports-words';
import styles from './brick-reports.module.css';

const TABS: ReportTab[] = ['new', 'working', 'fixed'];

/**
 * Brick reports (mock "Brick reports inbox", screen 1): what Bricks hit, counted across every Brick and ranked by priority. Super admins
 * only, under Admin next to Bots. Counts only: no names and no chat words, and no screen says which Brick, owner, world or room sent a note.
 */
export default function BrickReportsPage() {
  const replacePage = useReplacePage();
  const [tab, setTab] = useState<ReportTab>('new');
  const [loaded, setLoaded] = useState<Inbox | null>(null);
  // Rows are shown only for the tab now selected: a slower read of another tab is never shown under it
  const inbox = loaded && loaded.state === tab ? loaded : null;
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/brick-reports?state=${tab}`);
      if (mine !== latest.current) return;
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return;
      }
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as Inbox;
      if (mine === latest.current) setLoaded(next);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [tab, replacePage]);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = loaded?.counts;
  const ar = useArabic();
  const t = screenWords(ar);
  return (
    <div dir={ar ? 'rtl' : 'ltr'} lang={ar ? 'ar-SA' : 'en-US'} className="grid min-w-0 gap-1"  data-testid="brick-reports-page">
      <div className={styles.eyebrow}>{t.admin}</div>
      <h1 className="orbit-display text-2xl font-bold leading-tight">{t.brickReports}</h1>
      <p className={styles.sub}>{t.reportsThatStoppedWork}</p>
      <div className={styles.tabs} role="group" aria-label={t.show}>
        {TABS.map((state) => (
          <button key={state} type="button" className={styles.tab} aria-pressed={tab === state} onClick={() => setTab(state)} data-testid={`brick-reports-tab-${state}`}>
            {states(ar)[state]}
            {counts ? ` ${figure(counts[state], ar)}` : ''}
          </button>
        ))}
      </div>
      {failed ? (
        <LoadError label={t.brickReports} retry={() => void load()} />
      ) : !inbox ? (
        <LoadingRows label={t.brickReports} rows={4} />
      ) : inbox.problems.length === 0 ? (
        <p className={styles.empty} data-testid="brick-reports-empty">
          {t.empty[tab]}
        </p>
      ) : (
        <div className={styles.list}>
          {inbox.problems.map((problem) => (
            <Link key={problem.id} href={`/admin/brick-reports/${problem.id}`} className={styles.row} data-testid="brick-reports-row">
              <CaseSummary p={problem} ar={ar} />
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
