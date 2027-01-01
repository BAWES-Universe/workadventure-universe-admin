'use client';

import { useSyncExternalStore } from 'react';

const subscribe = (listener: () => void) => {
  window.addEventListener('languagechange', listener);
  return () => window.removeEventListener('languagechange', listener);
};

export function useAdminLanguage() {
  const ar = useSyncExternalStore(subscribe, () => navigator.language.startsWith('ar'), () => false);
  return ar ? { ar, lang: 'ar-SA', dir: 'rtl' } as const : { ar, lang: 'en-US', dir: 'ltr' } as const;
}
