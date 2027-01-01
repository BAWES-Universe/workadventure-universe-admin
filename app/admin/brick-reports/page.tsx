'use client';

import React, { useCallback, useState } from 'react';
import { ReportList } from './ReportList';
import { ProblemView } from './ProblemView';
import { useInbox, useListView, useWide } from './list-data';
import { inOrder, keeps } from './row-words';
import { useArabic } from './shared';
import styles from './brick-reports.module.css';

/** Brick reports. On a wide screen the first problem of the list is open beside it, so they can be gone through one by one. */
export default function BrickReportsPage() {
  const ar = useArabic();
  const wide = useWide();
  const box = useInbox(true);
  const [view] = useListView();
  const { inbox } = box;
  const { tab, part, kind, way, newSince } = view;
  // Chosen once for a tab and its filters, so what is open stays open while it is read and acted on
  const key = [tab, part, kind, way, newSince].join('|');
  const [picked, setPicked] = useState<{ key: string; id: string | null }>({ key: '', id: null });
  if (wide && inbox && (picked.key !== key || !picked.id)) {
    const id = inOrder(inbox.problems.filter((row) => row.tab === tab && keeps(row, { tab, part, kind, way, newSince })), tab)[0]?.id ?? null;
    if (picked.key !== key || picked.id !== id) setPicked({ key, id });
  }
  const shown = picked.key === key ? picked.id : null;
  const follow = useCallback((into: string) => setPicked((now) => ({ ...now, id: into })), []);
  const reload = box.reload;
  const changed = useCallback(() => void reload(), [reload]);
  return (
    <div className={styles.panes} data-at="list" dir={ar ? 'rtl' : 'ltr'} lang={ar ? 'ar-SA' : 'en-US'}>
      <div className={styles.side}><ReportList box={box} ar={ar} selected={wide ? shown : null} /></div>
      {wide && <div className={styles.main}>{shown && <ProblemView key={shown} id={shown} onChanged={changed} onGrouped={follow} />}</div>}
    </div>
  );
}
