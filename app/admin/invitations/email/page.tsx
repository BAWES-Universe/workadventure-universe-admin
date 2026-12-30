'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { authenticatedFetch } from '@/lib/client-auth';
import { EmptyCard, LoadError, LoadingRows } from '../../components/ds';
import { emailInvitationLookedUp } from '../../components/orbit-bridge';

type State =
  | { state: 'opening' }
  | { state: 'error' }
  | { state: 'none' }
  | { state: 'gone' }
  | { state: 'expired' }
  | { state: 'other_address'; email: string; signedInAs: string | null }
  | { state: 'unverified'; email: string; confirmUrl: string | null };

/** The address if it is a web page, so nothing else ever becomes a link. */
function webAddress(value: unknown): string | null {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

/**
 * Where the game lands someone who pressed View invitation in an email: ties the invitation to them, then shows it on
 * the usual invitation page. The link's token arrives after the #, so it is not part of the page's address on a server.
 */
export default function OpenEmailInvitationPage() {
  const router = useRouter();
  const [load, setLoad] = useState<State>({ state: 'opening' });
  const [attempt, setAttempt] = useState(0);
  const tokenRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function open(): Promise<State | null> {
      // Read once, then taken out of the address
      if (tokenRef.current === null) {
        tokenRef.current = new URLSearchParams(window.location.hash.slice(1)).get('t');
        if (tokenRef.current) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      }
      const token = tokenRef.current;
      if (!token) return { state: 'none' };
      const response = await authenticatedFetch('/api/memberships/email-invitations/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const body = await response.json().catch(() => ({}));
      if (cancelled) return null;
      if (response.ok && typeof body.id === 'string') {
        emailInvitationLookedUp();
        router.replace(`/admin/invitations/${body.id}`);
        return null;
      }
      if (body.why === 'other_address') return { state: 'other_address', email: body.email, signedInAs: body.signedInAs ?? null };
      if (body.why === 'unverified') return { state: 'unverified', email: body.email, confirmUrl: webAddress(body.confirmUrl) };
      if (body.why === 'expired' || body.why === 'gone') return { state: body.why };
      return { state: 'error' };
    }
    open()
      .then((next) => {
        if (cancelled || !next) return;
        setLoad(next);
        // Without a token nothing was looked up, and a lookup that failed can still work: the game keeps the link then
        if (next.state !== 'none' && next.state !== 'error') emailInvitationLookedUp();
      })
      .catch(() => {
        if (!cancelled) setLoad({ state: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [router, attempt]);

  const retry = useCallback(() => {
    setLoad({ state: 'opening' });
    setAttempt((value) => value + 1);
  }, []);

  if (load.state === 'opening') return <LoadingRows label="the invitation" rows={3} />;
  if (load.state === 'error') return <LoadError label="this invitation" retry={retry} />;

  if (load.state === 'unverified' && load.confirmUrl) {
    return (
      <EmptyCard
        kind="world"
        title="Confirm your address first"
        text={`Sign in again as ${load.email}. With Google, that’s all it takes. Otherwise we’ll email you a link to open. Then press View invitation in the invitation email again.`}
        button={{ href: load.confirmUrl, label: 'Confirm my address' }}
        testId="email-invitation-unverified"
      />
    );
  }

  const card =
    load.state === 'other_address'
      ? {
          title: 'This invitation is for another address',
          text: `It was sent to ${load.email}${load.signedInAs ? `, and you’re signed in as ${load.signedInAs}` : ''}. Log out of Universe, sign in or sign up with ${load.email}, then press View invitation in the email again.`,
        }
      : load.state === 'unverified'
        ? {
            title: 'Confirm your address first',
            text: `Universe hasn’t confirmed that ${load.email} is yours. Log out, sign in with Google using that address or confirm it from the sign-up email, then press View invitation again.`,
          }
      : load.state === 'expired'
        ? { title: 'This invitation has expired', text: 'Ask the person who invited you to send it again.' }
        : load.state === 'gone'
          ? { title: 'This link no longer works', text: 'The invitation was withdrawn, answered or sent again. Use the newest email.' }
          : { title: 'Open the link from your email', text: 'Press View invitation in the invitation email.' };

  return <EmptyCard kind="world" title={card.title} text={card.text} href="/admin" action="Go to Orbit" testId={`email-invitation-${load.state}`} />;
}
