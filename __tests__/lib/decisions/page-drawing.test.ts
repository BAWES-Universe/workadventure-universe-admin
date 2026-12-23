import { htmlShowsMoreThanText, markdownShowsMoreThanText } from '@/lib/decisions/page-drawing';

/** A page is text only when everything in it is known to show nothing but text. */

const png = 'iVBORw0KGgoAAAANSUhEUg==';

it.each([
  ['a picture button hidden behind a ">" in a quoted value', `<input value=">" type=image src="data:;base64,${png}">`],
  ['a jump to another page hidden the same way', '<meta content=">" http-equiv=refresh>'],
  ['a picture button with no source', '<input type="IMAGE">'],
  ['an element nothing here knows', '<math><mi></mi></math>'],
  ['a handler', '<p ONCLICK="draw()">hi</p>'],
  ['a data link', '<a href=" data:text/html;base64,AAAA">open</a>'],
  ['something loaded', '<video src="a.mp4"></video>'],
  ['pixel art in one shadow', `<div style="box-shadow:${Array.from({ length: 40 }, (_, i) => `${i}px 0 red`).join(',')}"></div>`],
  ['pixel art in gradients', `<style>p{background:${Array(14).fill('linear-gradient(red,red)').join(' ')}}</style><p>x</p>`],
  ['pixel art in painted boxes', '<div style="background:red">.</div>'.repeat(70)],
  ['pixel art in empty boxes', '<div class="p"></div>'.repeat(210)],
  ['a picture inside a template', '<template><svg></svg></template>'],
  ['a shape cut out of a box', '<div style="clip-path:path(\'M0 0 L9 9 Z\')">x</div>'],
  ['pixel art in table colours', '<table><tr>' + '<td bgcolor=red>.</td>'.repeat(70) + '</tr></table>'],
  ['pixel art painted by a class', '<style>.r{background:red}</style>' + '<i class=r>.</i>'.repeat(210)],
  ['pixel art spread over many shadows', '<style>' + Array.from({ length: 30 }, (_, n) => `.p${n}{box-shadow:${Array.from({ length: 8 }, (_, i) => `${i}px 0 red`).join(',')}}`).join('') + '</style><p>x</p>'],
  ['a picture button for readers without scripts', '<noscript><input value=">" type=image src="x"></noscript>'],
  ['more markup than is parsed', '<div>x</div>'.repeat(1100)],
])('holds back %s', (_name, html) => {
  expect(htmlShowsMoreThanText(html)).toBe(true);
});

it('lets an ordinary styled page through as text', () => {
  const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Menu</title>' +
    '<style>body{font-family:Inter,system-ui,Arial,sans-serif;background:linear-gradient(#111,#222)}.card{box-shadow:0 1px 2px rgba(0,0,0,.2),0 4px 8px rgba(0,0,0,.1)}</style></head>' +
    '<body><main><h1>Today</h1><div class="card" style="background:#fff"><p>Soup and <a href="https://example.com/menu">bread</a>.</p></div>' +
    '<form><input type="email"><button>Join</button></form><table><tr><td>1</td></tr></table></main></body></html>';
  expect(htmlShowsMoreThanText(html)).toBe(false);
});

it('judges a document by the HTML it becomes: code stays text, raw HTML and pictures do not', () => {
  expect(markdownShowsMoreThanText('# Notes\n\n- [x] done\n\nSee <https://example.com>.\n\n```ts\nconst a: List<String> = [];\n<input type=image>\n```\n\n| a |\n|---|\n| 1 |')).toBe(false);
  expect(markdownShowsMoreThanText('Hello <input value=">" type=image> there')).toBe(true);
  expect(markdownShowsMoreThanText('![x](https://example.com/x.png)')).toBe(true);
});

it('does not hand a parser what would keep it busy: such a page counts as not checked', () => {
  const started = Date.now();
  expect(markdownShowsMoreThanText('*a_ '.repeat(20_000))).toBe(true);
  expect(htmlShowsMoreThanText('<div>'.repeat(60_000))).toBe(true);
  expect(markdownShowsMoreThanText('>'.repeat(5_000))).toBe(true);
  expect(Date.now() - started).toBeLessThan(500);
});
