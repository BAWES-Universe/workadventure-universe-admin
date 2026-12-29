import { leftWords } from '@/lib/left-screen-words';

describe('the words for a stopped page', () => {
  it('are in the first of the reader’s languages there are words for', () => {
    expect(leftWords(['ar-KW', 'en-US'])).toMatchObject({ lang: 'ar-SA', dir: 'rtl' });
    expect(leftWords(['sv-SE', 'fr', 'de-DE'])).toMatchObject({ lang: 'fr-FR', dir: 'ltr' });
    expect(leftWords(['en-GB', 'ar'])).toMatchObject({ lang: 'en-US', dir: 'ltr' });
    expect(leftWords(['PT-pt'])).toMatchObject({ lang: 'pt-BR' });
    expect(leftWords(['dsb'])).toMatchObject({ lang: 'dsb-DE' });
  });

  it('are in English for a reader of none of them', () => {
    for (const preferred of [[], ['sv-SE'], ['']]) {
      expect(leftWords(preferred)).toMatchObject({ lang: 'en-US', words: { back: 'Back to the page' } });
    }
  });

  it('leave nothing out in any language', () => {
    const languages = ['en-US', 'ar-SA', 'ca-ES', 'de-DE', 'dsb-DE', 'es-ES', 'fr-FR', 'hsb-DE', 'it-IT', 'ja-JP', 'ko-KR', 'nl-NL', 'pt-BR', 'zh-CN'];
    for (const language of languages) {
      const { lang, words } = leftWords([language]);
      expect(lang).toBe(language);
      expect(Object.values(words).every((word) => word.length > 0)).toBe(true);
    }
  });
});
