import { marked } from 'marked';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { MAX_TEXT_CHARS } from './engine';

/**
 * Could this page show something the text check does not read? The page is parsed the way a browser parses it (so a `>` inside a
 * quoted value ends nothing), and only what is known to show nothing but text is let through: anything else counts as a picture that
 * was not checked, and the page waits.
 *
 * CSS can draw without a single picture. That cannot be proven from the source, so what drawing needs is caught: shapes cut out of
 * boxes, very long or very many layered declarations, many gradients, many painted or tiny boxes. Ordinary shadows and gradients
 * count as text.
 *
 * Parsing is synchronous and some short inputs take a parser a very long time, so only a page of ordinary size and markup is parsed
 * at all: a bigger one counts as not checked (its text would be cut short anyway, so it could never pass).
 */

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

const TEXT_ELEMENTS = new Set((
  'html head body title meta style a abbr acronym address article aside b bdi bdo big blockquote br button caption center cite code col ' +
  'colgroup data datalist dd del details dfn dialog div dl dt em fieldset figcaption figure font footer form h1 h2 h3 h4 h5 h6 header ' +
  'hgroup hr i input ins kbd label legend li main mark menu meter nav noscript ol optgroup option output p pre progress q rp rt ruby s ' +
  'samp search section select small span strike strong sub summary sup table tbody td template textarea tfoot th thead time tr tt u ul ' +
  'var wbr reviewed-picture ' +
  // Sound and video are named as their own kinds of content by the reader, and anything they load is caught by its attribute
  'audio video source track'
).split(' '));
const INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', 'month', 'week',
  'checkbox', 'radio', 'range', 'submit', 'button', 'reset', 'password', 'hidden', 'color']);
const HTTP_EQUIV = new Set(['content-type', 'content-language', 'x-ua-compatible']);
const LOADS = new Set(['src', 'srcset', 'poster', 'background', 'data', 'lowsrc', 'dynsrc', 'xlink:href']);
const VOID = new Set(['br', 'col', 'hr', 'input', 'meta', 'wbr', 'reviewed-picture', 'textarea', 'option', 'progress', 'meter']);

const MAX_DECLARATION_COMMAS = 32;
const MAX_LAYERS = 128;
const MAX_GRADIENTS = 12;
const MAX_PAINTED = 64;
const MAX_TINY = 200;
/** What is parsed at all: how long, how many angle brackets, and how many of markdown's own marks. */
const MAX_MARKUP = 2_000;
const MAX_MARKS = 1_000;

const isElement = (node: Node): node is Element => 'tagName' in node;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
const tooMuchToParse = (source: string) => source.length > MAX_TEXT_CHARS || count(source, /[<>]/g) > MAX_MARKUP;

/** The commas between layers, not the ones inside `rgba(...)` and the like. */
function layers(declaration: string): number {
  let bare = declaration;
  for (let before = ''; before !== bare;) {
    before = bare;
    bare = bare.replace(/\([^()]*\)/g, '');
  }
  return count(bare, /,/g);
}

function drawsInCss(css: string): boolean {
  if (/(?:clip-path|shape-outside|offset-path|\bmask(?:-image)?)\s*:/i.test(css) || count(css, /gradient\s*\(/gi) > MAX_GRADIENTS) return true;
  let layered = 0;
  for (const declaration of css.split(/[;{}]/)) {
    if (!declaration.includes(':')) continue;
    if (count(declaration, /,/g) > MAX_DECLARATION_COMMAS) return true;
    if (/^\s*(?:-webkit-)?(?:box-shadow|text-shadow|background)/i.test(declaration)) layered += layers(declaration);
  }
  return layered > MAX_LAYERS;
}

/** A box with next to nothing in it: what a picture built out of boxes is made of. */
const isTiny = (element: Element) =>
  element.childNodes.every((child) => 'value' in child) && element.childNodes.reduce((total, child) => total + ('value' in child ? child.value.trim().length : 0), 0) <= 2;

export function htmlShowsMoreThanText(html: string): boolean {
  if (tooMuchToParse(html)) return true;
  // With scripting off, what <noscript> holds is read as the elements it becomes for someone whose scripts are off
  const stack: Node[] = [parse(html, { scriptingEnabled: false })];
  let css = '';
  let painted = 0;
  let tiny = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if ('childNodes' in node) stack.push(...node.childNodes);
    if ('content' in node && node.content) stack.push(node.content);
    if (!isElement(node)) continue;
    const tag = node.tagName;
    if (!TEXT_ELEMENTS.has(tag)) return true;
    const attributes = new Map(node.attrs.map((attr) => [(attr.prefix ? attr.prefix + ':' : '') + attr.name.toLowerCase(), attr.value]));
    for (const [name, value] of attributes) {
      if (name.startsWith('on') || LOADS.has(name)) return true;
      if (name === 'href' && /^\s*(?:data|javascript):/i.test(value)) return true;
    }
    if (tag === 'input' && !INPUT_TYPES.has((attributes.get('type') ?? '').trim().toLowerCase())) return true;
    if (tag === 'meta' && attributes.has('http-equiv') && !HTTP_EQUIV.has(attributes.get('http-equiv')!.trim().toLowerCase())) return true;
    const style = attributes.get('style');
    if (style !== undefined) css += style + ';';
    if (attributes.has('bgcolor') || (style !== undefined && /background/i.test(style))) painted += 1;
    if (tag === 'style') css += node.childNodes.map((child) => ('value' in child ? child.value : '')).join('') + ';';
    else if (!VOID.has(tag) && isTiny(node)) tiny += 1;
    if (painted > MAX_PAINTED || tiny > MAX_TINY) return true;
  }
  return drawsInCss(css);
}

/** A document is judged as what it is shown as: the HTML its markdown (with any HTML written in it) becomes. */
export function markdownShowsMoreThanText(markdown: string): boolean {
  if (tooMuchToParse(markdown) || count(markdown, /[*_~`[\]|]/g) > MAX_MARKS) return true;
  return htmlShowsMoreThanText(marked.parse(markdown, { async: false }) as string);
}
