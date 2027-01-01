/**
 * The words of a lost tool sign-in notice (game #1819). Pure, so Orbit home can write the times in the viewer's clock and the
 * server can store the same text without them.
 */

/** What the notice on Orbit home carries so the page can draw its buttons and tell times in the viewer's clock. */
export interface ToolSignInNoticeData {
  botId: string;
  bot: string;
  universe: string | null;
  /** direct: a key app (game #2044) whose key the service stopped accepting, replaced in Apps. oauth: reconnect from the card; key: a key or token that was rejected (`shared`: of an app lent to the Brick, replaced on its own page in Apps); open: a connection with no sign-in that the tool server now wants one for (`header`: it sends an extra header, which was refused). */
  servers: { id: string; name: string; kind: 'oauth' | 'key' | 'open' | 'direct'; at: string; shared?: boolean; header?: boolean; borrowed?: boolean }[];
}

const listOf = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

const IN_GAME = 'In the game, open Chat, then Bricks, then Apps, and tap Replace key.';

/** For an App lent by someone else: the person told can only ask whoever manages it. */
function askToReconnect(names: string[], arabic = false) {
  const one = names.length === 1;
  if (arabic) {
    const list = names.map((name) => `«\u2068${name}\u2069»`).join(' و');
    return one
      ? `يحتاج تطبيق ${list} إلى إعادة الربط. اطلب ممّن شاركه معك إعادة ربطه من «التطبيقات».`
      : `تحتاج التطبيقات ${list} إلى إعادة الربط. اطلب ممّن شاركها معك إعادة ربطها من «التطبيقات».`;
  }
  return `${listOf(names)} ${one ? 'needs' : 'need'} to be reconnected. Ask the person who shared ${one ? 'it' : 'them'} with you to reconnect ${one ? 'it' : 'them'} in Apps.`;
}

/** Where a tap on a notice about refused keys goes: the Brick's Apps page, with that app's Replace key box open when there is just one. */
export function toolSignInHref(data: ToolSignInNoticeData): string | null {
  const here = data.servers.filter((server) => (server.kind === 'key' && !server.shared) || server.kind === 'open');
  if (here.length === 0) return null;
  const page = `/admin/bots/${data.botId}/mcp-servers`;
  return here.length === 1 && here[0].kind === 'key' ? `${page}?replace=${here[0].id}` : page;
}

/** Every server here refused a key the person can replace: the notice says just that, in the reader's language. */
function refusedKeys(data: ToolSignInNoticeData, formatTime: ((iso: string) => string) | undefined, arabic: boolean) {
  const { servers } = data;
  const names = servers.map((server) => server.name);
  const one = servers.length === 1;
  const shared = servers.every((server) => server.shared);
  const borrowed = servers.every((server) => server.borrowed);
  const at = one && formatTime ? formatTime(servers[0].at) : null;
  if (arabic) {
    const list = names.join(' و');
    return {
      title: `${data.bot} لا يستطيع استخدام ${list}`,
      badge: 'المفتاح مرفوض',
      body: `${data.universe ? `في ${data.universe}. ` : ''}رفض ${list} مفتاح هذا الـBrick${at ? ` الساعة ${at}` : ''}. ${
        borrowed ? askToReconnect(names, true) : shared ? 'في اللعبة، افتح المحادثة ثم Bricks ثم التطبيقات واضغط «استبدال المفتاح».' : one ? 'اضغط لاستبداله.' : 'اضغط لاستبدال المفاتيح.'
      }`,
    };
  }
  const times = !one && formatTime ? ` (${listOf(servers.map((server) => formatTime(server.at)))})` : '';
  const what = one
    ? `${names[0]} refused this Brick’s key${at ? ` at ${at}` : ''}.`
    : `${servers.length === 2 ? 'Both' : `All ${servers.length}`} refused this Brick’s key${times}.`;
  return {
    title: `${data.bot} can’t use ${listOf(names)}`,
    badge: 'Key refused',
    body: `${data.universe ? `In ${data.universe}. ` : ''}${what} ${borrowed ? askToReconnect(names) : shared ? IN_GAME : one ? 'Tap to replace it.' : 'Tap to replace them.'}`,
  };
}

/**
 * The words of the notice. Without `formatTime` it leaves the times out (the stored text); the page passes the viewer's clock, and
 * whether the reader's language is Arabic (only the refused-key words are written in it).
 */
