import { useEffect, useRef } from 'react';

/** The error box sits at the top of a long page: bring it to whoever just pressed Save at the bottom. */
export function useErrorInView(error: string | null) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) ref.current?.scrollIntoView?.({ block: 'center' });
  }, [error]);
  return ref;
}
