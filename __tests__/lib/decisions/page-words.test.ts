import { MAX_TEXT_CHARS } from '@/lib/decisions/engine';
import { htmlBringsUnreadWords, htmlUnreadCause, markdownBringsUnreadWords } from '@/lib/decisions/page-words';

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
  ['a redirect that only a browser with scripts sees', `<noscript><p title="</noscript><meta http-equiv=refresh content='0;url=https://example.com'>"></p></noscript>`],
  ['a redirect written beside picture data', '<meta data:image/gif;base64,R0lGODlhAAAA/http-equiv=refresh content="0;url=https://example.com">'],
  ['an address written with entities', '<img src=x onerror="location&#46;href=\'https://example.com\'">'],
  ['a library written with entities', '<svg><script>import("https://unpkg&#46;com/x")</script></svg>'],
  ['a library an attribute hands to the code', '<div data-lib="https://cdn.jsdelivr.net/x"></div>'],
  ['the address set to something worked out', '<script>const u = "https://example.com"; location = u</script>'],
  ['the address set in brackets', '<script>window["location"] = u</script>'],
  ['a window opened over the page', '<script>open("https://example.com", "_self")</script>'],
  ['a navigation', '<script>navigation.navigate(u)</script>'],
  ['a redirect the code writes', '<script>document.head.innerHTML += `<meta http-equiv="refresh" content="0;url=x">`</script>'],
  ['a link the code presses', '<a id="a" href="https://example.com">x</a><script>a.click()</script>'],
  ['a link the code makes and presses', '<script>const a = document.createElement("a"); a.href = "https://example.com/x"; a.click()</script>'],
  ['a link the code sends an event to', '<a id="a" href="https://example.com">x</a><script>a.dispatchEvent(new MouseEvent("click"))</script>'],
  ['a redirect the code makes', '<script>m.httpEquiv = "refresh"; m.content = "0;url=x"</script>'],
  ['the address set by name in brackets', '<script>location["href"] = u</script>'],
  ['a window opened over the page from a made string', '<script>open(String(u), "_self")</script>'],
  ['the address set although another thing has its name', '<script>{ let location = 1 } location = "https://example.com"</script>'],
  ['a library kept in a link for the code', '<a id=u href="https://cdn.jsdelivr.net/gh/x/y.js">lib</a><script>s.src = u.href</script>'],
  ['a library kept in the words for the code', '<p id=u>https://unpkg.com/x</p><script>s.src = u.textContent</script>'],
  ['a library kept in a text box for the code', '<textarea id=u><script src="https://unpkg.com/x"></scr' + 'ipt></textarea><script>document.write(u.value)</script>'],
  ['a library kept in a comment for the code', '<!--https://unpkg.com/x--><script>import(document.firstChild.data)</script>'],
  ['words written as escape codes after a brace', '<style>p::after{content:"{\\62\\61\\64"}</style>'],
  ['words written as escape codes in a variable', '<style>p{--x:"\\62\\61\\64"}p::after{content:var(--x)}</style>'],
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
  ['a game with a place it calls location', '<div data-location="kitchen"></div><script>let location = "forest"; location = "cave"; player.location = "hut"</script>'],
  ['a link on a page with no code', '<a href="https://unpkg.com/">a library</a>'],
  ['a game that presses its own buttons', '<a href="https://example.com">credits</a-x><button id=b></button>'],
  ['a game that sends itself events', '<script>canvas.dispatchEvent(new CustomEvent("score")); document.createElementNS("http://www.w3.org/2000/svg", "path"); b.click()</script>'],
  ['bullets, ticks and icons', '<style>li::before{content:"\\2022 "}b::after{content:"\\2713"}i::before{content:"\\f101"}.sm\\:w-1\\/2{width:50%}</style>'],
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

it('does not count pictures left out of what is sent', () => {
  const picture = '<img src="data:image/png;base64,' + 'A'.repeat(MAX_TEXT_CHARS * 2) + '">';
  expect(htmlBringsUnreadWords(picture)).toBe(true);
  expect(htmlBringsUnreadWords(picture, 100)).toBe(false);
});

it.each([
  ['a source longer than what is sent', '<p>x</p>'.repeat(MAX_TEXT_CHARS / 8 + 1)],
  ['tags that make the parser build millions of elements', '<p>' + Array.from({ length: 600 }, (_, n) => `<b a=${n}>`).join('') + '</p>' + '<p>x'.repeat(20_000)],
  ['one long style copied onto every element', '<p><b style="' + 'content:'.repeat(8_000) + '"></p>' + '<p>x'.repeat(7_000)],
  ['templates nested past what can be walked', '<template>'.repeat(9_000)],
  ['elements nested very deep', '<div>'.repeat(19_000)],
])('reads nothing for long: %s', (_name, html) => {
  const started = Date.now();
  htmlBringsUnreadWords(html);
  expect(Date.now() - started).toBeLessThan(3_000);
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

// These stall a browser-like parser for seconds without the bounds on depth and attributes (the second also holds those bounds to
// the parser in use)
it.each([
  ['end tags that match nothing under deeply nested elements', '<noscript></noscript><svg>' + '<g>'.repeat(9_900) + '</x>'.repeat(17_500)],
  ['one tag with very many attributes', '<a ' + Array.from({ length: 20_000 }, (_, n) => n.toString(36)).join(' ') + '>'],
  ['attributes repeated onto the page element', Array.from({ length: 9_000 }, (_, n) => `<html a${n}>`).join('')],
])('reads nothing for long: %s', (_name, html) => {
  const started = Date.now();
  expect(htmlBringsUnreadWords(html)).toBe(true);
  expect(Date.now() - started).toBeLessThan(1_000);
});


it.each([
  ['beside the page', '<style>@import url(a.css);</style>', 'other'],
  ['beside the page, quoted', '<style>@import "css/a.css";</style>', 'other'],
  ['on another website', '<style>@import url("https://example.com/a.css");</style>', 'code'],
  ['on another website, after one beside the page', '<style>@import "a.css"; @import url(//example.com/b.css);</style>', 'code'],
])('says where an imported stylesheet %s comes from', (_name, html, cause) => {
  expect(htmlUnreadCause(html)).toBe(cause);
});
