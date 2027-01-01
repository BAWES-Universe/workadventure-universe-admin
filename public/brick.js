/*
 * Universe: a Brick on its owner's own website (item 73). A company pastes:
 *
 *   <script async src="https://<universe>/brick.js" data-brick="pub_..."></script>
 *
 * This draws one still bubble and nothing else. No cookie, no storage, no message of its own. The chat is a page of
 * Universe's, in a frame that is made only when the visitor taps the bubble.
 */
(function () {
  'use strict';

  var script = document.currentScript;
  if (!script) return;
  var key = script.getAttribute('data-brick');
  if (!key) return;
  var drawn = (window.__universeBricks = window.__universeBricks || {});
  if (drawn[key]) return;
  drawn[key] = true;

  var orbit = new URL(script.src, location.href).origin;
  var site = location.origin;

  function start() {
    fetch(orbit + '/api/website/' + encodeURIComponent(key) + '?site=' + encodeURIComponent(site), { credentials: 'omit' })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (config) {
        if (config) draw(config);
      })
      .catch(function () {
        // Universe is out of reach: the company's page is left as it was
      });
  }

  function draw(config) {
    var lang = (document.documentElement.lang || '').toLowerCase().indexOf('ar') === 0 ? 'ar' : 'en';
    var rtl = lang === 'ar';
    var label = (rtl ? 'اسأل ' : 'Ask ') + config.name;
    var phone = window.matchMedia('(max-width: 600px)');
    var side = rtl ? 'left' : 'right';

    var host = document.createElement('div');
    host.setAttribute('data-universe-brick', '');
    var root = host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = [
      ':host{all:initial}',
      '.b{position:fixed;z-index:2147483000;' + side + ':24px;bottom:calc(24px + env(safe-area-inset-bottom,0px));display:flex;align-items:center;gap:10px;height:56px;margin:0;padding:0 20px 0 8px;border-radius:28px;border:1px solid #2c2b35;background:#14131a;color:#fff;font:700 15px/1.2 Inter,"Segoe UI",system-ui,sans-serif;box-shadow:0 8px 28px #0005;cursor:pointer}',
      '.b[dir=rtl]{padding:0 8px 0 20px}',
      '.b:focus-visible{outline:3px solid #a9b8ff;outline-offset:2px}',
      '.a{width:40px;height:40px;border-radius:50%;flex:none;background:radial-gradient(circle at 35% 30%,#a78bfa,#6d4aff 55%,#3b82f6)}',
      'iframe{position:fixed;z-index:2147483001;' + side + ':24px;bottom:calc(96px + env(safe-area-inset-bottom,0px));width:400px;height:640px;max-height:calc(100vh - 120px);border:1px solid #2c2b35;border-radius:22px;box-shadow:0 20px 60px #0007;background:#1b1a21;color-scheme:dark}',
      'iframe[hidden]{display:none}',
      '@media (max-width:600px){.b{' + side + ':16px;bottom:calc(16px + env(safe-area-inset-bottom,0px));width:56px;padding:0;justify-content:center}',
      '.t{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}',
      'iframe{inset:0;width:100%;height:100%;height:100dvh;max-height:none;border:0;border-radius:0}}',
    ].join('');
    root.appendChild(style);

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'b';
    button.dir = rtl ? 'rtl' : 'ltr';
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-expanded', 'false');
    var avatar = document.createElement('span');
    avatar.className = 'a';
    avatar.setAttribute('aria-hidden', 'true');
    var text = document.createElement('span');
    text.className = 't';
    text.textContent = label;
    button.appendChild(avatar);
    button.appendChild(text);
    root.appendChild(button);
    document.body.appendChild(host);

    var frame = null;
    var overflowBefore = '';

    function tell(type) {
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ universeBrick: key, type: type, full: phone.matches }, orbit);
    }

    function open() {
      if (!frame) {
        frame = document.createElement('iframe');
        frame.title = label;
        frame.src =
          orbit + '/w/' + encodeURIComponent(key) + '?site=' + encodeURIComponent(site) + '&lang=' + lang + (phone.matches ? '&full=1' : '');
        root.appendChild(frame);
      } else {
        frame.hidden = false;
        tell('open');
      }
      button.setAttribute('aria-expanded', 'true');
      fit();
      frame.focus();
    }

    // Open as a full-screen sheet, the page behind it does not scroll and the bubble is out of the way. Said again whenever the
    // window crosses the width where that changes, and undone when the chat is closed
    function fit() {
      var sheet = phone.matches && !!frame && !frame.hidden;
      if (sheet === (button.style.visibility === 'hidden')) return;
      if (sheet) {
        overflowBefore = document.documentElement.style.overflow;
        document.documentElement.style.overflow = 'hidden';
        button.style.visibility = 'hidden';
      } else {
        document.documentElement.style.overflow = overflowBefore;
        button.style.visibility = '';
      }
    }

    function close() {
      if (!frame || frame.hidden) return;
      frame.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      fit();
      button.focus();
    }

    button.addEventListener('click', function () {
      if (frame && !frame.hidden) close();
      else open();
    });
    button.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') close();
    });
    window.addEventListener('message', function (event) {
      // Only this Brick's own frame, from Universe's address
      if (event.origin !== orbit || !frame || event.source !== frame.contentWindow) return;
      var data = event.data;
      if (data && data.universeBrick === key && data.type === 'close') close();
    });
    var resized = function () {
      fit();
      tell('layout');
    };
    if (phone.addEventListener) phone.addEventListener('change', resized);
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
