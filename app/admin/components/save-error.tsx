'use client';

import { AlertCircle } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { STALE_ADVICE, staleTitle, type StaleKind } from '@/lib/stale-save';

/** A settings page's error box. A refusal because of someone else's change keeps the form and offers the reload. */
export function SaveError({ error, kind }: { error: string; kind: StaleKind }) {
  if (error === `${staleTitle(kind)}. ${STALE_ADVICE}`) {
    return (
      <Alert variant="destructive">
        <AlertTitle className="font-semibold text-foreground">{staleTitle(kind)}</AlertTitle>
        <AlertDescription>
          <p>{STALE_ADVICE}</p>
          <Button type="button" className="mt-3" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="destructive">
      <AlertCircle className="h-4 w-4" />
      <AlertTitle>Error</AlertTitle>
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );
}
