import { useEffect, useRef } from 'react';

/**
 * The error box sits at the top of a long page: bring it to whoever just pressed Save at the bottom. A page that can
 * set the same error again in one render, before it was ever seen as cleared, counts its attempts in `attempt`.
 */
export function useErrorInView(error: string | null, attempt?: number) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) ref.current?.scrollIntoView?.({ block: 'center' });
  }, [error, attempt]);
  return ref;
}
