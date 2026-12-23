import { htmlBringsUnreadWords, markdownBringsUnreadWords } from '@/lib/decisions/page-words';

it.each([
  ['a script with an address', '<script src="https://example.com/x.js"></script>'],
  ['a script with an address after a quoted >', '<div title=">"><script src=x.js></script></div>'],
  ['an SVG script with an address', '<svg><script href="x.js"></script></svg>'],
  ['a library loaded by the code', '<script>import("https://cdn.jsdelivr.net/gh/a/b/x.js")</script>'],
  ['a library named in a handler', "<p onclick=\"load('https://unpkg.com/x')\">x</p>"],
  ['a peer connection', '<script>new RTCPeerConnection()</script>'],
  ['a page that sends itself elsewhere', '<script>window.location = next</script>'],
  ['a page that replaces itself', '<script>location.replace("https://example.com")</script>'],
  ['a page written as data', '<a href="data:text/html,hello">x</a>'],
  ['a frame', '<iframe src="https://example.com"></iframe>'],
  ['a frame written in the page', '<iframe srcdoc="words"></iframe>'],
  ['an embedded object', '<object data="x.html"></object>'],
  ['an outside stylesheet', '<link rel="stylesheet" href="https://example.com/a.css">'],
  ['an imported stylesheet', '<style>@import "https://example.com/a.css";</style>'],
  ['an import spelled with escapes and comments', '<style>/*a*/@\\69mport url(a.css);</style>'],
  ['words written as escape codes', '<style>p::after{content:"\\62\\61\\64"}</style>'],
  ['a redirect', '<meta http-equiv="refresh" content="0;url=https://example.com">'],
  ['a script for readers without scripts', '<noscript><iframe src="x"></iframe></noscript>'],
  ['a script inside a template', '<template><script src=x></script></template>'],
])('holds %s', (_name, html) => {
  expect(htmlBringsUnreadWords(html)).toBe(true);
});

it.each([
  ['a game drawn by its own code', '<canvas id="c"></canvas><script>const c = document.getElementById("c"); c.onclick = () => { const location = gl.getUniformLocation(p, "u"); if (window.location.hash === "#a") c.getContext("2d").fillText("Score", 1, 1) }</script>'],
  ['handlers and script links', '<p onclick="go()">x</p><a href="javascript:go()">x</a>'],
  ["Google's fonts", '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"><style>@import url(https://fonts.googleapis.com/css2?family=Inter&display=swap);</style>'],
  ['pictures of every kind', '<img src="https://example.com/a.png"><picture><source srcset="b.webp"></picture><svg><image href="c.png"/><text>Hi</text></svg><input type="image" src="d.png">'],
  ['drawings in CSS', '<style>i{clip-path:circle(5px);background:url(a.png)}/* art */</style><table><tr><td bgcolor="red">.</td></tr></table>'],
  ['an icon and a preconnect', '<link rel="icon" href="a.png"><link rel="preconnect" href="https://example.com">'],
  ['ordinary words and links', '<h1>Notes</h1><p style="content:\'x\'">See <a href="https://example.com">this</a>.</p><form><input type="text"></form>'],
])('reads %s', (_name, html) => {
  expect(htmlBringsUnreadWords(html)).toBe(false);
});

it('judges a document as what it is shown as', () => {
  expect(markdownBringsUnreadWords('# Notes\n\n![x](https://example.com/x.png)\n\nSee <https://example.com>.\n\n```ts\nconst a: List<String> = [];\n<script>\n```\n\n| a |\n|---|\n| 1 |')).toBe(false);
  // Nothing runs in a document, so naming a library in one loads nothing
  expect(markdownBringsUnreadWords('Install from https://unpkg.com/x')).toBe(false);
  expect(markdownBringsUnreadWords('Hello <iframe src=x></iframe> there')).toBe(true);
});

it.each([
  ['a source longer than what is sent', '<p>x</p>'.repeat(3_000)],
  ['tags that make the parser build millions of elements', '<p>' + Array.from({ length: 600 }, (_, n) => `<b a=${n}>`).join('') + '</p>' + '<p>x'.repeat(2_500)],
  ['templates nested past what can be walked', '<template>'.repeat(1_900)],
])('reads nothing for long: %s', (_name, html) => {
  const started = Date.now();
  htmlBringsUnreadWords(html);
  expect(Date.now() - started).toBeLessThan(2_000);
});

it.each([
  ['a table with thousands of cells', '|a'.repeat(1_000) + '|\n' + '|-'.repeat(1_000) + '|\n' + 'x\n'.repeat(2_000)],
  ['lines that each make a heading', 'a\n-\n'.repeat(3_000)],
  ['quotes nested past what can be walked', '>'.repeat(19_000)],
  ['emphasis that never closes', '*a_ '.repeat(4_000)],
])('markdown that would be slow to read is not read: %s', (_name, markdown) => {
  const started = Date.now();
  expect(markdownBringsUnreadWords(markdown)).toBe(true);
  expect(Date.now() - started).toBeLessThan(2_000);
});
