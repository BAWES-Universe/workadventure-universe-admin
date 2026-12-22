'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows } from '../components/ds';
import { states, useArabic } from '../brick-reports/CaseSummary';
import type { IssueList, IssueTab } from '@/lib/issue-types';
import { ISSUE_TABS } from '@/lib/issue-types';
import { IssueCard } from './IssueCard';
import shared from '../brick-reports/brick-reports.module.css';

const EMPTY: Record<IssueTab, [string, string]> = {
  new: ['Nothing new. What fails or gets reported lands here.', 'لا جديد. ما يفشل أو يُبلّغ عنه يظهر هنا.'],
  working: ['Nothing is being worked on.', 'لا شيء قيد العمل.'],
  fixed: ['Nothing is marked fixed yet.', 'لم يُعلَّم شيء كمُصلح بعد.'],
};

/**
 * Admin > Issues: everything that failed or was reported, one card for each cause, what stopped work first. Super admins only.
 */
export default function IssuesPage() {
  const replacePage = useReplacePage();
  const [tab, setTab] = useState<IssueTab>('new');
  const [loaded, setLoaded] = useState<IssueList | null>(null);
  // Cards are shown only for the tab now selected: a slower read of another tab is never shown under it
  const list = loaded && loaded.state === tab ? loaded : null;
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/issues?state=${tab}`);
      if (mine !== latest.current) return;
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return;
      }
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as IssueList;
      if (mine === latest.current) setLoaded(next);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [tab, replacePage]);

  useEffect(() => {
    void load();
  }, [load]);

  const ar = useArabic();
  const title = ar ? 'المشكلات' : 'Issues';
  return (
    <div dir={ar ? 'rtl' : 'ltr'} lang={ar ? 'ar-SA' : 'en-US'} className="grid min-w-0 gap-1" data-testid="issues-page">
      <div className={shared.eyebrow}>{ar ? 'الإدارة' : 'Admin'}</div>
      <h1 className="orbit-display text-2xl font-bold leading-tight">{title}</h1>
      <p className={shared.sub}>{ar ? 'كل ما فشل أو أُبلغ عنه. ما أوقف العمل أولًا.' : 'Everything that failed or was reported. What stopped work comes first.'}</p>
      <div className={shared.tabs} role="group" aria-label={ar ? 'عرض' : 'Show'}>
        {ISSUE_TABS.map((state) => (
          <button key={state} type="button" className={shared.tab} aria-pressed={tab === state} onClick={() => setTab(state)} data-testid={`issues-tab-${state}`}>
            {states(ar)[state]}
            {loaded ? ` ${loaded.counts[state].toLocaleString()}` : ''}
          </button>
        ))}
      </div>
      {failed ? (
        <LoadError label={title} retry={() => void load()} />
      ) : !list ? (
        <LoadingRows label={title} rows={4} />
      ) : list.issues.length === 0 ? (
        <p className={shared.empty} data-testid="issues-empty">
          {EMPTY[tab][ar ? 1 : 0]}
        </p>
      ) : (
        <div className={shared.list}>
          {list.issues.map((issue) => (
            <Link key={issue.key} href={issue.href} className={shared.row} data-testid="issues-row">
              <IssueCard issue={issue} ar={ar} />
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
