import { marked } from 'marked';
import { defaultTreeAdapter, Parser, type DefaultTreeAdapterMap } from 'parse5';
import type { Unread } from '@/lib/discover-reasons';
import { MAX_TEXT_CHARS } from './engine';

/**
 * Could this page show words that are not in its source? Its own scripts and drawing code are part of the source and are judged
 * with it (decided 23 Dec 2026: games and apps are judged by their code), and pictures are not checked. What is left is content from
 * outside. A page's lock (lib/artifact-pass.ts) gives it no network but the common code libraries, which serve anyone's files, and
 * Google's fonts; peer connections and the page sending itself elsewhere are not covered by it. A page that names one of those,
 * or holds a script with an address, a frame, an embedded object or an outside stylesheet, counts as only partly read, so it is
 * never passed by itself. A page that hides its words in its code can get through: that was accepted.
 *
 * The page is parsed the way a browser parses it, so a `>` inside a quoted value ends nothing. Parsing is synchronous, and a parser
 * can be kept busy for a very long time by what it is given, so a source is only parsed within bounds: its length, markdown's marks,
 * lines and table cells, and the number of elements made (a browser-like parser can make thousands from a few, by re-opening them).
 * Anything over counts as not read.
 */

/** Why words may be shown that are not in the source. */
export type PageUnread = Exclude<Unread, 'secret' | 'media'>;

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

const BRINGS_WORDS = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base', 'portal', 'fencedframe']);
/** What a <link> may be for and still put nothing on the page. */
const QUIET_LINKS = new Set(['icon', 'shortcut', 'apple-touch-icon', 'preconnect', 'dns-prefetch', 'canonical', 'author', 'license']);

