/**
 * The Home page every Brick computer opens on, instead of a blank tab (5 Dec plan, "Brick computers: a real first screen"; the approved mock).
 *
 * It is a plain file in the image (no network, no program of its own, so the take-over fence has nothing new to allow). The browser starts on it,
 * and so does every clean-up and every restart (`universe-up`), a browser policy makes new tabs and the Home button open it, and Orbit keeps it
 * current by writing one small file the page reads every 3 seconds (`~/.universe/screen/now.js`, lib/computer-screen-home.ts).
 *
 * Everything the page shows is set as TEXT, never as markup: the job's title is the person's own words. A missing or broken status file leaves
 * the page as it is (Ready). The page holds no email, money, sign-in or other person's name.
 */

/** Where the page lives on the machine, and the address the browser opens it by. */
export const HOME_PAGE_PATH = '/usr/local/share/universe/home/index.html';
export const HOME_PAGE_URL = 'file://' + HOME_PAGE_PATH;

/** Where Orbit writes the status the page reads, below the computer's home folder. The page reads it by its full address (the home folder of the computer's own user). */
export const HOME_STATUS_FOLDER = '.universe/screen';
export const HOME_STATUS_FILE = 'now.js';

/**
 * What the browser is told by policy (the file Chromium reads from /etc/chromium/policies/managed): the start page, the Home button and new tabs
 * all open the Home page. Whether a file address is accepted as a new tab page is proved on a real machine; if it is refused, new tabs stay as they
 * were and the start page still holds.
 */
export const HOME_POLICY = JSON.stringify(
  { HomepageLocation: HOME_PAGE_URL, HomepageIsNewTabPage: false, ShowHomeButton: true, NewTabPageLocation: HOME_PAGE_URL },
  null,
  2,
) + '\n';

/** A page the browser can show with no file at all, for a machine whose Home file is missing: it still opens on something that is ours, never on a blank tab. */
export const HOME_FALLBACK_URL =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    "<!doctype html><meta charset=utf-8><title>Home</title><body style=\"margin:0;height:100vh;display:grid;place-items:center;background:rgb(20,18,30);color:white;font:700 56px sans-serif\">Ready for its next job</body>",
  );

