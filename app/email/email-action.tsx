'use client';

import { useArabic } from '@/app/admin/hooks/use-arabic';

import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

/**
 * The two pages an invitation email links to. No sign-in: the link is signed. Nothing happens until the button is
 * pressed, because mail scanners open links.
 */
export default function EmailAction({ title, text, button, done, endpoint, children, body }: {
  title: string;
  text: string;
  button: string;
  done: string;
  /** The API the button posts to; the page's own query goes with it. */
  endpoint: string;
  children?: ReactNode;
  body?: () => unknown;
}) {
  const ar = useArabic();
  const [state, setState] = useState<'ready' | 'busy' | 'done' | 'failed' | 'bad'>('ready');

  async function press() {
    setState('busy');
    try {
      const response = await fetch(`${endpoint}${window.location.search}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body?.() ?? {}),
      });
      setState(response.ok ? 'done' : response.status === 400 ? 'bad' : 'failed');
    } catch {
      setState('failed');
    }
  }

  return (
    <main dir={ar ? 'rtl' : 'ltr'} className="dark flex min-h-dvh items-start justify-center bg-background p-4 text-foreground sm:items-center">
      <section className="grid w-full max-w-md gap-4 rounded-[18px] border bg-card p-6">
        <h1 className="text-xl font-bold">{title}</h1>
        {state === 'done' ? (
          <p role="status" className="text-[15px]">{done}</p>
        ) : state === 'bad' ? (
          <p role="alert" className="text-[15px]">{ar ? 'هذا الرابط لا يعمل. افتحه من رسالة البريد الإلكتروني مرة أخرى.' : 'This link doesn’t work. Open it again from the email.'}</p>
        ) : (
          <>
            <p className="text-[15px] text-muted-foreground">{text}</p>
            {children}
            {state === 'failed' && <p role="alert" className="text-sm text-destructive">{ar ? 'لم تنجح العملية. حاول مرة أخرى.' : 'That didn’t work. Try again.'}</p>}
            <Button className="h-11" disabled={state === 'busy'} onClick={() => void press()}>
              {button}
            </Button>
          </>
        )}
      </section>
    </main>
  );
}