const FONTS = 'https://fonts.googleapis.com/';
/** A code library (they serve anyone's files), named in a page that runs. */
const LIBRARY = /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com/i;
/** A peer connection: words can arrive over it, though nothing is loaded from a website. */
const PEERS = /RTCPeerConnection|RTCDataChannel/i;
/** The cause a text names by itself: only a library is "code from another website". */
const outside = (text: string): PageUnread | null => (LIBRARY.test(text) ? 'code' : PEERS.test(text) ? 'other' : null);
/** The page's code sending itself elsewhere, in the ordinary ways of writing it. */
const LEAVES = /\b(?:window|document|self|top|parent|globalThis)\s*(?:\.\s*location|\[\s*["'`]location["'`]\s*\])\s*=(?!=)|\blocation\s*(?:\.\s*href\s*|\[\s*["'`]href["'`]\s*\]\s*)=(?!=)|\blocation\s*\.\s*(?:replace|assign)\s*\(|\bnavigation\s*\.\s*navigate\s*\(|\bopen\s*\([^;\n]{0,300}?["'`]_(?:self|top|parent)["'`]|\bhttpEquiv\b|http-equiv[^>]{0,40}refresh/i;
/** `location = ...` on its own is the page's address, unless the code has its own thing of that name. The look-behinds stand after the word, so they run only where it is found. */
const BARE_LOCATION = /location(?<![\w$.-]location)(?<!\b(?:let|const|var)\s{1,10}location)\s*=(?![=>])/;
const OWN_LOCATION = /\b(?:let|const|var)\s{1,10}location\b/;
/** Set to an address, it is the page's whatever else is called that. */
const LOCATION_TO_ADDRESS = /location(?<![\w$.-]location)\s*=\s*["'`](?:https?:)?\/\//i;
const CLICKS = /\.\s*click\s*\(|\bdispatchEvent\s*\(/;
/** An address written in the code (the names XML uses are addresses in form only). */
const ADDRESS = /["'`](?:https?:)?\/\/(?!www\.w3\.org)[a-z0-9]/i;

/** Markdown is only read up to this: its parser slows badly on long odd text, and a document that long is not a game. */
const MAX_DOCUMENT_CHARS = 20_000;
const MAX_ELEMENTS = 10_000;
const MAX_ATTRIBUTES = 50_000;
// A browser-like parser slows with the square of these: how deep elements are open, and how many attributes one tag (or the page's own
// element, which collects them from every repeated tag) holds. Chrome itself stops nesting at 512
const MAX_DEPTH = 512;
const MAX_TAG_ATTRIBUTES = 500;
const MAX_MARKS = 1_000;
const MAX_LINES = 5_000;
const MAX_TABLE_CELLS = 20_000;

const isElement = (node: Node): node is Element => 'tagName' in node;
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** CSS as a browser reads its at-rules: comments gone, escapes resolved. */
const readCss = (css: string) =>
  css.replace(/\\([0-9a-f]{1,6})\s?|\\([^\n])/gi, (_all, hex: string | undefined, char: string | undefined) => (hex ? fromHex(hex) : char!));

function fromHex(hex: string): string {
  const code = parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

function cssBringsWords(source: string): PageUnread | null {
  const css = source.replace(/\/\*[\s\S]*?(\*\/|$)/g, '');
  // A letter or a figure written as an escape code in a string is shown as words nobody can read in the source. A bullet or an icon is no word
  for (const [string] of css.matchAll(/"(?:[^"\\\n]+|\\[\s\S])*"?|'(?:[^'\\\n]+|\\[\s\S])*'?/g)) {
    for (const [, hex] of string.matchAll(/\\([0-9a-f]{1,6})|\\[\s\S]/gi)) if (hex && /[\p{L}\p{N}]/u.test(fromHex(hex))) return 'other';
  }
  // Google's font sheets hold no words and nobody else can put a file there
  const imports = readCss(css).replace(/@import\s*(?:url\(\s*)?["']?https:\/\/fonts\.googleapis\.com\/[^;]*;?/gi, '');
  if (!/@import/i.test(imports)) return null;
  // A file beside the page is unread too, but nothing of it comes from another website, and the maker is not told that it does
  const addresses = [...imports.matchAll(/@import\s*(?:url\(\s*)?["']?\s*([^"')\s;]*)/gi)];
  return addresses.some(([, address]) => elsewhere(address)) ? 'code' : 'other';
}

/** What a page holds, each piece once: a browser-like parser can copy one element thousands of times, and each copy says the same. */
interface Found {
  code: Set<string>;
  values: Set<string>;
  css: Set<string>;
  /** Links and words: nothing by themselves, but a script can read a library's address out of them. */
  inert: Set<string>;
  outsideLink: boolean;
  attributes: number;
}

const textOf = (element: Element) => element.childNodes.map((child) => ('value' in child ? child.value : '')).join('');

/** Whether an address leads to another website, and not to a file beside the page. */
const elsewhere = (address: string | undefined) => /^\s*(?:https?:)?\/\//i.test(address ?? '');

/** Why the element itself brings words from outside, or null; what has to be read is put in `found`. */
function elementBringsWords(element: Element, found: Found): PageUnread | null {
  const tag = element.tagName;
  // <base> loads nothing by itself: it changes where the page's addresses lead
  if (BRINGS_WORDS.has(tag)) return tag === 'base' ? 'other' : 'embed';
  found.attributes += element.attrs.length;
  if (found.attributes > MAX_ATTRIBUTES) return 'long';
  const attributes = new Map(element.attrs.map((attr) => [(attr.prefix ? attr.prefix + ':' : '') + attr.name.toLowerCase(), attr.value]));
  // A script with an address takes its code from there (an SVG script names it `href`)
  if (tag === 'script' && (attributes.has('src') || attributes.has('href') || attributes.has('xlink:href'))) {
    return elsewhere(attributes.get('src') ?? attributes.get('href') ?? attributes.get('xlink:href')) ? 'code' : 'other';
  }
  for (const [name, value] of attributes) {
    // A browser ignores spaces and control characters inside a scheme
    const address = value.replace(/[\u0000-\u0020]/g, '').toLowerCase();
    const goes = name === 'href' || name === 'xlink:href' || name === 'action' || name === 'formaction';
    if (goes && address.startsWith('data:') && !address.startsWith('data:image/')) return 'embed';
    if (name.startsWith('on') || address.startsWith('javascript:')) found.code.add(value);
    // A link a person taps loads nothing into the page
    if (name === 'href' && (tag === 'a' || tag === 'area')) {
      found.outsideLink ||= /^(?:https?:)?\/\//.test(address);
      found.inert.add(value);
    } else found.values.add(value);
  }
  if (tag === 'link' && !(attributes.get('href') ?? '').startsWith(FONTS) && !(attributes.get('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean).every((rel) => QUIET_LINKS.has(rel))) {
    return elsewhere(attributes.get('href')) ? 'code' : 'other';
  }
  if (tag === 'meta' && (attributes.get('http-equiv') ?? '').trim().toLowerCase() === 'refresh') return 'other';
  const style = attributes.get('style');
  if (style !== undefined) found.css.add(style);
  if (tag === 'style') found.css.add(textOf(element));
  if (tag === 'script') found.code.add(textOf(element));
  return null;
}

/** The page as a tree, or null when it cannot be read within bounds. */
function parsed(html: string, scriptingEnabled: boolean): Node | null {
  let made = 0;
  let open = 0;
  const bound = (within: boolean) => {
    if (!within) throw new Error('out_of_bounds');
  };
  const treeAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    createElement: (...args) => {
      bound(++made <= MAX_ELEMENTS);
      return defaultTreeAdapter.createElement(...args);
    },
    onItemPush: () => bound(++open <= MAX_DEPTH),
    onItemPop: () => {
      open -= 1;
    },
    adoptAttributes: (recipient, attrs) => {
      bound(recipient.attrs.length + attrs.length <= MAX_TAG_ATTRIBUTES);
      defaultTreeAdapter.adoptAttributes(recipient, attrs);
    },
  };
  try {
    const parser = new Parser<DefaultTreeAdapterMap>({ scriptingEnabled, treeAdapter });
    // parse5 has no setting for this: it checks every new attribute against all before it. A test holds this to the parser in use
    const tokenizer = parser.tokenizer as unknown as { _leaveAttrName(): void; currentToken: { attrs: unknown[] } };
    const leave = tokenizer._leaveAttrName;
    tokenizer._leaveAttrName = function (this: typeof tokenizer) {
      bound(this.currentToken.attrs.length < MAX_TAG_ATTRIBUTES);
      leave.call(this);
    };
    parser.tokenizer.write(html, true);
    return parser.document;
  } catch {
    return null;
  }
}

// Read both ways: a visitor's browser runs scripts, so to it <noscript> holds plain text which a `</noscript>` inside it ends; without
// scripts what it holds is read as elements
function inspect(html: string): PageUnread | null {
  const found: Found = { code: new Set(), values: new Set(), css: new Set(), inert: new Set(), outsideLink: false, attributes: 0 };
  for (const scripting of /<noscript/i.test(html) ? [true, false] : [true]) {
    const root = parsed(html, scripting);
    if (!root) return 'long';
    const stack: Node[] = [root];
    while (stack.length) {
      const node = stack.pop()!;
      if ('childNodes' in node) for (const child of node.childNodes) stack.push(child);
      if ('content' in node && node.content) stack.push(node.content);
      if ('value' in node) found.inert.add(node.value);
      const cause = isElement(node) ? elementBringsWords(node, found) : null;
      if (cause) return cause;
    }
  }
  for (const value of found.values) {
    const cause = outside(value);
    if (cause) return cause;
  }
  for (const css of found.css) {
    const cause = outside(css) ?? cssBringsWords(css);
    if (cause) return cause;
  }
  if (!found.code.size) return null;
  // With code on the page, a library named anywhere (a link, the words, a comment) can be what it loads
  const named = outside(html);
  if (named) return named;
  for (const text of found.inert) {
    const cause = outside(text);
    if (cause) return cause;
  }
  let clicks = false;
  let address = found.outsideLink;
  for (const code of found.code) {
    const cause = outside(code);
    if (cause) return cause;
    // The page sends itself elsewhere: that loads nothing into it
    if (LEAVES.test(code) || LOCATION_TO_ADDRESS.test(code) || (BARE_LOCATION.test(code) && !OWN_LOCATION.test(code))) return 'other';
    clicks ||= CLICKS.test(code);
    address ||= ADDRESS.test(code);
  }
  return clicks && address ? 'other' : null;
}

/** `length` is that of what will be sent: pictures written into the page are not sent, and are not counted. */
export function htmlUnreadCause(html: string, length = html.length): PageUnread | null {
  if (length > MAX_TEXT_CHARS) return 'long';
  // A very long unbroken run (a picture written as data) is slow to parse and holds no structure: its middle is left out. Both ends
  // stay, since a browser reads `.../src=` at the end of one as an attribute
  return inspect(html.replace(/[a-z0-9+/]+/gi, (run) => (run.length > 1_000 ? run.slice(0, 200) + run.slice(-200) : run)));
}
export const htmlBringsUnreadWords = (html: string, length = html.length): boolean => htmlUnreadCause(html, length) !== null;

/** How many cells markdown's tables could have: every row of one is as wide as its widest, so a few characters can ask for millions. */
function tableCells(markdown: string): number {
  let cells = 0;
  let rows = 0;
  let widest = 0;
  // A table ends at a blank line at the latest
  for (const line of [...markdown.split(/\r\n|\r|\n/), '']) {
    if (/^[ \t]*$/.test(line)) {
      cells += rows * widest;
      rows = widest = 0;
    } else {
      rows += 1;
      widest = Math.max(widest, count(line, /\|/g));
    }
  }
  return cells;
}

/** A document is judged as what it is shown as: the HTML its markdown (with any HTML written in it) becomes. */
export function markdownUnreadCause(markdown: string, length = markdown.length): PageUnread | null {
  if (length > MAX_DOCUMENT_CHARS || count(markdown, /[*_~[]/g) > MAX_MARKS || count(markdown, /[\r\n]/g) > MAX_LINES || tableCells(markdown) > MAX_TABLE_CELLS) return 'long';
  let html: string;
  try {
    html = marked.parse(markdown, { async: false }) as string;
  } catch {
    return 'other';
  }
  return inspect(html);
}
export const markdownBringsUnreadWords = (markdown: string, length = markdown.length): boolean => markdownUnreadCause(markdown, length) !== null;
