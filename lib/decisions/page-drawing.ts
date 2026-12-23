import { marked } from 'marked';
import { parse, type DefaultTreeAdapterMap } from 'parse5';

/**
 * Could this page show something the text check does not read? The page is parsed the way a browser parses it (so a `>` inside a
 * quoted value ends nothing), and only what is known to show nothing but text is let through: anything else counts as a picture that
 * was not checked, and the page waits.
 *
 * CSS can draw without a single picture. That cannot be proven from the source, so only drawing on the scale pixel art needs is
 * caught: very long declarations, many gradients, many painted or empty boxes. Ordinary shadows and gradients count as text.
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
const MAX_GRADIENTS = 12;
const MAX_PAINTED = 64;
const MAX_EMPTY = 200;

const isElement = (node: Node): node is Element => 'tagName' in node;

function drawsInCss(css: string): boolean {
  if ((css.match(/gradient\s*\(/gi)?.length ?? 0) > MAX_GRADIENTS) return true;
  return css.split(/[;{}]/).some((declaration) => declaration.includes(':') && declaration.split(',').length - 1 > MAX_DECLARATION_COMMAS);
}

export function htmlShowsMoreThanText(html: string): boolean {
  const stack: Node[] = [parse(html)];
  let css = '';
  let painted = 0;
  let empty = 0;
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
    if (style !== undefined) {
      css += style + ';';
      if (/background/i.test(style)) painted += 1;
    }
    if (tag === 'style') css += node.childNodes.map((child) => ('value' in child ? child.value : '')).join('') + ';';
    else if (!VOID.has(tag) && node.childNodes.every((child) => 'value' in child && !child.value.trim())) empty += 1;
    if (painted > MAX_PAINTED || empty > MAX_EMPTY) return true;
  }
  return drawsInCss(css);
}

/** A document is judged as what it is shown as: the HTML its markdown (with any HTML written in it) becomes. */
export function markdownShowsMoreThanText(markdown: string): boolean {
  return htmlShowsMoreThanText(marked.parse(markdown, { async: false }) as string);
}
