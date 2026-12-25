'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPageAiHost, type AiState } from '@/lib/page-ai-host';

/** The words under a page with an AI job, in the two languages of this public page's reader. The game's window has its own copy in every language. */
export const AI_WORDS = {
  en: {
    on: 'Written by AI. What you type is sent to an AI service to make the answer. Universe doesn’t keep it.',
    makersServer: 'Written by AI. What you type is sent to the page maker’s own AI server to make the answer, and it may keep it. Universe doesn’t keep it.',
    usedUp: 'No more AI answers today. Come back tomorrow. The rest of the page still works.',
    makerOut: 'No more AI answers for now. Try again later. The rest of the page still works.',
    off: 'The AI in this page is off right now. The rest of the page still works.',
  },
  ar: {
    on: 'كتبه الذكاء الاصطناعي. ما تكتبه يُرسل إلى خدمة ذكاء اصطناعي لإعداد الإجابة. لا يحتفظ Universe به.',
    makersServer: 'كتبه الذكاء الاصطناعي. ما تكتبه يُرسل إلى خادم الذكاء الاصطناعي الخاص بصانع الصفحة لإعداد الإجابة، وقد يحتفظ به. لا يحتفظ Universe به.',
    usedUp: 'انتهت إجابات الذكاء الاصطناعي لهذا اليوم. عُد غدًا. باقي الصفحة يعمل كالمعتاد.',
    makerOut: 'لا مزيد من إجابات الذكاء الاصطناعي الآن. حاول مرة أخرى لاحقًا. باقي الصفحة يعمل كالمعتاد.',
    off: 'الذكاء الاصطناعي في هذه الصفحة متوقف الآن. باقي الصفحة يعمل كالمعتاد.',
  },
} as const;

export function aiLine(state: AiState, language: 'en' | 'ar'): string | null {
  const words = AI_WORDS[language];
  if (state.state === 'none') return null;
  if (state.state !== 'on') return words.off;
  if (state.usedUp) return state.makerOut ? words.makerOut : words.usedUp;
  return state.makersServer ? words.makersServer : words.on;
}

const readerLanguage = (): 'en' | 'ar' => (navigator.language.toLowerCase().startsWith('ar') ? 'ar' : 'en');
const unchanging = () => () => {};

/** Listens to the page's frame and draws the one line under it. A page with no AI job draws nothing. */
export function PageAiBridge({ artifactId }: { artifactId: string }) {
  const [state, setState] = useState<AiState>({ state: 'none', usedUp: false, makerOut: false, makersServer: false });
  // English on the server, the reader's own on their screen
  const language = useSyncExternalStore(unchanging, readerLanguage, () => 'en' as const);

  useEffect(() => {
    const host = createPageAiHost({
      artifactId,
      frame: () => document.querySelector<HTMLIFrameElement>('iframe[data-artifact-frame]')?.contentWindow,
      onState: setState,
    });
    window.addEventListener('message', host.onMessage);
    return () => {
      window.removeEventListener('message', host.onMessage);
      host.destroy();
    };
  }, [artifactId]);

  const line = aiLine(state, language);
  if (!line) return null;
  return (
    <p
      role="status"
      data-testid="pageAiLine"
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      className="m-0 shrink-0 px-4 pb-[max(3rem,env(safe-area-inset-bottom))] pt-2 text-[12.5px] leading-[1.45] text-[#b3acc7] [font-family:var(--font-inter),system-ui,sans-serif] print:hidden"
    >
      {line}
    </p>
  );
}
