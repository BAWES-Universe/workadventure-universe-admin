'use client';

import { useEffect } from 'react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';

/** Brick reports are listed on Admin > Issues with everything else that failed; this address leads there. One report keeps its own page. */
export default function BrickReportsPage() {
  const replacePage = useReplacePage();
  useEffect(() => {
    replacePage('/admin/issues');
  }, [replacePage]);
  return null;
}
