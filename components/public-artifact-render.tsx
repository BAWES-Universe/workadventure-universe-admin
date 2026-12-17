'use client';

import { useEffect, useRef } from 'react';
import { isOpaqueSessionId, SESSION_STORAGE_KEY } from '@/lib/client-auth';

export interface PublicOpening {
  renderToken: string;
  signedIn: boolean;
}

function visible(frame: HTMLIFrameElement): boolean {
  if (!frame.isConnected || document.visibilityState !== 'visible') return false;
  const box = frame.getBoundingClientRect();
  const style = getComputedStyle(frame);
  return box.width > 0 && box.height > 0 && box.top < innerHeight && box.left < innerWidth && box.bottom > 0 && box.right > 0 &&
    style.visibility === 'visible' && style.opacity !== '0' && style.display !== 'none';
}

// A browser fires iframe load even for error pages. An opaque response, including a cross-origin file whose
// status the browser withholds, is unknown. A second fetch could succeed even when the frame failed.
function succeeded(frame: HTMLIFrameElement, markdown: boolean): boolean {
  if (markdown) {
    // DocumentFrame sets this only after its own CSP-pinned script measured this exact, inline document.
    // No App code can run there. Never take readiness messages from a scriptable App.
    return frame.hasAttribute('srcdoc') && !!frame.style.getPropertyValue('--document-height');
  }
  if (!frame.src) return false;
  // Only for the document that was asked for. An App that replaced itself before its first load makes the replacement fire that load, and the
  // original's 200 entry would still be there. A same-origin frame (the only one whose status is readable) shows its current address; a frame
  // that moved to another origin throws, which is also "not the document that was asked for".
  try {
    if (frame.contentWindow?.location.href !== frame.src) return false;
  } catch {
    return false;
  }
  const files = (performance.getEntriesByName(frame.src, 'resource') as PerformanceResourceTiming[])
    .filter((entry) => entry.name === frame.src && entry.initiatorType === 'iframe');
  return files.length === 1 && files[0].responseStatus === 200;
}

async function report(artifactId: string, { renderToken, signedIn }: PublicOpening) {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (signedIn) {
      const session = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!isOpaqueSessionId(session)) return;
      headers.Authorization = 'Bearer ' + session;
    }
    await fetch('/api/artifacts/' + encodeURIComponent(artifactId) + '/render', {
      method: 'POST', mode: 'same-origin', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      headers,
      body: JSON.stringify({ renderToken }),
    });
  } catch {
    // No retry. Reporting must never affect the page or change how a person signs in.
  }
}

/** Only the host sees this token. It is never added to the frame, its address or a message. */
export function PublicArtifactRender({ artifactId, opening, markdown }: { artifactId: string; opening: PublicOpening; markdown: boolean }) {
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (window.top !== window || !performance.getEntriesByType || !performance.getEntriesByName) return;
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (navigation?.type !== 'navigate' || ('activationStart' in navigation && navigation.activationStart)) return;
    if (document.visibilityState !== 'visible' || ('prerendering' in document && document.prerendering)) return;

    const frame = document.querySelector<HTMLIFrameElement>(markdown ? 'iframe[data-document-frame]' : 'iframe[data-artifact-frame]');
    if (!frame || sent.current === opening.renderToken) return;
    // Hydration can start after either the frame or the entire document finished loading.
    let loaded = document.readyState === 'complete';
    let cancelled = false;
    let paint: number | undefined;
    function cancel() {
      cancelled = true;
      if (paint !== undefined) cancelAnimationFrame(paint);
    }
    function check() {
      if (!frame || cancelled || !loaded || paint !== undefined || !visible(frame)) return;
      if (markdown && !succeeded(frame, true)) return;
      // Let a paint happen between checks. A hidden, replaced or reloaded frame never reports.
      paint = requestAnimationFrame(() => {
        if (!visible(frame)) return;
        paint = requestAnimationFrame(() => {
          if (cancelled || !visible(frame) || !succeeded(frame, markdown)) return;
          sent.current = opening.renderToken;
          void report(artifactId, opening);
        });
      });
    }
    function loadedOnce() {
      if (loaded) return cancel();
      loaded = true;
      check();
    }
    function hostLoaded() {
      loaded = true;
      check();
    }
    const measured = markdown ? new MutationObserver(check) : undefined;
    measured?.observe(frame, { attributes: true, attributeFilter: ['style'] });
    frame.addEventListener('load', loadedOnce);
    frame.addEventListener('error', cancel);
    window.addEventListener('load', hostLoaded);
    document.addEventListener('visibilitychange', cancel);
    window.addEventListener('pagehide', cancel);
    check();
    return () => {
      cancel();
      measured?.disconnect();
      frame.removeEventListener('load', loadedOnce);
      frame.removeEventListener('error', cancel);
      window.removeEventListener('load', hostLoaded);
      document.removeEventListener('visibilitychange', cancel);
      window.removeEventListener('pagehide', cancel);
    };
  }, [artifactId, opening, markdown]);
  return null;
}
