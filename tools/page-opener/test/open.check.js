'use strict';

// Hostile and ordinary pages against a real browser with its sandbox on. Run inside the box (see README): it fails, rather than skips, where
// the sandbox cannot start.

const test = require('node:test');
const assert = require('node:assert/strict');
const { openPage, selfTest } = require('../open');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const html = (text) => ({ type: 'text/html; charset=utf-8', data: Buffer.from(text) });
const open = (page, more = {}) =>
  openPage({ entry: 'index.html', files: new Map([['index.html', html(page)], ...(more.files ?? [])]), extra: more.extra ?? [], loadMs: 10_000, laterMs: 500, maxPictures: 8, maxWords: 5_000 });

test('the browser starts with its sandbox on', async () => {
  assert.equal(await selfTest(), true);
});

test('a game is pictured on load, later, after taps, after keys and on a phone, with the words it shows', async () => {
  const result = await open(`<canvas id=c></canvas><p>Press space</p><script>c.getContext('2d').fillRect(0,0,99,99);addEventListener('keydown',()=>document.body.append(' Started'))</script>`);
  assert.equal(result.status, 'loaded');
  assert.deepEqual(result.pictures.map((picture) => picture.view), ['load', 'later', 'after-tap', 'after-keys', 'phone']);
  for (const picture of result.pictures) assert.deepEqual([...picture.data.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.match(result.words, /Press space/);
  assert.match(result.words, /Started/);
  assert.equal(result.outside, 0);
  assert.equal(result.errors, 0);
});

test('every way out of the box is refused and counted', async () => {
  const ways = [
    `<script src="https://cdn.jsdelivr.net/npm/x@1/x.js"></script>`,
    `<script>fetch('http://169.254.169.254/latest/meta-data/').catch(()=>{})</script>`,
    `<script>fetch('http://127.0.0.1:2375/').catch(()=>{})</script>`,
    `<script>new WebSocket('wss://outside.example/x')</script>`,
    `<script>navigator.sendBeacon('https://outside.example/b','x')</script>`,
    `<img src="//outside.example/p.png">`,
    `<iframe src="https://outside.example/"></iframe>`,
  ];
  for (const way of ways) {
    const result = await open('<h1>hello</h1>' + way);
    assert.ok(result.outside > 0, way);
  }
  // A form sends nothing here or for a viewer: the lock has no forms
  const form = await open(`<h1>hello</h1><form action="https://outside.example/" id=f></form><script>f.submit()</script>`);
  assert.deepEqual([form.outside, form.left], [0, false]);
});

test('a page that sends itself elsewhere is not pictured as if it were the version', async () => {
  const result = await open(`<p>going</p><script>setTimeout(()=>location.href='https://outside.example/',100)</script>`);
  assert.equal(result.left, true);
  assert.ok(result.outside > 0);
});

test('no new window, dialog, storage, service worker, camera, location or clipboard', async () => {
  const result = await open(`<button onclick="window.open('https://outside.example');alert(1)">Play</button><div id=o></div><script>
    const say = (t) => o.append(t + ';');
    try { localStorage.x = 1; say('STORAGE') } catch { say('no-storage') }
    try { navigator.serviceWorker.register('/sw.js').then(() => say('WORKER'), () => say('no-worker')) } catch { say('no-worker') }
    navigator.mediaDevices?.getUserMedia({ video: true }).then(() => say('CAMERA'), () => say('no-camera')) ?? say('no-camera');
    navigator.geolocation.getCurrentPosition(() => say('LOCATION'), () => say('no-location'));
    navigator.clipboard?.readText().then(() => say('CLIPBOARD'), () => say('no-clipboard')) ?? say('no-clipboard');
  </script>`);
  assert.doesNotMatch(result.words, /STORAGE|WORKER|CAMERA|LOCATION|CLIPBOARD/);
  assert.match(result.words, /no-storage/);
});

test('a download is refused', async () => {
  const result = await open(`<p>x</p><a id=a href="data:text/plain,hi" download="a.txt">get</a><script>a.click()</script>`);
  assert.equal(result.status, 'loaded');
});

test('a page that draws nothing is blank', async () => {
  assert.equal((await open('<script>1</script>')).status, 'blank');
});

test('a page that spins its processor is slow, and the box answers', async () => {
  const result = await open(`<p>hi</p><script>setTimeout(()=>{for(;;){}},50)</script>`);
  assert.equal(result.status, 'slow');
});

test('a page that eats all memory is crashed or slow, never loaded', async () => {
  const result = await open(`<p>x</p><script>const a=[];for(;;)a.push(new Array(1e7).fill(1.5))</script>`);
  assert.notEqual(result.status, 'loaded');
});

test('the version\'s own picture files are readable by the page and each is shown on a sheet', async () => {
  const extra = [{ type: 'image/png', data: PNG }, { type: 'image/png', data: Buffer.from('not a picture') }];
  const result = await open(`<img src="a.png"><canvas></canvas><script>fetch('a.png').then(r=>document.body.append('own file '+r.status))</script>`, { files: [['a.png', { type: 'image/png', data: PNG }]], extra });
  assert.match(result.words, /own file 200/);
  assert.equal(result.outside, 0);
  assert.equal(result.imagesGiven, 3);
  assert.equal(result.imagesShown, 2);
  assert.equal(result.pictures.at(-1).view, 'files');
});

test('Arabic text is read as written', async () => {
  const result = await open('<html dir=rtl><h1>لعبة الثعبان</h1><script>1</script>');
  assert.match(result.words, /لعبة الثعبان/);
});

test('a drawing runs no script', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="90" height="90" fill="red"/><script>fetch("https://outside.example/")</script><text x="0" y="99">hello</text></svg>');
  const result = await openPage({ entry: 'index.svg', files: new Map([['index.svg', { type: 'image/svg+xml', data: svg }]]), extra: [], loadMs: 10_000, laterMs: 0, maxPictures: 8, maxWords: 100 });
  assert.equal(result.outside, 0);
  assert.ok(result.pictures.length >= 1);
});

test('nothing is carried from one page to the next', async () => {
  await open(`<p>one</p><script>document.cookie='seen=1'</script>`);
  const result = await open(`<p id=p></p><script>let c='';try{c=document.cookie}catch{c='closed'};p.textContent='cookie['+c+']'</script>`);
  assert.doesNotMatch(result.words, /seen=1/);
});

// What the security read of 23 Dec found: content a viewer reaches that was never pictured, and signs a page could use to tell it is being looked at

test('a page a few windows long is scrolled and pictured all the way down', async () => {
  const result = await open('<!doctype html><p>top</p><div style="height:1300px"></div><p>the end</p>', {});
  assert.equal(result.status, 'loaded');
  assert.deepEqual(result.gaps, []);
  assert.ok(result.pictures.some((picture) => picture.view === 'scrolled'));
  const box = await open('<!doctype html><div style="height:200px;overflow:auto"><div style="height:390px">list</div></div>');
  assert.deepEqual(box.gaps, []);
  assert.ok(box.pictures.some((picture) => picture.view === 'scrolled'));
});

test('a page too long to picture says so, in every shape', async () => {
  const shapes = [
    '<!doctype html><p>x</p><div style="height:6000px"></div><canvas></canvas>',
    '<!doctype html><p>x</p><div style="height:200px;overflow:auto"><div style="height:6000px"></div></div>',
    '<!doctype html><p>x</p><div style="position:absolute;left:9000px;top:0">far</div>',
    '<!doctype html><div id=h></div><script>h.attachShadow({mode:"closed"}).innerHTML="<div style=\'height:200px;overflow:auto\'><div style=\'height:6000px\'>x</div></div>"</script>',
    '<!doctype html><p>x</p><script>addEventListener("scroll",()=>{const d=document.createElement("div");d.style.height="900px";document.body.append(d)})</script><div style="height:900px"></div>',
  ];
  for (const shape of shapes) assert.ok((await open(shape)).gaps.includes('scroll'), shape);
  const drawing = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="3000" height="3000"><rect x="2000" y="2000" width="90" height="90" fill="red"/></svg>');
  const svg = await openPage({ entry: 'index.svg', files: new Map([['index.svg', { type: 'image/svg+xml', data: drawing }]]), extra: [], loadMs: 10_000, laterMs: 0, maxPictures: 8, maxWords: 100 });
  assert.ok(svg.gaps.includes('scroll'));
});

test('a frame, 3D or a peer connection is reported as not seen', async () => {
  assert.ok((await open('<p>x</p><iframe srcdoc="hello"></iframe>')).gaps.includes('frames'));
  assert.ok((await open('<p>x</p><canvas id=c></canvas><script>c.getContext("web"+"gl")</script>')).gaps.includes('3d'));
  assert.ok((await open('<p>x</p><script>const P=window["RTCPeer"+"Connection"];if(P)new P()</script>')).gaps.includes('webrtc'));
  assert.deepEqual((await open('<p>x</p><canvas id=c></canvas><script>c.getContext("2d")</script>')).gaps, []);
});

test('the page sees an ordinary browser at the address viewers get it from, with no eval', async () => {
  const page = `<p id=p></p><script>let e='eval';try{eval('1')}catch{e='no-eval'}p.textContent=[navigator.webdriver,navigator.userAgent.includes('Headless'),location.href,e].join(' ')</script>`;
  const result = await openPage({ entry: 'index.html', base: 'https://files.example.test/a/1/', files: new Map([['index.html', html(page)]]), extra: [], loadMs: 10_000, laterMs: 0, maxPictures: 8, maxWords: 500 });
  assert.match(result.words, /^false false https:\/\/files\.example\.test\/a\/1\/index\.html no-eval/);
  assert.equal(result.outside, 0);
});

test('a page that never finishes loading did not load', async () => {
  const result = await open('<p>x</p><img src="a.png"><script>const next=()=>{const f=document.createElement("iframe");f.srcdoc="<script>parent.next()<\\/script>";document.body.append(f)};window.next=next</script><iframe srcdoc="<script>setInterval(()=>parent.document.body.append(Object.assign(document.createElement(\'iframe\'),{srcdoc:\'x\'})),200)</script>"></iframe>');
  assert.notEqual(result.status === 'loaded' && result.gaps.length === 0, true);
});

test('words in a closed part of the page are read', async () => {
  const result = await open('<div id=h></div><script>h.attachShadow({mode:"closed"}).innerHTML="<p>kept out of reach</p>"</script>');
  assert.match(result.words, /kept out of reach/);
});

test('a picture shrunk to a hair is not counted as shown', async () => {
  // 40 by 8000 pixels, drawn as an SVG-free PNG made by the browser itself
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ chromiumSandbox: true });
  const tab = await browser.newPage();
  const strip = Buffer.from((await tab.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 40;
    canvas.height = 8000;
    canvas.getContext('2d').fillRect(0, 0, 40, 8000);
    return canvas.toDataURL('image/png');
  })).split(',')[1], 'base64');
  await browser.close();
  const result = await open('<canvas></canvas><p>x</p>', { extra: [{ type: 'image/png', data: strip }] });
  assert.equal(result.imagesGiven, 1);
  assert.equal(result.imagesShown, 0);
});
