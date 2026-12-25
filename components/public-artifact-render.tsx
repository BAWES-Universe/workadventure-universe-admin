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

// What a served page says to its parent once it has loaded (the script added to it, lib/page-links.ts), and the question
// that asks a page that may have loaded before anyone here was listening.
const DRAWN = 'universe-artifact-drawn';
// What this page posts to itself when the frame loads. Messages arrive in the order they were posted, so once this one is
// back, nothing an earlier document in the frame said is still on its way.
const CAUGHT_UP = 'universe-artifact-caught-up';

// A browser fires iframe load even for error pages, and hides the status of a file on another origin, so only the page
// itself can say it was drawn. It is given no token, and one that can say so is running. A page without the line, and a
// drawing shown as a file, stay unknown. A second fetch could succeed even when the frame failed.
function succeeded(frame: HTMLIFrameElement, markdown: boolean, drawn: boolean): boolean {
  if (markdown) {
    // DocumentFrame sets this only after its own CSP-pinned script measured this exact, inline document.
    // No App code can run there.
    return frame.hasAttribute('srcdoc') && !!frame.style.getPropertyValue('--document-height');
  }
  return drawn;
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
    if (window.top !== window || !performance.getEntriesByType) return;
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (navigation?.type !== 'navigate' || ('activationStart' in navigation && navigation.activationStart)) return;
    if (document.visibilityState !== 'visible' || ('prerendering' in document && document.prerendering)) return;

    const frame = document.querySelector<HTMLIFrameElement>(markdown ? 'iframe[data-document-frame]' : 'iframe[data-artifact-frame]');
    if (!frame || sent.current === opening.renderToken) return;
    // Hydration can start after either the frame or the entire document finished loading.
    let loaded = document.readyState === 'complete';
    let cancelled = false;
    let drawn = false;
    let behind = false;
    let paint: number | undefined;
    function cancel() {
      cancelled = true;
      if (paint !== undefined) cancelAnimationFrame(paint);
    }
    function check() {
      if (!frame || cancelled || !loaded || paint !== undefined || !visible(frame)) return;
      if (!succeeded(frame, markdown, drawn)) return;
      // Let a paint happen between checks. A hidden, replaced or reloaded frame never reports.
      paint = requestAnimationFrame(() => {
        if (!visible(frame)) return;
        paint = requestAnimationFrame(() => {
          if (cancelled || !visible(frame) || !succeeded(frame, markdown, drawn)) return;
          sent.current = opening.renderToken;
          void report(artifactId, opening);
        });
      });
    }
    function ask() {
      if (!markdown) frame?.contentWindow?.postMessage({ universe: `${DRAWN}?` }, '*');
    }
    function loadedOnce() {
      if (loaded) return cancel();
      loaded = true;
      if (markdown) return check();
      // What an earlier document in this window said is not about this one: it is dropped, also what is still arriving, and
      // then the one that has loaded is asked
      drawn = false;
      behind = true;
      window.postMessage({ universe: CAUGHT_UP }, window.location.origin);
    }
    function hostLoaded() {
      loaded = true;
      check();
    }
    function heard(event: MessageEvent) {
      if (behind) {
        if (event.source === window && event.data?.universe === CAUGHT_UP) {
          behind = false;
          ask();
        }
        return;
      }
      // Only the frame's own window, and only those words
      if (markdown || !frame || event.source !== frame.contentWindow || event.data?.universe !== DRAWN) return;
      drawn = true;
      check();
    }
    window.addEventListener('message', heard);
    ask();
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
      window.removeEventListener('message', heard);
      document.removeEventListener('visibilitychange', cancel);
      window.removeEventListener('pagehide', cancel);
    };
  }, [artifactId, opening, markdown]);
  return null;
}
