'use client';

import React from 'react';
import { issueCounts, issueWords } from '@/lib/issue-words';
import type { Issue, IssueEffect, IssueSource } from '@/lib/issue-types';
import shared from '../brick-reports/brick-reports.module.css';
import styles from './issues.module.css';

const EFFECT: Record<IssueEffect, [string, string]> = {
  stopped: ['Stopped work', 'توقف العمل'],
  unfinished: ['Didn’t finish', 'لم يكتمل'],
  reported: ['Reported', 'بلاغ'],
};

const SOURCE: Record<IssueSource, [string, string]> = {
  limit: ['Limit', 'حد'],
  computer: ['Computer', 'كمبيوتر'],
  ai: ['AI', 'ذكاء'],
  replies: ['Reply limit', 'حد الردود'],
  check: ['Check', 'فحص'],
  codejobs: ['Code jobs', 'مهام البرمجة'],
  backup: ['Backup', 'نسخ احتياطي'],
  pages: ['Page check', 'فحص الصفحات'],
  voice: ['Voice check', 'فحص الصوت'],
  player: ['Player', 'لاعب'],
  brick: ['Brick report', 'بلاغ Brick'],
};

const locale = (ar: boolean) => (ar ? 'ar-SA-u-ca-gregory' : 'en-GB');

/** "today 4:10 PM", "yesterday" or "20 Dec", in the reader's own time zone. */
export function lastWords(iso: string, ar: boolean, now: Date = new Date()): string {
  const at = new Date(iso);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (at.toDateString() === now.toDateString()) return `${ar ? 'اليوم' : 'today'} ${at.toLocaleTimeString(ar ? locale(ar) : 'en-US', { hour: 'numeric', minute: '2-digit' })}`;
  if (at.toDateString() === yesterday.toDateString()) return ar ? 'أمس' : 'yesterday';
  return at.toLocaleDateString(locale(ar), { day: 'numeric', month: 'short' });
}

/** "22 Dec, 4:10 PM" */
export const atWords = (iso: string, ar: boolean) => {
  const at = new Date(iso);
  return `${at.toLocaleDateString(locale(ar), { day: 'numeric', month: 'short' })}${ar ? '،' : ','} ${at.toLocaleTimeString(ar ? locale(ar) : 'en-US', { hour: 'numeric', minute: '2-digit' })}`;
};

export function Pills({ issue, ar }: { issue: Issue; ar: boolean }) {
  return (
    <div className={shared.meta}>
      <span className={shared.chip} data-tone={issue.effect === 'stopped' ? 'back' : undefined}>
        {EFFECT[issue.effect][ar ? 1 : 0]}
      </span>
      <span className={shared.chip}>{SOURCE[issue.source][ar ? 1 : 0]}</span>
      {issue.state === 'not_a_problem' && <span className={shared.chip} data-tone="fixed">{ar ? 'ليست مشكلة' : 'Not a problem'}</span>}
      {issue.cameBack && <span>{ar ? 'عادت المشكلة' : 'Came back'}</span>}
    </div>
  );
}

export function IssueCard({ issue, ar }: { issue: Issue; ar: boolean }) {
  const words = issueWords(issue);
  return (
    <>
      <Pills issue={issue} ar={ar} />
      <h2 className={styles.cardTitle}>{ar ? words.titleAr : words.title}</h2>
      <p className={styles.cause} dir="auto">{ar ? words.causeAr : words.cause}</p>
      <p className={shared.meta}>
        {issue.source === 'codejobs' || issue.code.startsWith('model_stopped') ? (
          <span>
            {ar ? 'منذ' : 'since'} <bdi>{atWords(issue.lastAt, ar)}</bdi>
          </span>
        ) : issue.backup ? (
          <span>
            {issue.backup.goodAt ? (
              <>
                {ar ? 'آخر نسخة سليمة' : 'last good backup'} <bdi>{atWords(issue.backup.goodAt, ar)}</bdi>
              </>
            ) : (
              ar ? 'لا توجد نسخة سليمة بعد' : 'no good backup yet'
            )}
          </span>
        ) : (
          <>
            {issueCounts(issue, ar)} · {ar ? 'آخر مرة' : 'last'} {lastWords(issue.lastAt, ar)}
          </>
        )}
      </p>
    </>
  );
}