export function describeToolSignIn(data: ToolSignInNoticeData, formatTime?: (iso: string) => string, arabic = false) {
  const { servers } = data;
  const names = servers.map((server) => server.name);
  // Key apps (game #2044) are fixed in Apps with one Replace key, for every Brick at once: the words are about the person's key, not "this bot's"
  const direct = servers.filter((server) => server.kind === 'direct');
  if (direct.length === servers.length) {
    const when = formatTime ? ` at ${formatTime(servers[0].at)}` : '';
    return {
      title: `${listOf(names)} stopped working`,
      badge: 'Key stopped working',
      body: `${data.universe ? `In ${data.universe}. ` : ''}${servers.length === 1 ? `${names[0]} stopped accepting your key${when}.` : `${listOf(names)} stopped accepting your keys.`} Your Bricks carry on without ${servers.length === 1 ? 'it' : 'them'}. In the game, open Chat, then Bricks, then Apps, and tap Replace key.`,
    };
  }
  // Keys alone, and all of them replaced in one place (this Brick's page, or the game's Apps for one lent to it)
  if (!direct.length && servers.every((server) => server.kind === 'key') && servers.every((server) => !!server.shared === !!servers[0].shared && !!server.borrowed === !!servers[0].borrowed)) {
    return refusedKeys(data, formatTime, arabic);
  }
  // A mix: the connections of the bot are told as before, and the key apps get their own sentence (they are never removed and added again)
  const rest = servers.filter((server) => server.kind !== 'direct');
  const directNote = direct.length ? ` ${listOf(direct.map((server) => server.name))} ${direct.length === 1 ? 'stopped accepting your key' : 'stopped accepting your keys'}: in the game, open Chat, then Bricks, then Apps, and tap Replace key.` : '';
  // A key is replaced on the Brick's page. A lent app's key is replaced on its own page, and an app that now wants a sign-in is added again
  const replaceHere = rest.filter((server) => server.kind === 'key' && !server.shared);
  const lentKeys = rest.filter((server) => server.kind === 'key' && server.shared && !server.borrowed);
  const open = rest.filter((server) => server.kind === 'open' && !server.borrowed);
  // Someone else's App: whatever went wrong, only they can change it
  const borrowedHeader = rest.filter((server) => server.borrowed && server.kind === 'open' && server.header);
  const borrowedOther = rest.filter((server) => server.borrowed && !borrowedHeader.includes(server));
  const signIns = rest.filter((server) => server.kind === 'oauth');
  const times = formatTime ? rest.map((server) => formatTime(server.at)) : [];
  const where = data.universe ? `In ${data.universe}. ` : '';
  const one = rest.length === 1;
  const restNames = rest.map((server) => server.name);
  const keys = rest.filter((server) => server.kind === 'key').length;
  const what = keys === 0 ? 'sign-in' : keys === rest.length ? 'key' : 'sign-in or key';
  const stopped = one
    ? `${restNames[0]} stopped accepting this Brick’s ${what}${formatTime ? ` at ${times[0]}` : ''}.`
    : `${rest.length === 2 ? 'Both' : `All ${rest.length}`} stopped accepting this Brick’s ${what}${formatTime ? ` (${listOf(times)})` : ''}.`;
  const next: string[] = [];
  if (signIns.length === rest.length) {
    next.push(one ? 'Until it’s reconnected, this Brick answers without its apps and tells people who ask for them.' : 'Until they’re reconnected, this Brick answers without them and tells people who ask.');
  }
  if (replaceHere.length) next.push(one && !direct.length ? 'Tap to replace it.' : `Tap to replace the key of ${listOf(replaceHere.map((server) => server.name))}.`);
  if (lentKeys.length) next.push(`For ${listOf(lentKeys.map((server) => server.name))}: ${IN_GAME}`);
  // A Brick's own App is put right where it is edited; a lent one changes only by connecting it again
  const fix = (servers: typeof open, verb: 'add' | 'change') => {
    const own = servers.filter((server) => !server.shared);
    const lent = servers.filter((server) => server.shared);
    const named = (some: typeof open) => (own.length && lent.length ? `For ${listOf(some.map((server) => server.name))}: in` : 'In');
    const how: string[] = [];
    if (own.length) how.push(`${named(own)} the game, open ${own.length === 1 ? 'this App' : 'each of these Apps'} and tap Edit server to ${verb} it.`);
    if (lent.length) how.push(`${named(lent)} the game, open Chat, then Bricks, then Apps, disconnect ${lent.length === 1 ? 'it' : 'them'} and connect ${lent.length === 1 ? 'it' : 'them'} again.`);
    return how.join(' ');
  };
  const wantSignIn = open.filter((server) => !server.header);
  const badHeader = open.filter((server) => server.header);
  if (wantSignIn.length) next.push(`${listOf(wantSignIn.map((server) => server.name))} now ${wantSignIn.length === 1 ? 'asks' : 'ask'} for a sign-in. ${fix(wantSignIn, 'add')}`);
  if (badHeader.length) next.push(`${listOf(badHeader.map((server) => server.name))} refused what ${badHeader.length === 1 ? 'its' : 'their'} extra header sends. ${fix(badHeader, 'change')}`);
  if (borrowedOther.length) next.push(askToReconnect(borrowedOther.map((server) => server.name)));
  if (borrowedHeader.length) next.push(`${listOf(borrowedHeader.map((server) => server.name))} rejected an extra header. Ask the owner to update the server settings.`);
  const opened = rest.filter((server) => server.kind === 'open');
  return {
    title: `${data.bot} can’t use ${listOf(names)}`,
    badge: signIns.length ? 'Sign-in expired' : opened.length === rest.length ? (opened.every((server) => server.header) ? 'Extra header rejected' : 'Sign-in needed') : keys === rest.length ? 'Key refused' : 'Not working',
    body: `${where}${stopped} ${next.join(' ')}${directNote}`,
  };
}
