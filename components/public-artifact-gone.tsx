'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { EyeOff } from 'lucide-react';
import { rememberSeenPage, seenProofOf } from '@/lib/seen-pages';

/** Put on a shared page that opened: keeps its proof, so this browser can later be told the page was taken back. */
export function RememberSeenPage({ artifactId, proof }: { artifactId: string; proof: string }) {
  useEffect(() => {
    rememberSeenPage(artifactId, proof);
  }, [artifactId, proof]);
  return null;
}

const WORDS = {
  en: { title: 'This page isn’t published any more', body: 'Ask whoever sent it if you still need it.' },
  ar: { title: 'هذه الصفحة لم تعد منشورة', body: 'اسأل من أرسلها إليك إن كنت ما زلت تحتاجها.' },
};

const listen = () => () => {};

/**
 * What a link that does not open says: the usual answer (the children), unless this browser opened the page before and
 * Orbit says it was taken back.
 */
export function TakenBackOr({ artifactId, children }: { artifactId: string; children: React.ReactNode }) {
  // One check per page
  return (
    <TakenBackCheck key={artifactId} artifactId={artifactId}>
      {children}
    </TakenBackCheck>
  );
}

function TakenBackCheck({ artifactId, children }: { artifactId: string; children: React.ReactNode }) {
  const [takenBack, setTakenBack] = useState(false);
  const ar = useSyncExternalStore(listen, () => navigator.language.startsWith('ar'), () => false);

  useEffect(() => {
    const proof = seenProofOf(artifactId);
    if (!proof) return;
    let gone = false;
    fetch(`/api/artifacts/${encodeURIComponent(artifactId)}/taken-back`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seen: proof }) })
      .then((response) => response.json())
      .then((found: { takenBack?: unknown }) => {
        // The proof that was asked about is still the one held
        if (!gone && found.takenBack === true && seenProofOf(artifactId) === proof) setTakenBack(true);
      })
      // Not reached: the usual answer stays
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [artifactId]);

  if (!takenBack) return <>{children}</>;
  const words = ar ? WORDS.ar : WORDS.en;
  return (
    <div lang={ar ? 'ar' : 'en'} dir={ar ? 'rtl' : 'ltr'} className="grid flex-1 place-content-center justify-items-center gap-2 text-center" role="alert" data-testid="publicArtifactTakenBack">
      <EyeOff aria-hidden="true" className="size-9" />
      <h1 className="text-[22px] font-bold [font-family:var(--font-space-grotesk),system-ui,sans-serif]">{words.title}</h1>
      <p className="text-[15px] text-[#b3acc7]">{words.body}</p>
    </div>
  );
}
