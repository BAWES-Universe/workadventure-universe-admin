'use client';

import React, { useCallback, useState } from 'react';
import { useParams } from 'next/navigation';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { ProblemView } from '../ProblemView';
import { ReportList } from '../ReportList';
import { useInbox, useWide } from '../list-data';
import { useArabic } from '../shared';
import styles from '../brick-reports.module.css';

/** One problem, with the list beside it where there is room. */
export default function BrickReportPage() {
  const { id } = useParams<{ id: string }>();
  const replacePage = useReplacePage();
  const ar = useArabic();
  const wide = useWide();
  const box = useInbox(wide);
  const follow = useCallback((into: string) => replacePage(`/admin/brick-reports/${into}`), [replacePage]);
  const reload = box.reload;
  const changed = useCallback(() => {
    if (wide) void reload();
  }, [wide, reload]);
  const [undone, setUndone] = useState(0);
  const readAgain = useCallback(() => setUndone((times) => times + 1), []);
  return (
    <div className={styles.panes} data-at="one" dir={ar ? 'rtl' : 'ltr'} lang={ar ? 'ar-SA' : 'en-US'}>
      {wide && <div className={styles.side}><ReportList box={box} ar={ar} selected={id} onUndone={readAgain} /></div>}
      <div className={styles.main}><ProblemView key={id} id={id} undone={undone} onChanged={changed} onGrouped={follow} /></div>
    </div>
  );
}
