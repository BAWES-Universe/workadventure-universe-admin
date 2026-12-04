import { decodeHTML } from 'entities';
import { marked, type Token, type Tokens } from 'marked';

/**
* Download of a Document (a Markdown artifact), made in the browser from the text of the version on screen: the Markdown
* file itself, and when the document has tables, a spreadsheet file with one tab for each table. Nothing is stored or
* sent anywhere.
*/

/** One table of the document, as plain text. The first row is the heading row. */
export interface DocumentTable {
  /** The nearest heading above the table, which names its tab; empty when there is none. */
  title: string;
  rows: string[][];
}

/** A sheet's tab name may be this long at most. */
const SHEET_NAME_MAX = 31;
/** A file name is kept to this long, before its ending. */
const FILE_NAME_MAX = 100;
/** More tables than this in one document are not put in the spreadsheet (a workbook of hundreds of tabs helps no one). */
export const MAX_SHEET_TABS = 64;

/** How many tables a spreadsheet leaves out of a document with this many (none up to the limit). */
export function tablesOmitted(count: number): number {
  return Math.max(0, count - MAX_SHEET_TABS);
}

/** The text of inline Markdown, without its marks: **bold** is bold, [a link](url) is "a link". */
function plainOf(tokens: Token[] | undefined, fallback: string): string {
  if (!tokens || tokens.length === 0) return fallback;
  let text = '';
  for (const token of tokens) {
    switch (token.type) {
      case 'br':
        text += ' ';
        break;
      case 'html':
        // The page shows a tag written in a document as text, so the sheet keeps it as the same text
        text += (token as Tokens.HTML | Tokens.Tag).text;
        break;
      case 'escape':
      case 'codespan':
      case 'text':
        text += 'tokens' in token && token.tokens ? plainOf(token.tokens, token.text) : decode(token.text);
        break;
      case 'image':
        text += decode((token as Tokens.Image).text);
        break;
      default:
        text +=
          'tokens' in token && token.tokens
            ? plainOf(token.tokens, '')
            : decode('text' in token ? (token as { text: string }).text : token.raw);
    }
  }
  return text;
}

/** The character references Markdown leaves in text (&amp;, &#8364;, &eacute;), decoded once the way a browser reads them, so what the sheet holds is what the page shows. */
function decode(text: string): string {
  return decodeHTML(text);
}

/** Every table of a Markdown text, in order, each with the heading above it. Tables inside a quote or a list are found too; code is not looked into. */
export function markdownTables(markdown: string): DocumentTable[] {
  const tables: DocumentTable[] = [];
  let heading = '';
  const walk = (tokens: Token[]): void => {
    for (const token of tokens) {
      if (token.type === 'heading') {
        heading = plainOf((token as Tokens.Heading).tokens, (token as Tokens.Heading).text).trim();
      } else if (token.type === 'table') {
        const table = token as Tokens.Table;
        const row = (cells: Tokens.TableCell[]) => cells.map((cell) => plainOf(cell.tokens, cell.text).trim());
        tables.push({ title: heading, rows: [row(table.header), ...table.rows.map(row)] });
      } else if (token.type === 'blockquote') {
        walk((token as Tokens.Blockquote).tokens);
      } else if (token.type === 'list') {
        for (const item of (token as Tokens.List).items) walk(item.tokens);
      }
    }
  };
  walk(marked.lexer(markdown, { gfm: true }));
  return tables;
}

/** Whether the document has a table: the second choice of the download list shows only then. */
export function hasTable(markdown: string): boolean {
  return markdownTables(markdown).length > 0;
}

/** A name safe on every system: no path marks, no control characters, never empty, never more than a sensible length. */
export function fileNameOf(title: string, ending: string, version?: number): string {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  const base = (clean.slice(0, FILE_NAME_MAX).trim() || 'Document') + (version !== undefined ? ` (version ${version})` : '');
  return `${base}.${ending}`;
}

/**
* A tab name a spreadsheet accepts: at most 31 characters, never starting or ending with an apostrophe (checked after the
* cut, which may leave one at the end), never empty, and never "History" in any case, which a workbook keeps for itself.
* Anything it cannot keep is the fallback instead.
*/
function tabName(wanted: string, room: number, fallback: string): string {
  const name = wanted
    .slice(0, room)
    .replace(/^'+|'+$/g, '')
    .trim()
    .replace(/^'+|'+$/g, '');
  return name === '' || name.toLowerCase() === 'history' ? fallback : name;
}