export const HOME_PAGE = String.raw`<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<!-- The Home page of every Brick computer: the first thing the browser shows, and the page it comes back to after every job.
     Lives on the machine at file:///usr/local/share/universe/home/index.html and reads ~/.universe/screen/now.js (written by Orbit).
     No network, no outside scripts, text only. ?demo=working|waiting|ready|done and &lang=ar pick a state for a picture. -->
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' file: 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action https:">
<title>Home</title>
<style>
  :root { --ink: 20 18 30; --edge: rgba(167,139,250,.22); }
  * { box-sizing: border-box; margin: 0; }
  html, body { height: 100%; }
  body {
    background: radial-gradient(1200px 700px at 85% -10%, rgba(134,41,252,.28), transparent 60%),
                radial-gradient(900px 600px at -10% 110%, rgba(40,86,135,.35), transparent 60%),
                rgb(var(--ink));
    color: #fff; font-family: "Inter", "DejaVu Sans", "Liberation Sans", "Noto Sans Arabic", system-ui, sans-serif;
    padding: 40px 64px 28px; display: flex; flex-direction: column; gap: 26px; overflow: hidden;
  }
  header { display: flex; align-items: center; gap: 24px; }
  .mark { width: 76px; height: 76px; border-radius: 22px; display: grid; place-items: center; font-size: 40px;
    background: linear-gradient(135deg, #8629fc, #3b82f6); box-shadow: 0 0 40px -8px rgba(134,41,252,.8); }
  h1 { font-size: 56px; font-weight: 800; letter-spacing: -.02em;
    background-image: linear-gradient(120deg, #c4b5fd 0%, #a78bfa 30%, #fbbf24 70%, #f59e0b 100%);
    -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; }
  .pill { margin-inline-start: auto; font-size: 30px; font-weight: 700; padding: 12px 26px; border-radius: 999px;
    display: flex; align-items: center; gap: 14px; background: rgba(255,255,255,.06); box-shadow: inset 0 0 0 2px var(--edge); }
  .dot { width: 18px; height: 18px; border-radius: 50%; background: #34d399; box-shadow: 0 0 0 6px rgba(52,211,153,.18); animation: beat 1.6s ease-in-out infinite; }
  .waiting .dot { background: #fbbf24; box-shadow: 0 0 0 6px rgba(251,191,36,.2); }
  .ready .dot, .done .dot { background: #a78bfa; box-shadow: 0 0 0 6px rgba(167,139,250,.2); animation: none; }
  @keyframes beat { 50% { transform: scale(.75); } }
  .now { flex: 1; border-radius: 36px; padding: 48px 56px; display: flex; flex-direction: column; justify-content: center; gap: 22px;
    background: linear-gradient(160deg, rgba(31,28,47,.92), rgba(20,18,30,.94));
    box-shadow: inset 0 1px 0 rgba(255,255,255,.08), 0 0 0 2px var(--edge), 0 30px 80px -20px rgba(0,0,0,.6), 0 0 60px -20px rgba(134,41,252,.55); }
  .label { font-size: 28px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #a78bfa; }
  .title { font-size: 76px; font-weight: 800; line-height: 1.05; letter-spacing: -.02em; overflow-wrap: anywhere;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .line { font-size: 38px; color: rgba(255,255,255,.78); display: flex; gap: 22px; flex-wrap: wrap; align-items: baseline; }
  .clock { font-variant-numeric: tabular-nums; color: #fff; font-weight: 700; }
  .step { font-size: 34px; color: rgba(255,255,255,.66); }
  .waiting .title-wrap .label { color: #fbbf24; }
  .tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 28px; }
  .tile { border-radius: 28px; padding: 28px 32px; display: flex; align-items: center; gap: 22px; color: #fff; text-decoration: none;
    background: rgba(255,255,255,.05); box-shadow: inset 0 0 0 2px var(--edge); min-height: 112px; }
  .tile .ic { width: 64px; height: 64px; border-radius: 18px; display: grid; place-items: center; font-size: 34px; flex: none; }
  .tile b { display: block; font-size: 31px; white-space: nowrap; } .tile > div:last-child { min-width: 0; } .tile span { display: block; font-size: 21px; line-height: 1.25; color: rgba(255,255,255,.6); }
  .search { display: flex; gap: 0; flex: 1; } .search input { flex: 1; min-width: 0; font: inherit; font-size: 28px; color: #fff; background: transparent; border: 0; outline: 0; }
  .search input::placeholder { color: rgba(255,255,255,.78); font-weight: 700; }
  footer { font-size: 22px; color: rgba(255,255,255,.45); display: flex; justify-content: space-between; }
  /* English stays on the faces it had: "Noto Sans" (added to the image for other scripts) is taller and pushed the privacy line off a waiting screen with a two-line title.
     Arabic letters are taller: tighter lines keep the privacy line on screen, and the search box keeps room for the dots under its letters */
  html[lang="ar"] body { font-family: "Inter", "Noto Sans", "Noto Sans Arabic", "DejaVu Sans", system-ui, sans-serif; line-height: 1.3; padding-top: 32px; padding-bottom: 20px; gap: 22px; }
  html[lang="ar"] h1 { line-height: 1.45; }
  html[lang="ar"] .title { line-height: 1.5; letter-spacing: 0; padding-bottom: .15em; }
  html[lang="ar"] .now { padding-block: 20px; gap: 14px; }
  html[lang="ar"] .tile { padding-block: 18px; }
  html[lang="ar"] .search input { height: 1.9em; }
  html[lang="ar"] .clock { white-space: nowrap; }
</style>
</head>
<body class="ready">
  <header>
    <div class="mark" aria-hidden="true">🧱</div>
    <h1 id="name">Your Brick's computer</h1>
    <div class="pill"><span class="dot"></span><span id="state">Ready</span></div>
  </header>

  <section class="now" aria-live="polite">
    <div class="title-wrap"><div class="label" id="label">Right now</div></div>
    <div class="title" id="title">Ready for its next job</div>
    <div class="line"><span id="what">Ask your Brick in the chat to start one.</span><span class="clock" id="clock"></span></div>
    <div class="step" id="step"></div>
  </section>

  <nav class="tiles">
    <form class="tile" action="https://www.google.com/search" method="get">
      <div class="ic" style="background:linear-gradient(135deg,#8629fc,#3b82f6)">🔍</div>
      <label class="search"><input name="q" id="q" placeholder="Search the web" aria-label="Search the web"></label>
    </form>
    <a class="tile" href="file:///home/node/Outputs/">
      <div class="ic" style="background:rgba(233,199,76,.18)">📁</div>
      <div><b id="filesT">Files it made</b><span id="filesS">Kept for you after each job</span></div>
    </a>
    <div class="tile">
      <div class="ic" style="background:rgba(45,212,191,.16)">🖥️</div>
      <div><b id="specT">This computer</b><span id="spec">—</span></div>
    </div>
  </nav>

  <footer><span id="foot">Only you can watch this screen. It types nothing of yours.</span><span id="upd"></span></footer>

<script>
(function () {
  var W = {
    en: { ready: "Ready", working: "Working", waiting: "Waiting for you", done: "Done",
          own: "{n}'s computer", fallbackName: "Your Brick's computer",
          now: "Right now", needs: "It needs you", last: "Last job",
          idleTitle: "Ready for its next job", idleWhat: "Ask your Brick in the chat to start one.",
          workingWhat: "Working", since: "for", waitWhat: "Tap Take over below, or answer in the chat.",
          doneWhat: "Finished. Its files are in Files it made.",
          files: "Files it made", filesSub: "Kept for you after each job", comp: "This computer",
          spec: "{c} CPU · {m} GB memory · {d} GB disk", search: "Search the web",
          foot: "Only you can watch this screen. It types nothing of yours." },
    ar: { ready: "جاهز", working: "يعمل", waiting: "بانتظارك", done: "انتهى",
          own: "كمبيوتر {n}", fallbackName: "كمبيوتر Brick الخاص بك",
          now: "الآن", needs: "يحتاجك", last: "آخر مهمة",
          idleTitle: "جاهز لمهمته التالية", idleWhat: "اطلب من Brick في المحادثة أن يبدأ واحدة.",
          workingWhat: "", since: "الوقت المنقضي", waitWhat: "اضغط «تولَّ التحكم» في الأسفل، أو أجب في المحادثة.",
          doneWhat: "انتهى. ملفاته في «ملفات صنعها».",
          files: "ملفات صنعها", filesSub: "تُحفظ لك بعد كل مهمة", comp: "هذا الكمبيوتر",
          spec: "{c} معالج · {m} جيجا ذاكرة · {d} جيجا تخزين", search: "ابحث في الويب",
          foot: "أنت وحدك من يمكنه مشاهدة هذه الشاشة. لا يكتب الـBrick أيًّا من بياناتك." }
  };
  var DEMO = {
    working: { state: "working", name: "Research Brick", title: "Blender live view", step: "Installing Blender 4.5 · step 2 of 6", since: Date.now()/1000 - 131, spec: { cpu: 2, memoryGb: 4, diskGb: 4 } },
    waiting: { state: "waiting", name: "Research Brick", title: "Book the dentist for Tuesday", step: "Waiting for your sign-in", since: Date.now()/1000 - 312, spec: { cpu: 2, memoryGb: 4, diskGb: 4 } },
    ready:   { state: "ready", name: "Research Brick", spec: { cpu: 2, memoryGb: 4, diskGb: 4 } },
    done:    { state: "done", name: "Research Brick", title: "Blender live view", spec: { cpu: 2, memoryGb: 4, diskGb: 4 } }
  };
  var qs = new URLSearchParams(location.search);
  function $(id) { return document.getElementById(id); }
  function clip(x, n) { return Array.from(String(x)).slice(0, n).join(""); }
  function fill(t, v) { return t.replace(/\{(\w)\}/g, function (_, k) { return v[k] == null ? "" : v[k]; }); }
  function render(now) {
    now = now || {};
    var lang = (qs.get("lang") || now.lang || "en") === "ar" ? "ar" : "en", w = W[lang];
    document.documentElement.lang = lang; document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
    var state = ["working", "waiting", "done"].indexOf(now.state) >= 0 ? now.state : "ready";
    document.body.className = state;
    // Text only (textContent), never markup: the job title is the person's own words
    $("name").textContent = now.name ? fill(w.own, { n: clip(now.name, 40) }) : w.fallbackName;
    $("state").textContent = w[state];
    $("label").textContent = state === "waiting" ? w.needs : state === "done" ? w.last : w.now;
    $("title").textContent = state === "ready" || !now.title ? w.idleTitle : clip(now.title, 120);
    // Arabic says "time passed", so it cannot be read as a start time; with no start time to count from it says only "working"
    $("what").textContent = state === "working" ? (lang === "ar" && !now.since ? w.working : (w.workingWhat + " " + w.since).trim()) : state === "waiting" ? w.waitWhat : state === "done" ? w.doneWhat : w.idleWhat;
    $("step").textContent = (state === "working" || state === "waiting") && now.step ? clip(now.step, 140) : "";
    $("q").placeholder = w.search; $("filesT").textContent = w.files; $("filesS").textContent = w.filesSub; $("specT").textContent = w.comp;
    var s = now.spec || {};
    $("spec").textContent = s.cpu ? fill(w.spec, { c: s.cpu, m: s.memoryGb, d: s.diskGb }) : "—";
    $("foot").textContent = w.foot;
    tick.since = state === "working" && now.since ? now.since : 0;
    tick();
  }
  function tick() {
    var el = $("clock");
    if (!tick.since) { el.textContent = ""; return; }
    var t = Math.max(0, Math.floor(Date.now() / 1000 - tick.since)), m = Math.floor(t / 60), sec = t % 60, h = Math.floor(m / 60);
    // In Arabic the parts carry their units (CLDR narrow: س hours, د minutes, ث seconds), so a length of time never looks like a time of day
    el.textContent = document.documentElement.lang === "ar" ? (h ? h + " س " : "") + (m % 60) + " د " + sec + " ث"
      : (h ? h + ":" + String(m % 60).padStart(2, "0") : m) + ":" + String(sec).padStart(2, "0");
  }
  setInterval(tick, 1000);
  // On the machine: read the status file Orbit writes, every 3 seconds. A missing or broken file keeps the page as it is (Ready).
  function poll() {
    var old = document.getElementById("nowjs"); if (old) old.remove();
    var sc = document.createElement("script"); sc.id = "nowjs";
    sc.src = "file:///home/node/.universe/screen/now.js?" + Date.now();
    sc.onload = function () { render(window.UNIVERSE_NOW); };
    document.head.appendChild(sc);
  }
  if (qs.get("demo")) render(DEMO[qs.get("demo")] || DEMO.ready);
  else { render(null); poll(); setInterval(function () { if (!document.hidden) poll(); }, 3000); }
})();
</script>
</body>
</html>
`;
