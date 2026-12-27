/**
 * The words of the screen shown when a page tried to go to another website (components/artifact-frame.tsx), in the
 * languages of the game, whose own screen they are copied from. The reader's browser picks one; English otherwise.
 */
/** `open` names the other website where it says `{site}`. */
export type LeftWords = { title: string; notPart: string; back: string; open: string };

const WORDS = {
  'en-US': {
    title: 'This page tried to send you to another website',
    notPart: "It isn't part of this page. Don't type a password there unless you know that website.",
    back: 'Back to the page',
    open: "Open {site}'s homepage",
  },
  'ar-SA': {
    title: 'حاولت هذه الصفحة نقلك إلى موقع آخر',
    notPart: 'هذا الموقع ليس جزءًا من هذه الصفحة. لا تكتب كلمة مرور فيه إلا إذا كنت تعرف هذا الموقع.',
    back: 'العودة إلى الصفحة',
    open: 'فتح الصفحة الرئيسية لموقع {site}',
  },
  'ca-ES': {
    title: 'Aquesta pàgina ha intentat enviar-te a un altre lloc web',
    notPart: "No forma part d'aquesta pàgina. No hi escriguis cap contrasenya si no coneixes aquest lloc web.",
    back: 'Torna a la pàgina',
    open: "Obre la pàgina d'inici de {site}",
  },
  'de-DE': {
    title: 'Diese Seite wollte dich zu einer anderen Website schicken',
    notPart: 'Sie gehört nicht zu dieser Seite. Gib dort kein Passwort ein, wenn du diese Website nicht kennst.',
    back: 'Zurück zur Seite',
    open: 'Startseite von {site} öffnen',
  },
  'dsb-DE': {
    title: 'Toś ten bok jo wopytał, śi na druge websedło pósłaś',
    notPart: 'Njesłuša k toś tomu bokoju. Njezapiš tam gronidło, jolic to websedło njeznajoš.',
    back: 'Slědk k bokoju',
    open: 'Startowy bok wót {site} wócyniś',
  },
  'es-ES': {
    title: 'Esta página intentó enviarte a otro sitio web',
    notPart: 'No forma parte de esta página. No escribas ninguna contraseña allí si no conoces ese sitio web.',
    back: 'Volver a la página',
    open: 'Abrir la página de inicio de {site}',
  },
  'fr-FR': {
    title: 'Cette page a essayé de vous envoyer vers un autre site',
    notPart: 'Il ne fait pas partie de cette page. N’y saisissez aucun mot de passe si vous ne connaissez pas ce site.',
    back: 'Revenir à la page',
    open: 'Ouvrir la page d’accueil de {site}',
  },
  'hsb-DE': {
    title: 'Tuta strona je spytała, će na druhe websydło pósłać',
    notPart: 'Njesłuša k tutej stronje. Njezapodaj tam hesło, jeli to websydło njeznaješ.',
    back: 'Wróćo k stronje',
    open: 'Startowu stronu wot {site} wočinić',
  },
  'it-IT': {
    title: 'Questa pagina ha provato a mandarti su un altro sito',
    notPart: 'Non fa parte di questa pagina. Non digitare una password lì se non conosci quel sito.',
    back: 'Torna alla pagina',
    open: 'Apri la pagina iniziale di {site}',
  },
  'ja-JP': {
    title: 'このページは別のウェブサイトへ移動させようとしました',
    notPart: 'そのサイトはこのページの一部ではありません。知らないサイトならパスワードを入力しないでください。',
    back: 'ページに戻る',
    open: '{site}のトップページを開く',
  },
  'ko-KR': {
    title: '이 페이지가 다른 웹사이트로 이동시키려 했습니다',
    notPart: '이 페이지에 속한 사이트가 아닙니다. 모르는 사이트라면 비밀번호를 입력하지 마세요.',
    back: '페이지로 돌아가기',
    open: '{site} 홈페이지 열기',
  },
  'nl-NL': {
    title: 'Deze pagina probeerde je naar een andere website te sturen',
    notPart: 'Die hoort niet bij deze pagina. Typ daar geen wachtwoord als je die website niet kent.',
    back: 'Terug naar de pagina',
    open: 'Startpagina van {site} openen',
  },
  'pt-BR': {
    title: 'Esta página tentou enviar você para outro site',
    notPart: 'Ele não faz parte desta página. Não digite uma senha lá se você não conhece esse site.',
    back: 'Voltar à página',
    open: 'Abrir a página inicial de {site}',
  },
  'zh-CN': {
    title: '此页面试图将你带到另一个网站',
    notPart: '该网站不属于此页面。如果你不了解这个网站，请勿在那里输入密码。',
    back: '返回页面',
    open: '打开 {site} 的首页',
  },
} satisfies Record<string, LeftWords>;

type Language = keyof typeof WORDS;
const LANGUAGES = Object.keys(WORDS) as Language[];

/**
 * The first of the reader's languages that there are words for, matched as the game matches them: the same tag, or else
 * another country's of the same language.
 */
export function leftWords(preferred: readonly string[]): { lang: Language; dir: 'ltr' | 'rtl'; words: LeftWords } {
  let lang: Language = 'en-US';
  for (const tag of preferred) {
    const wanted = tag.toLowerCase();
    const found =
      LANGUAGES.find((one) => one.toLowerCase() === wanted) ??
      LANGUAGES.find((one) => one.toLowerCase().startsWith(`${wanted.split('-')[0]}-`));
    if (found) {
      lang = found;
      break;
    }
  }
  return { lang, dir: lang === 'ar-SA' ? 'rtl' : 'ltr', words: WORDS[lang] };
}