/** Tab names for the tables: the heading above each (or "Table 3"), within the limits a spreadsheet sets, each once. */
export function sheetNamesOf(tables: DocumentTable[], fallback: (number: number) => string): string[] {
  const used = new Set<string>();
  return tables.map((table, index) => {
    const wanted = table.title.replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim();
    const spare = tabName(fallback(index + 1), SHEET_NAME_MAX, 'Sheet');
    let name = tabName(wanted, SHEET_NAME_MAX, spare);
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      const suffix = ` ${n}`;
      name = tabName(wanted, SHEET_NAME_MAX - suffix.length, spare).slice(0, SHEET_NAME_MAX - suffix.length).trim() + suffix;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

/** Two spaces at the end of a line: a hard line break, drawn as a break by every Markdown reader there is. */
const HARD_BREAK = '  ';

/** Whether a line already ends in a hard break: two spaces or more, or one backslash that is not itself escaped. */
function endsInHardBreak(line: string): boolean {
  return / {2,}$/.test(line) || (/\\+$/.exec(line)?.[0].length ?? 0) % 2 === 1;
}

/** A paragraph with each of its single new lines written as a hard break, so a reader that joins plain new lines still shows them. */
function hardenParagraph(raw: string): string {
  const body = raw.replace(/\n+$/, '');
  const lines = body.split('\n');
  const last = lines.length - 1;
  const kept = lines.map((line, index) => (index === last || endsInHardBreak(line) ? line : line.replace(/[ \t]+$/, '') + HARD_BREAK));
  const hardened = kept.join('\n') + raw.slice(body.length);
  // A paragraph that would be drawn differently (a `code span` over two lines would hold the two spaces) stays as it is
  return drawn(hardened, false) === drawn(raw, true) ? hardened : raw;
}

/** The start of a quoted line: up to three spaces, the ">" and one space (or tab) after it. */
const QUOTE_START = /^ {0,3}>[ \t]?/;
/** The start of a list item's first line: the mark (a bullet, or a number and a dot or bracket) and the spaces after it. */
const ITEM_START = /^( {0,3})([*+-]|\d{1,9}[.)])( +|$)/;

/**
* A block that holds others (a quote, a list item), with the Markdown inside it handled the same way: what stands in front of
* each line (the ">" or the item's mark and indent) is taken off, the lines inside are handled, and it is put back.
* `startOf` gives what to take off the front of each line. The inside never changes its number of lines, so each line gets its own front back.
*/
function hardenInside(raw: string, startOf: (line: string, index: number) => string): string {
  const lines = raw.split('\n');
  const fronts = lines.map(startOf);
  // Nothing to take off means the same text would be handled again, for ever
  if (fronts.every((front) => front === '')) return raw;
  const inside = lines.map((line, index) => line.slice(fronts[index].length)).join('\n');
  const done = hardenBreaks(inside).split('\n');
  return done.length === lines.length ? done.map((line, index) => fronts[index] + line).join('\n') : raw;
}

/** What a list item's lines start with: the mark and its spaces on the first line, then the same width of indent. */
function itemStart(line: string, index: number, width: { value: number }): string {
  if (index === 0) {
    const mark = ITEM_START.exec(line);
    if (!mark) return '';
    // Five spaces or more after the mark are code inside the item: the item's text starts one space after the mark
    const spaces = mark[3].length >= 5 ? 1 : mark[3].length;
    width.value = mark[1].length + mark[2].length + spaces;
    return line.slice(0, width.value);
  }
  return (/^ */.exec(line)?.[0] ?? '').slice(0, width.value);
}

/** The text of a document with each of its single new lines written as a hard break; every other block is left as it is. */
function hardenBreaks(markdown: string): string {
  const tokens = marked.lexer(markdown, { gfm: true });
  // The blocks must add up to the very same text, or the text is not safe to take apart
  if (tokens.map((token) => token.raw).join('') !== markdown) return markdown;
  return tokens
    .map((token) => {
      if (token.type === 'paragraph') return hardenParagraph(token.raw);
      if (token.type === 'blockquote') return hardenInside(token.raw, (line) => QUOTE_START.exec(line)?.[0] ?? '');
      if (token.type === 'list') {
        const items = (token as Tokens.List).items;
        const itemsText = items.map((item) => item.raw).join('');
        // The last item leaves off the list's closing new line, which is kept after it
        if (!token.raw.startsWith(itemsText)) return token.raw;
        return (
          items
            .map((item) => {
              const width = { value: 0 };
              return hardenInside(item.raw, (line, index) => itemStart(line, index, width));
            })
            .join('') + token.raw.slice(itemsText.length)
        );
      }
      return token.raw;
    })
    .join('');
}

/** Longest run of spaces or tabs, in a text, that is still taken apart: the page's reader slows down on longer ones (a line of tens of thousands of spaces takes seconds). */
const LONGEST_SPACE_RUN = 2000;

/** Whether a text has a run of spaces or tabs longer than `limit`, found in one pass. */
function hasLongSpaceRun(text: string, limit: number): boolean {
  let run = 0;
  for (let index = 0; index < text.length; index++) {
    const mark = text.charCodeAt(index);
    run = mark === 32 || mark === 9 ? run + 1 : 0;
    if (run > limit) return true;
  }
  return false;
}

/**
* The text of a Document as a file: each single new line the document keeps (the page draws it as a line break) is written as a
* hard break (two spaces at the end of the line), so the file reads the same on GitHub, in Obsidian, in VS Code and in any other
* app that joins plain new lines. Two spaces are the oldest form and every reader knows them: the other form, a backslash, shows
* as a stray "\" in a reader that does not know it, while a reader that drops the spaces only joins the lines as it did before.
* Lists, code blocks and tables are not changed, and a document with no such line comes back exactly as it was.
*/
export function withHardBreaks(markdown: string): string {
  const text = markdown.replace(/\r\n?/g, '\n');
  // A text with such a run is given as it is
  if (hasLongSpaceRun(text, LONGEST_SPACE_RUN)) return markdown;
  try {
    const done = hardenBreaks(text);
    // A last check with the page's own reader: if the file would not be drawn exactly as the page draws the document, the
    // text is given as it is (a form of Markdown not taken apart right is never made worse)
    return done === text || drawn(done, false) !== drawn(text, true) ? markdown : done;
  } catch {
    return markdown;
  }
}

/**
 * What the page draws for a text, written so that two texts drawn the same way compare equal: the line breaks are written one way and
 * the spaces between tags are made level. Code and every tag (with the spaces inside its attributes) are compared exactly as they are.
 */
function drawn(text: string, breaks: boolean): string {
  const codes: string[] = [];
  const tags: string[] = [];
  const level = (marked.parse(text, { gfm: true, breaks, async: false }) as string)
    .replace(/<code[\s\S]*?<\/code>/g, (code) => {
      codes.push(code);
      return '<code/>';
    })
    .replace(/<br\s*\/?>\n?/g, '<br>')
    // A whole tag, quoted attributes and all (a ">" inside quotes does not end it), so a change inside an attribute is never taken for spaces
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')+>/g, (tag) => {
      tags.push(tag);
      return '\u0001';
    })
    .replace(/\s+/g, ' ')
    .replace(/ ?\u0001 ?/g, '\u0001')
    .trim();
  return [level, ...tags, ...codes].join('\u0000');
}

