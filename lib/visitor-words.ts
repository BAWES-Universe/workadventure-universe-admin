/**
 * What a website visitor wrote (their words, their file names, and replies they steered) as it is put in the owner's chat,
 * which reads markdown: quoted and escaped, so nothing of it becomes a heading, a button or a link under other words, and
 * every address shows in full.
 */

// Control characters and the marks that change the direction of text, which can show an address as something else
const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const ADDRESS = /https?:\/\/[^\s<>"`]+/gi;

export const withoutHidden = (text: string): string => text.replace(HIDDEN, '');

// These go as character references: the chat mends half-written markdown before drawing it, and that step reads past a
// backslash for them
const REFERENCES: Record<string, string> = { '[': '&#91;', ']': '&#93;', '<': '&lt;', '>': '&gt;', $: '&#36;' };

const inert = (text: string): string =>
  text
    .replace(/[\\`*_~[\]()<>#|!&$]/g, (c) => REFERENCES[c] ?? `\\${c}`)
    .replace(/:(?=\/\/)/g, '\\:')
    // A dot inside a name, so no preview card is drawn for a bare site name
    .replace(/(?<=[\p{L}\p{N}-])\.(?=[\p{L}\p{N}])/gu, '\\.');

/** An address as typed: up to a bracket that closes none of its own (the words around it go on there), less end punctuation. */
function addressIn(run: string): string {
  let open = 0;
  let end = 0;
  for (; end < run.length; end++) {
    if (run[end] === '(') open++;
    else if (run[end] === ')' && --open < 0) break;
  }
  return run.slice(0, end).replace(/[.,!?;:'[\]*_~]+$/, '');
}

function line(raw: string): string {
  let out = '';
  let at = 0;
  for (const match of raw.matchAll(ADDRESS)) {
    const address = addressIn(match[0]);
    // <address>: a link that reads as the address itself, with no preview card
    // What the chat's mending step would take for half-written markdown goes percent-encoded: the same address
    out += `${inert(raw.slice(at, match.index))}<${address.replace(/[()'*~$[\]]|_(?=_)|(?<=_)_/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}>`;
    at = match.index + address.length;
  }
  out += inert(raw.slice(at));
  // What would start a list, underline a heading or make a table
  return out.replace(/^([-+=:])/, '\\$1').replace(/^(\d{1,9})([.)])/, '$1\\$2');
}

/** One quoted block, a line for each line written. */
export const quoted = (text: string): string =>
  withoutHidden(text)
    .split(/\r\n|\r|\n/)
    .map((raw) => `> ${line(raw.trim())}`.trimEnd())
    .join('\n');
