import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

/**
 * GET /oauth-popup-callback.html
 *
 * Minimal OAuth popup callback page served on both the play domain
 * (universe.bawes.net via Express) and the admin API domain
 * (orbit.bawes.net via Next.js). After the OAuth token exchange
 * completes server-side, the callback redirects here so the popup
 * can notify its opener via postMessage (same-origin) and close itself.
 *
 * Query params:
 *   oauth — "success" or "error"
 *   message — error description (when oauth=error)
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const isSuccess = searchParams.get('oauth') === 'success';
  const errorMessage = searchParams.get('message') || '';
  // A sign-in that only the window that started it may finish: this page hands the code over to it, and to no other site
  if (searchParams.get('oauth') === 'finish') return handOver(searchParams.get('state') || '', searchParams.get('code') || '');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>OAuth ${isSuccess ? 'Connected' : 'Failed'}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: #0e0e10;
      color: #e0e0e0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      text-align: center;
      padding: 2rem;
    }
    .container { max-width: 480px; }
    .icon {
      width: 80px; height: 80px;
      margin: 0 auto 1.5rem;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 2.5rem;
      color: #fff;
      line-height: 1;
    }
    .icon.success { background: #10b981; }
    .icon.error { background: #ef4444; }
    h1 { font-size: 1.5rem; font-weight: 700; margin-bottom: 0.5rem; color: #f0f0f0; }
    p { font-size: 1rem; color: #9ca3af; margin-bottom: 0.5rem; }
  </style>
</head>
<body>
  <div class="container">
    <div class="icon ${isSuccess ? 'success' : 'error'}">${isSuccess ? '&#10003;' : '&#10005;'}</div>
    <h1>OAuth ${isSuccess ? 'Connected' : 'Failed'}</h1>
    <p>${isSuccess ? 'Successfully authenticated.' : escapeHtml(errorMessage)}</p>
    <p id="oauth-countdown" style="margin-top: 1.5rem; font-size: 2rem; font-weight: 700; color: ${isSuccess ? '#10b981' : '#ef4444'};"></p>
    <p style="margin-top: 0.25rem; font-size: 0.875rem; color: #6b7280;">This window will close automatically</p>
  </div>
  <script>
    var success = ${isSuccess};
    try {
      if (window.opener) {
        window.opener.postMessage(
          { type: success ? 'oauth-success' : 'oauth-failure' },
          window.location.origin
        );
      }
    } catch {
      // Cross-origin — opener may be null
    }
    var countdown = 5;
    document.getElementById("oauth-countdown").textContent = countdown;
    var countdownInterval = setInterval(function() {
      countdown--;
      if (countdown > 0) {
        document.getElementById("oauth-countdown").textContent = countdown;
      } else {
        clearInterval(countdownInterval);
        window.close();
      }
    }, 1000);
  </script>
</body>
</html>`;

  return new NextResponse(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** A value safe to put inside a <script> block. */
const scriptValue = (value: string): string => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * The page an App's sign-in comes back to when the person still has to finish it: it takes the code out of the address and
 * asks which pages of this site are open (the window that opened this one, and a same-site channel for when the App's
 * sign-in page cut that link). It gathers who answers for a moment and gives the code to one signed-in page, the one that
 * started a sign-in first; one that could not use it says so and the next is asked. This window shows how it ended. While none answers it keeps asking, so reloading the Universe page is enough. No other site is told anything.
 */