/** The Markdown file: the document's text, with the new lines it keeps written so every reader keeps them. */
export function markdownFile(markdown: string): Blob {
  return new Blob([withHardBreaks(markdown)], { type: 'text/markdown;charset=utf-8' });
}

/**
* A spreadsheet file with one tab for each table. Every cell is written as plain text: a cell that says "=1+1" is the
* words "=1+1", never a formula, and a number-like text stays as written. The sheet code is loaded only now, when someone
* asked for the file.
*/
export async function spreadsheetFile(tables: DocumentTable[], fallbackName: (number: number) => string): Promise<Blob> {
  const XLSX = await import('xlsx');
  const kept = tables.slice(0, MAX_SHEET_TABS);
  const names = sheetNamesOf(kept, fallbackName);
  const book = XLSX.utils.book_new();
  kept.forEach((table, index) => {
    const sheet: import('xlsx').WorkSheet = {};
    let widest = 0;
    table.rows.forEach((row, r) => {
      widest = Math.max(widest, row.length);
      row.forEach((value, c) => {
        sheet[XLSX.utils.encode_cell({ r, c })] = { t: 's', v: value };
      });
    });
    sheet['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(table.rows.length - 1, 0), c: Math.max(widest - 1, 0) } });
    sheet['!cols'] = Array.from({ length: widest }, (_, c) => ({
      wch: Math.min(60, Math.max(8, ...table.rows.map((row) => (row[c] ?? '').length + 2))),
    }));
    XLSX.utils.book_append_sheet(book, sheet, names[index]);
  });
  const bytes = XLSX.write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

/** Puts a file in the person's downloads. */
export function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // The browser has started its download by now; the address is let go a little later so a slow one is not cut
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
