'use client';

import { useEffect, useState } from 'react';
import { authenticatedFetch } from '@/lib/client-auth';

type Status = Awaited<ReturnType<typeof import('@/lib/app-price-drift').appPriceStatus>>;

export function AppPriceReview() {
  const [status, setStatus] = useState<Status | null>();
  useEffect(() => {
    let active = true;
    void authenticatedFetch('/api/admin/app-price-drift', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data: Status = await response.json();
        // An answer that isn't the check's own shape is one that could not be read, never a crash of the Limits page around it
        if (!Array.isArray(data?.issues) || !Array.isArray(data.unmodelled?.items)) throw new Error();
        if (active) setStatus(data);
      })
      .catch(() => { if (active) setStatus(null); });
    return () => { active = false; };
  }, []);

  return (
    <section aria-label="App price check" className="grid gap-2 rounded-xl border p-4 text-sm">
      <h3 className="text-base font-semibold">App price check</h3>
      {status === undefined ? <p role="status">Reading the scheduled check…</p>
        : !status ? <p role="alert">The scheduled price check could not be read.</p> : (
          <>
            <p>Rate table {status.table} · Usage and invoice {status.month} (UTC)</p>
            {status.checkedAt && <p>Checked {new Date(status.checkedAt).toLocaleString()}</p>}
            {status.issues.length ? (
              <div role="alert" className="rounded-lg border border-amber-500 p-3">
                <strong>Review needed</strong>
                <ul className="list-disc pl-5">{status.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>
              </div>
            ) : <p>The published rates, usage and invoice match the records checked.</p>}
            <p>The estimate covers quick connect. The account invoice may include other charges.</p>
            <p>Rates change only after review. This check never changes charges or past records.</p>
            <details>
              <summary>Excluded until priced and approved</summary>
              <p>{status.unmodelled.decision}</p>
              <ul className="list-disc pl-5">{status.unmodelled.items.map((item) => <li key={item}>{item}</li>)}</ul>
            </details>
          </>
        )}
    </section>
  );
}