function handOver(state: string, code: string): NextResponse {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <title>Sign in</title>
  <style>
    body { background: #0e0e10; color: #e0e0e0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; text-align: center; padding: 2rem; margin: 0; }
  </style>
</head>
<body>
  <p id="message">Finishing your sign-in\u2026</p>
  <script>
    // Inside a function: a top-level variable named like a window property would be that property itself
    (function () {
      var state = ${scriptValue(state)};
      var code = ${scriptValue(code)};
      try { history.replaceState(null, '', location.pathname); } catch (e) {}
      var line = document.getElementById('message');
      var startAgain = 'Your sign-in was not finished. Close this window and start it again.';
      if (!state || !code) { line.textContent = startAgain; return; }
      var id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      var chosen = null, done = false, channel = null, giveUp = null, picking = null, offers = [], tried = {}, turn = null;
      var reload = 'Your sign-in is not finished yet. Reload your Universe page and it finishes. Keep this window open. If you did not start this, close this window.';
      function ask() {
        if (done || chosen) return;
        var waiting = { type: 'universe-sign-in-waiting', id: id };
        try { if (channel) channel.postMessage(waiting); } catch (e) {}
        try { if (window.opener) window.opener.postMessage(waiting, location.origin); } catch (e) {}
      }
      function pick() {
        picking = null;
        if (done || chosen) return;
        offers.sort(function (a, b) { return b.rank - a.rank; });
        var best = offers[0];
        offers = [];
        if (!best) return;
        chosen = best.page;
        var mine = turn = { got: false };
        // A page takes it only within a few seconds, so one that answers later cannot send it after another has
        best.reply({ type: 'universe-sign-in-return', id: id, page: chosen, state: state, code: code, until: Date.now() + 5000 });
        // A page that never said it got it closed or reloaded first: nothing was sent, so the next one is asked
        function passOn() {
          if (done || turn !== mine || mine.got) return;
          clearTimeout(giveUp);
          turn = null;
          chosen = null;
          line.textContent = reload;
          ask();
        }
        // Looked at once more a moment later: after the computer slept, this timer can run before its answer is read
        setTimeout(function () { setTimeout(passOn, 1000); }, 10000);
        // A page that went silent after that may have used the code, so it is not sent again: the App's page shows how it ended
        giveUp = setTimeout(function () {
          if (done || turn !== mine) return;
          done = true;
          clearInterval(asking);
          window.close();
          setTimeout(function () { line.textContent = 'Close this window.'; }, 500);
        }, 60000);
      }
      function hear(answer, reply, fromOpener) {
        if (done || !answer) return;
        if (answer.type === 'universe-sign-in-page-ready') { ask(); return; }
        if (answer.id !== id) return;
        if (answer.type === 'universe-sign-in-here' && !chosen && !tried[answer.page]) {
          offers.push({ page: answer.page, rank: (answer.started ? 2 : 0) + (fromOpener ? 1 : 0), reply: reply });
          // The others get a moment to answer: the page that started the sign-in goes first
          if (!picking) picking = setTimeout(pick, 1000);
        } else if (answer.type === 'universe-sign-in-got' && answer.page === chosen) {
          turn.got = true;
          // A page is on it: what was said while waiting no longer holds
          line.textContent = 'Finishing your sign-in…';
        } else if (answer.type === 'universe-sign-in-finished' && answer.page === chosen) {
          clearTimeout(giveUp);
          turn.got = true;
          if (!answer.ok && answer.again) {
            // Asked again shortly: it may have signed in since, or reached a server that was still being replaced
            var refused = chosen;
            tried[refused] = true;
            setTimeout(function () { delete tried[refused]; }, 10000);
            chosen = null;
            line.textContent = 'Your sign-in is not finished yet. Reload the Universe page you started it from and it finishes. Keep this window open. If you did not start this, close this window.';
            ask();
            return;
          }
          done = true;
          location.replace('/oauth-popup-callback.html?' + (answer.ok ? 'oauth=success' : 'oauth=error&message=' + encodeURIComponent(startAgain)));
        }
      }
      addEventListener('message', function (event) {
        if (event.origin !== location.origin) return;
        hear(event.data, function (message) { event.source.postMessage(message, location.origin); }, !!window.opener && event.source === window.opener);
      });
      try {
        channel = new BroadcastChannel('universe-sign-in');
        channel.onmessage = function (event) { hear(event.data, function (message) { channel.postMessage(message); }); };
      } catch (e) {}
      ask();
      var asking = setInterval(ask, 2000);
      setTimeout(function () {
        if (!done && !chosen) line.textContent = reload;
      }, 6000);
      // The App's code lasts only minutes
      setTimeout(function () {
        if (done) return;
        done = true;
        clearInterval(asking);
        line.textContent = startAgain;
      }, 600000);
    })();
  </script>
</body>
</html>`;
  return new NextResponse(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
  });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
