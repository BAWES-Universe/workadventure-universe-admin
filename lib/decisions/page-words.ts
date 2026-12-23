import { marked } from 'marked';
import { defaultTreeAdapter, parse, type DefaultTreeAdapterMap } from 'parse5';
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

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

const BRINGS_WORDS = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base', 'portal', 'fencedframe']);
/** What a <link> may be for and still put nothing on the page. */
const QUIET_LINKS = new Set(['icon', 'shortcut', 'apple-touch-icon', 'preconnect', 'dns-prefetch', 'canonical', 'author', 'license']);

const FONTS = 'https://fonts.googleapis.com/';
/** A code library (they serve anyone's files) or a peer connection, named in a page that runs. */
const OUTSIDE = /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|RTCPeerConnection|RTCDataChannel/i;
/** The page's code sending itself elsewhere, in the ordinary ways of writing it. */
const LEAVES = /\b(?:window|document|self|top|parent|globalThis)\s*(?:\.\s*location|\[\s*["'`]location["'`]\s*\])\s*=(?!=)|\blocation\s*\.\s*(?:href\s*=(?!=)|(?:replace|assign)\s*\()|\bnavigation\s*\.\s*navigate\s*\(|\bopen\s*\([^()]{0,300}["'`]_(?:self|top|parent)["'`]|http-equiv[^>]{0,40}refresh/i;
/** `location = ...` on its own is the page's address, unless the code has its own thing of that name. The look-behinds stand after the word, so they run only where it is found. */
const BARE_LOCATION = /location(?<![\w$.-]location)(?<!\b(?:let|const|var)\s{1,10}location)\s*=(?![=>])/;
const OWN_LOCATION = /\b(?:let|const|var)\s{1,10}location\b/;
const CLICKS = /\.\s*click\s*\(/;

/** Markdown is only read up to this: its parser slows badly on long odd text, and a document that long is not a game. */
const MAX_DOCUMENT_CHARS = 20_000;
const MAX_ELEMENTS = 10_000;
const MAX_ATTRIBUTES = 50_000;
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

function cssBringsWords(source: string): boolean {
  const css = source.replace(/\/\*[\s\S]*?(\*\/|$)/g, '');
  // A letter or a figure written as an escape code in a string is shown as words nobody can read in the source. A bullet or an icon is no word
  for (const [string] of css.matchAll(/"(?:[^"\\\n]+|\\[\s\S])*"?|'(?:[^'\\\n]+|\\[\s\S])*'?/g)) {
    for (const [, hex] of string.matchAll(/\\([0-9a-f]{1,6})|\\[\s\S]/gi)) if (hex && /[\p{L}\p{N}]/u.test(fromHex(hex))) return true;
  }
  // Google's font sheets hold no words and nobody else can put a file there
  return /@import/i.test(readCss(css).replace(/@import\s*(?:url\(\s*)?["']?https:\/\/fonts\.googleapis\.com\/[^;]*;?/gi, ''));
}

/** What a page holds, each piece once: a browser-like parser can copy one element thousands of times, and each copy says the same. */
interface Found {
  code: Set<string>;
  values: Set<string>;
  css: Set<string>;
  outsideLink: boolean;
  attributes: number;
}

const textOf = (element: Element) => element.childNodes.map((child) => ('value' in child ? child.value : '')).join('');

/** True when the element itself brings words from outside; what has to be read is put in `found`. */
function elementBringsWords(element: Element, found: Found): boolean {
  const tag = element.tagName;
  if (BRINGS_WORDS.has(tag)) return true;
  found.attributes += element.attrs.length;
  if (found.attributes > MAX_ATTRIBUTES) return true;
  const attributes = new Map(element.attrs.map((attr) => [(attr.prefix ? attr.prefix + ':' : '') + attr.name.toLowerCase(), attr.value]));
  // A script with an address takes its code from there (an SVG script names it `href`)
  if (tag === 'script' && (attributes.has('src') || attributes.has('href') || attributes.has('xlink:href'))) return true;
  for (const [name, value] of attributes) {
    // A browser ignores spaces and control characters inside a scheme
    const address = value.replace(/[\u0000-\u0020]/g, '').toLowerCase();
    const goes = name === 'href' || name === 'xlink:href' || name === 'action' || name === 'formaction';
    if (goes && address.startsWith('data:') && !address.startsWith('data:image/')) return true;
    if (name.startsWith('on') || address.startsWith('javascript:')) found.code.add(value);
    // A link a person taps loads nothing into the page
    if (name === 'href' && (tag === 'a' || tag === 'area')) found.outsideLink ||= /^(?:https?:)?\/\//.test(address);
    else found.values.add(value);
  }
  if (tag === 'link' && !(attributes.get('href') ?? '').startsWith(FONTS) && !(attributes.get('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean).every((rel) => QUIET_LINKS.has(rel))) return true;
  if (tag === 'meta' && (attributes.get('http-equiv') ?? '').trim().toLowerCase() === 'refresh') return true;
  const style = attributes.get('style');
  if (style !== undefined) found.css.add(style);
  if (tag === 'style') found.css.add(textOf(element));
  if (tag === 'script') found.code.add(textOf(element));
  return false;
}

/** The page as a tree, or null when it cannot be read within bounds. */
function parsed(html: string, scriptingEnabled: boolean): Node | null {
  let made = 0;
  const createElement: typeof defaultTreeAdapter.createElement = (...args) => {
    if (++made > MAX_ELEMENTS) throw new Error('too_many_elements');
    return defaultTreeAdapter.createElement(...args);
  };
  try {
    return parse(html, { scriptingEnabled, treeAdapter: { ...defaultTreeAdapter, createElement } });
  } catch {
    return null;
  }
}

// Read both ways: a visitor's browser runs scripts, so to it <noscript> holds plain text which a `</noscript>` inside it ends; without
// scripts what it holds is read as elements
function inspect(html: string): boolean {
  const found: Found = { code: new Set(), values: new Set(), css: new Set(), outsideLink: false, attributes: 0 };
  for (const scripting of /<noscript/i.test(html) ? [true, false] : [true]) {
    const root = parsed(html, scripting);
    if (!root) return true;
    const stack: Node[] = [root];
    while (stack.length) {
      const node = stack.pop()!;
      if ('childNodes' in node) for (const child of node.childNodes) stack.push(child);
      if ('content' in node && node.content) stack.push(node.content);
      if (isElement(node) && elementBringsWords(node, found)) return true;
    }
  }
  for (const value of found.values) if (OUTSIDE.test(value)) return true;
  for (const css of found.css) if (OUTSIDE.test(css) || cssBringsWords(css)) return true;
  for (const code of found.code) {
    if (OUTSIDE.test(code) || LEAVES.test(code) || (BARE_LOCATION.test(code) && !OWN_LOCATION.test(code))) return true;
    if (found.outsideLink && CLICKS.test(code)) return true;
  }
  return false;
}

/** `length` is that of what will be sent: pictures written into the page are not sent, and are not counted. */
export function htmlBringsUnreadWords(html: string, length = html.length): boolean {
  // A very long unbroken run (a picture written as data) is slow to parse and holds no structure: its middle is left out. Both ends
  // stay, since a browser reads `.../src=` at the end of one as an attribute
  return length > MAX_TEXT_CHARS || inspect(html.replace(/[a-z0-9+/]+/gi, (run) => (run.length > 1_000 ? run.slice(0, 200) + run.slice(-200) : run)));
}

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
export function markdownBringsUnreadWords(markdown: string, length = markdown.length): boolean {
  if (length > MAX_DOCUMENT_CHARS || count(markdown, /[*_~[]/g) > MAX_MARKS || count(markdown, /[\r\n]/g) > MAX_LINES || tableCells(markdown) > MAX_TABLE_CELLS) return true;
  let html: string;
  try {
    html = marked.parse(markdown, { async: false }) as string;
  } catch {
    return true;
  }
  return inspect(html);
}
