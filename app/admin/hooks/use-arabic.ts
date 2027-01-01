'use client';

import { useSyncExternalStore } from 'react';

function listen(notify: () => void) {
  window.addEventListener('languagechange', notify);
  return () => window.removeEventListener('languagechange', notify);
}

export function useArabic() {
  return useSyncExternalStore(
    listen,
    () => navigator.language.startsWith('ar') || document.documentElement.lang.startsWith('ar'),
    () => false,
  );
}
