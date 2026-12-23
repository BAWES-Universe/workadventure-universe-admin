import { marked } from 'marked';
import { defaultTreeAdapter, parse, type DefaultTreeAdapterMap } from 'parse5';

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
/** In a page that runs: a code library, a peer connection, or the page sending itself elsewhere. */
const OUTSIDE = /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|RTCPeerConnection|RTCDataChannel/i;
const LEAVES = /\b(?:window|document|self|top|parent|globalThis)\s*\.\s*location\s*=(?!=)|\blocation\s*\.\s*(?:href\s*=(?!=)|(?:replace|assign)\s*\()|\blocation\s*=\s*["'`]/;

/** A source longer than what is sent is cut and counts as partly read anyway, so it is not parsed at all. */
const MAX_SOURCE_CHARS = 20_000;
const MAX_ELEMENTS = 10_000;
const MAX_MARKS = 1_000;
const MAX_LINES = 5_000;
const MAX_TABLE_CELLS = 20_000;

const isElement = (node: Node): node is Element => 'tagName' in node;
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** CSS as a browser reads its at-rules: comments gone, escapes resolved. */
const readCss = (css: string) =>
  css.replace(/\/\*[\s\S]*?(\*\/|$)/g, '').replace(/\\([0-9a-f]{1,6})\s?|\\([^\n])/gi, (_all, hex: string | undefined, char: string | undefined) => {
    const code = hex ? parseInt(hex, 16) : 0;
    return hex ? (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '') : char!;
  });

function cssBringsWords(css: string): boolean {
  // Text written as escape codes is shown as words nobody can read in the source
  if (/content\s*:[^;{}]*\\/i.test(css)) return true;
  // Google's font sheets hold no words and nobody else can put a file there
  return /@import/i.test(readCss(css).replace(/@import\s*(?:url\(\s*)?["']?https:\/\/fonts\.googleapis\.com\/[^;]*;?/gi, ''));
}

function elementBringsWords(element: Element): boolean {
  const tag = element.tagName;
  if (BRINGS_WORDS.has(tag)) return true;
  const attributes = new Map(element.attrs.map((attr) => [(attr.prefix ? attr.prefix + ':' : '') + attr.name.toLowerCase(), attr.value]));
  // A script with an address takes its code from there (an SVG script names it `href`)
  if (tag === 'script' && (attributes.has('src') || attributes.has('href') || attributes.has('xlink:href'))) return true;
  for (const [name, value] of attributes) {
    // A browser ignores spaces and control characters inside a scheme
    const address = value.replace(/[\u0000-\u0020]/g, '').toLowerCase();
    if ((name === 'href' || name === 'xlink:href' || name === 'action' || name === 'formaction') && address.startsWith('data:') && !address.startsWith('data:image/')) return true;
  }
  if (tag === 'link' && !(attributes.get('href') ?? '').startsWith(FONTS) && !(attributes.get('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean).every((rel) => QUIET_LINKS.has(rel))) return true;
  if (tag === 'meta' && (attributes.get('http-equiv') ?? '').trim().toLowerCase() === 'refresh') return true;
  const style = attributes.get('style');
  if (style !== undefined && cssBringsWords(style)) return true;
  return tag === 'style' && cssBringsWords(element.childNodes.map((child) => ('value' in child ? child.value : '')).join(''));
}

/** The page as a tree, or null when it cannot be read within bounds. With scripting off, what <noscript> holds is read as elements. */
function parsed(html: string): Node | null {
  let made = 0;
  const createElement: typeof defaultTreeAdapter.createElement = (...args) => {
    if (++made > MAX_ELEMENTS) throw new Error('too_many_elements');
    return defaultTreeAdapter.createElement(...args);
  };
  try {
    return parse(html, { scriptingEnabled: false, treeAdapter: { ...defaultTreeAdapter, createElement } });
  } catch {
    return null;
  }
}

function inspect(html: string): boolean {
  const root = parsed(html);
  if (!root) return true;
  const stack: Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if ('childNodes' in node) stack.push(...node.childNodes);
    if ('content' in node && node.content) stack.push(node.content);
    if (isElement(node) && elementBringsWords(node)) return true;
  }
  return false;
}

export function htmlBringsUnreadWords(html: string): boolean {
  return html.length > MAX_SOURCE_CHARS || OUTSIDE.test(html) || LEAVES.test(html) || inspect(html);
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
export function markdownBringsUnreadWords(markdown: string): boolean {
  if (markdown.length > MAX_SOURCE_CHARS || count(markdown, /[*_~[]/g) > MAX_MARKS || count(markdown, /[\r\n]/g) > MAX_LINES || tableCells(markdown) > MAX_TABLE_CELLS) return true;
  let html: string;
  try {
    html = marked.parse(markdown, { async: false }) as string;
  } catch {
    return true;
  }
  return inspect(html);
}
