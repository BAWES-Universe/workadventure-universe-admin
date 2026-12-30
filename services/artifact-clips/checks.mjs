import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { clipService, accepted } from './server.mjs';
import { selection } from './capture.mjs';

const head = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'">`;
const input = { document: head, media: [], play: [] };
const signIn = 'Basic ' + Buffer.from('test:local').toString('base64');
async function withService(capture, run, leave) {
  const server = clipService('test', 'local', capture, leave).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/clip';
    await run((data, auth = signIn, signal) => fetch(url, { method: 'POST', headers: { Authorization: auth }, body: JSON.stringify(data), signal }));
  } finally {
    server.close();
  }
}

test('page, media names and plan stay within bounds', () => {
  assert.equal(accepted(input), true);
  assert.equal(accepted({ ...input, document: 'missing policy' }), false);
  assert.equal(accepted({ ...input, media: [{ name: 'index.html', body: '' }] }), false);
  for (const play of [[{ t: 2, tap: [640, 3] }], [{ t: 10000, key: 'Space' }], Array(11).fill({ t: 100, key: 'a' })]) {
    assert.equal(accepted({ ...input, play }), false);
  }
  assert.equal(accepted({ ...input, play: [{ t: 0, tap: [60, 1] }, { t: 2000, key: 'ArrowLeft', hold: 300 }] }), true);
});

test('most movement, static, too short and flashing', () => {
  const constant = Array(150).fill(80);
  assert.equal(selection([...Array(90).fill(0), ...Array(60).fill(2)], constant).start, 6);
  assert.equal(selection(Array(150).fill(0), constant).why, 'nothing moved');
  assert.equal(selection([10], [240]).clip, false);
  assert.equal(selection(Array(150).fill(5), constant.map((_, i) => i % 2 ? 220 : 16)).why, 'flashes');
});

test('one job at a time, even across clients, and recovery on failure', async () => {
  let release;
  let started;
  const ready = new Promise(done => { started = done; });
  await withService(async () => {
    started();
    await new Promise(done => { release = done; });
    throw new Error('capture ended');
  }, async send => {
    assert.equal((await send(input, '')).status, 401);
    assert.equal((await send({})).status, 400);
    const one = send(input);
    await ready;
    assert.equal((await send(input)).status, 429);
    release();
    assert.equal((await one).status, 503);
    assert.equal((await send({})).status, 400);
  });
});

test('a stopped capture ends the service, also when the caller has gone, and takes no job meanwhile', async () => {
  for (const gone of [false, true]) {
    let ended = 0;
    let left;
    const over = new Promise(done => { left = done; });
    let stop;
    let started;
    const ready = new Promise(done => { started = done; });
    await withService(async () => {
      started();
      await new Promise(done => { stop = done; });
      throw Object.assign(new Error('stopped'), { killed: true });
    }, async send => {
      const caller = new AbortController();
      const answer = send(input, signIn, caller.signal).catch(() => null);
      await ready;
      if (gone) {
        caller.abort();
        await answer;
        await new Promise(done => setTimeout(done, 50));
      }
      stop();
      if (!gone) assert.equal((await answer).status, 504);
      await over;
      assert.equal(ended, 1);
      assert.equal((await send(input)).status, 429);
    }, () => { ended++; left(); });
  }
});

// Only the synthetic fixtures below. Build with Chromium, ffmpeg and ffprobe installed.
const live = process.argv.includes('--capture');
const animated = `<style>body{margin:0}canvas{display:block}</style><button>ابدأ</button><canvas width="640" height="384"></canvas>
  <script>document.querySelector('button').onclick = function () {
    this.remove(); const c = document.querySelector('canvas').getContext('2d');
    function draw(ms) {
      c.fillStyle='#126'; c.fillRect(0,0,640,384);
      c.fillStyle='#fff'; c.fillRect(Math.sin(ms/400)*190 + 260, 80, 110, 185); requestAnimationFrame(draw);
    } requestAnimationFrame(draw);
  }</script>`;
const webgl = `<canvas width="640" height="384"></canvas><script>
  const gl=document.querySelector('canvas').getContext('webgl');
  const vs=gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs,'attribute vec3 v; uniform float a; void main(){ gl_Position=vec4(cos(a)*v.x+sin(a)*v.z,v.y,-sin(a)*v.x+cos(a)*v.z,1.0);}');
  gl.compileShader(vs); const fs=gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs,'void main(){ gl_FragColor=vec4(1.,0.4,0.2,1.);}'); gl.compileShader(fs);
  const p=gl.createProgram(); gl.attachShader(p,vs); gl.attachShader(p,fs); gl.linkProgram(p); gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-.7,-.8,0,.7,-.8,.2,0,.8,.3]),gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0,3,gl.FLOAT,false,0,0);
  function draw(now){gl.clearColor(.08,.09,.2,1);gl.clear(gl.COLOR_BUFFER_BIT);gl.uniform1f(gl.getUniformLocation(p,'a'),now/350);gl.drawArrays(gl.TRIANGLES,0,3);requestAnimationFrame(draw)}
  requestAnimationFrame(draw);
  </script>`;
const flashing = `<script>let on=true;setInterval(()=>document.body.style.background=(on=!on)?'black':'white',100)</script><body></body>`;
for (const [name, sample, motion] of [['Arabic start', animated, true], ['3D', webgl, true], ['static', '<p>Word puzzle</p>', false], ['flashing', flashing, false]]) {
  test('record ' + name, { skip: !live }, async () => {
    await withService(undefined, async send => {
      const response = await send({ ...input, document: head + sample });
      assert.equal(response.status, 200);
      const data = await response.json();
      if (!motion) return assert.equal(data.clip, false);
      assert.ok(data.clip, data.why);
      assert.equal(data.moments.length, 3);
      for (const shot of data.moments) assert.equal(Buffer.from(shot, 'base64').toString('ascii', 1, 4), 'PNG');
      const bytes = Buffer.from(data.clip, 'base64');
      const probe = execFileSync('ffprobe', ['-v','error','-of','json','-show_streams','-i','pipe:0'], { input: bytes });
      const { streams } = JSON.parse(probe);
      assert.equal(streams.length, 1);
      const [{ width, height, codec_name, r_frame_rate, nb_frames }] = streams;
      assert.deepEqual([width, height, codec_name, r_frame_rate, nb_frames], [480, 288, 'h264', '15/1', '60']);
      console.log(name, bytes.length, 'bytes');
    });
  });
}
