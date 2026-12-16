// Film Clock: finds the film in this page (or frame) and reports where it is, once a second and on every
// play / pause / seek / buffering change. Over the film, even full screen:
//   - the scheduled "How do you feel?" questions, every N minutes of film (set in the Film Clock panel)
//   - Q marks a moment and always asks the same two 1–7 questions about it (X skips a question)
//   - T shows or hides a small status box: recording, film time, next question, heart rate
// Times are Date.now() on this computer: the same clock as Biosignal Live.
(() => {
  const MIN_DURATION_S = 300; // shorter videos are trailers, previews or ads: never the film
  const MIN_AREA = 200 * 150;
  const TIMEOUT_MS = 45_000;
  const RECENT_MARK_MS = 60_000;
  // keys no common player uses (M mutes, Esc leaves full screen, numbers jump around the film outside a question)
  const MARK_KEY = 'q';
  const SKIP_KEY = 'x';
  const HUD_KEY = 't';
  let video = null;
  let alive = true;
  /** the session the server is recording (GET /api/stream/session), refreshed every 2 s while this frame has a film */
  let session = null;

  function videosIn(root, out, depth) {
    for (const v of root.querySelectorAll('video')) out.push(v);
    if (depth > 3 || out.length) return out;
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) videosIn(el.shadowRoot, out, depth + 1);
    return out;
  }
  // the film: the biggest visible video long enough to be a film, preferring one that's playing
  function findFilm() {
    const ok = videosIn(document, [], 0).filter((v) => {
      const r = v.getBoundingClientRect();
      return Number.isFinite(v.duration) && v.duration >= MIN_DURATION_S && r.width * r.height >= MIN_AREA;
    });
    ok.sort((a, b) => (a.paused - b.paused) || (b.getBoundingClientRect().width - a.getBoundingClientRect().width));
    return ok[0] ?? null;
  }

  function send(body) {
    if (!alive) return;
    try {
      chrome.runtime.sendMessage({ type: 'clock', body });
    } catch {
      alive = false; // the extension was reloaded: this old copy stops
    }
  }
  const source = `${location.host}${location.pathname.slice(0, 80)}`;
  const base = () => ({ source, host: location.host, title: document.title });
  function report() {
    const v = video;
    if (!v) return;
    send({
      ...base(),
      wall: Date.now(),
      t: Math.round(v.currentTime * 1000) / 1000,
      // buffering counts as paused: the film isn't moving
      paused: v.paused || v.ended || v.readyState < 3,
      duration: Math.round(v.duration),
      rate: v.playbackRate,
    });
  }
  const EVENTS = ['play', 'playing', 'pause', 'seeked', 'waiting', 'ratechange', 'ended'];
  function follow(v) {
    if (v === video) return;
    if (video) for (const e of EVENTS) video.removeEventListener(e, report);
    video = v;
    if (video) for (const e of EVENTS) video.addEventListener(e, report);
  }

  setInterval(() => {
    follow(findFilm());
    report();
    schedule();
    drawHud();
  }, 1000);

  function poll() {
    if (!alive || !video) return;
    try {
      chrome.runtime.sendMessage({ type: 'session' }, (s) => {
        if (chrome.runtime.lastError) return;
        session = s;
      });
    } catch {
      alive = false;
    }
  }
  setInterval(poll, 2000);
  /** this frame's video is the one the session follows */
  const mine = () => !!(session && session.active && session.started && session.source === source);

  // ---------------- scheduled questions ----------------

  const askedHere = new Set();
  function schedule() {
    if (!mine() || !video || video.paused || asking) return;
    const every = (session.every_min || 0) * 60;
    if (every <= 0) return;
    const due = Math.floor(video.currentTime / every) * every;
    if (due <= 0 || askedHere.has(due) || session.asked.includes(due)) return;
    askedHere.add(due);
    // a moment they marked and rated in the last minute answers this one
    const m = session.last_rated_mark;
    if (m && Date.now() - m.answered_wall_ms < RECENT_MARK_MS) {
      sendLabel(due, Date.now(), { valence: m.valence, arousal: m.arousal, answered: m.answered_wall_ms }, false);
      return;
    }
    const shown = Date.now();
    open('scheduled', 'How do you feel right now?', (answers, missed) => {
      sendLabel(due, shown, answers, missed);
      if (!missed) toast('Thank you');
    });
  }
  function sendLabel(due, shown, a, missed) {
    send({ ...base(), wall: Date.now(), t: video ? video.currentTime : -1, paused: video ? video.paused : true, label: true, due_film_s: due, shown, answered: missed ? null : a.answered, valence: missed ? null : a.valence, arousal: missed ? null : a.arousal, missed });
  }

  // ---------------- marks ----------------

  function mark() {
    const wall = Date.now();
    const at = video ? video.currentTime : -1;
    const paused = video ? video.paused : true;
    open('mark', 'You marked this moment. How do you feel?', (a, skipped) => {
      send({ ...base(), wall, t: at, paused, mark: true, valence: skipped ? null : a.valence, arousal: skipped ? null : a.arousal, answered: skipped ? null : a.answered });
      toast(skipped ? 'Moment marked (no answer)' : 'Moment marked');
    });
  }

  // ---------------- keys ----------------
  // Kept from the site while a question is open (numbers would otherwise jump around the film).
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const k = e.key.toLowerCase();
      if (asking) {
        const n = Number(e.key);
        if (n >= 1 && n <= 7) asking.pick(n);
        else if (k === SKIP_KEY) asking.finish(true);
        else if (k === MARK_KEY && asking.kind === 'scheduled') {
          // a mark while the question is open: the answer counts for it too (the server shares it)
          send({ ...base(), wall: Date.now(), t: video ? video.currentTime : -1, paused: video ? video.paused : true, mark: true, valence: null, arousal: null, answered: null });
          toast('Moment marked: your answer counts for it');
        } else if (k === MARK_KEY) toast('Answer or skip (X) the open question first');
        else if (k === HUD_KEY && video) toggleHud();
        else return;
      } else if (k === MARK_KEY) mark();
      else if (k === HUD_KEY && video) toggleHud();
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );

  // ---------------- drawing over the film ----------------
  // Each box is a popover in the browser's top layer, so it shows above a full-screen player; its insides live in a
  // shadow root so the site's styles can't reach them. Re-raised whenever the page goes in or out of full screen.

  const layers = new Set();
  function layer(css) {
    const host = document.createElement('div');
    host.setAttribute('popover', 'manual');
    host.style.cssText = `all:initial;display:block;position:fixed;inset:auto;margin:0;padding:0;border:0;background:transparent;overflow:visible;z-index:2147483647;${css}`;
    const root = host.attachShadow({ mode: 'closed' });
    layers.add(host);
    mount(host);
    return { host, root, remove: () => (layers.delete(host), host.remove()) };
  }
  function mount(host) {
    const fs = document.fullscreenElement;
    // a full-screen <video> can't show children: then the top layer alone carries it
    const parent = fs && !(fs instanceof HTMLVideoElement) ? fs : document.body ?? document.documentElement;
    parent.appendChild(host);
    try {
      host.showPopover();
    } catch {
      /* older browser: the full-screen parent still shows it */
    }
  }
  document.addEventListener('fullscreenchange', () => {
    for (const h of layers) {
      h.remove();
      mount(h);
    }
  });

  function el(tag, css, text) {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text) e.textContent = text;
    return e;
  }
  function toast(text) {
    const l = layer('left:50%;top:24px;transform:translateX(-50%);pointer-events:none');
    l.root.appendChild(el('div', 'background:rgba(0,0,0,.82);color:#fff;font:600 16px system-ui,sans-serif;padding:10px 18px;border-radius:8px', text));
    setTimeout(l.remove, 1400);
  }
  // ---------------- the two 1–7 questions ----------------

  const QUESTIONS = [
    ['valence', 'How pleasant do you feel?', 'very unpleasant', 'very pleasant'],
    ['arousal', 'How excited do you feel?', 'very calm', 'very excited'],
  ];
  let asking = null;
  /** done(answers, skippedOrMissed): answers = {valence, arousal, answered} */
  function open(kind, title, done) {
    const answers = { valence: null, arousal: null };
    const l = layer('left:50%;bottom:12%;transform:translateX(-50%)');
    const box = el('div', 'background:rgba(15,15,15,.94);color:#fff;font:15px system-ui,sans-serif;padding:16px 20px 14px;border-radius:12px;border:1px solid #444;box-shadow:0 8px 30px rgba(0,0,0,.5);min-width:480px');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', title);
    box.appendChild(el('div', 'font-weight:650;font-size:17px;margin-bottom:10px', title));
    const rows = {};
    for (const [key, q, lo, hi] of QUESTIONS) {
      const row = el('div', 'display:grid;grid-template-columns:190px auto repeat(7,34px) auto;gap:6px;align-items:center;margin:6px 0');
      row.append(el('span', '', q), el('span', 'font-size:12px;opacity:.7;text-align:right', lo));
      const btns = [];
      for (let n = 1; n <= 7; n++) {
        const b = el('button', 'height:34px;border-radius:7px;border:1px solid #555;background:#222;color:#fff;font:600 15px system-ui;cursor:pointer', String(n));
        b.setAttribute('aria-label', `${q} ${n} of 7`);
        b.onclick = (ev) => (ev.stopPropagation(), set(key, n));
        btns.push(b);
        row.appendChild(b);
      }
      row.appendChild(el('span', 'font-size:12px;opacity:.7', hi));
      rows[key] = btns;
      box.appendChild(row);
    }
    box.appendChild(el('div', 'font-size:12px;opacity:.65;margin-top:8px', 'Keys 1–7, twice · X to skip · the film keeps playing'));
    l.root.appendChild(box);
    const timer = setTimeout(() => finish(true), TIMEOUT_MS);
    function set(key, n) {
      answers[key] = n;
      rows[key].forEach((b, i) => (b.style.background = i + 1 === n ? '#2f7d4f' : '#222'));
      if (answers.valence !== null && answers.arousal !== null) setTimeout(() => finish(false), 250);
    }
    function finish(skipped) {
      if (asking !== handle) return;
      asking = null;
      clearTimeout(timer);
      l.remove();
      done({ ...answers, answered: Date.now() }, skipped);
    }
    const handle = { kind, pick: (n) => set(answers.valence === null ? 'valence' : 'arousal', n), finish };
    asking = handle;
  }

  // ---------------- T: the status box ----------------

  let hud = null;
  function toggleHud() {
    if (hud) {
      hud.layer.remove();
      hud = null;
      return;
    }
    const l = layer('right:16px;top:16px;pointer-events:none');
    const box = el('div', 'background:rgba(10,10,10,.86);color:#eee;font:13px/1.5 system-ui,sans-serif;padding:10px 14px;border-radius:10px;border:1px solid #444;min-width:250px');
    l.root.appendChild(box);
    hud = { layer: l, box };
    drawHud();
  }
  function drawHud() {
    if (!hud) return;
    const s = session;
    const lines = [];
    if (!s || s.offline) lines.push(['The study server is not answering (npm run dev?)', '#ff7b6b']);
    else if (!s.active) lines.push(['Not recording. Start a session in the Film Clock panel.', '#ffb86b']);
    else {
      lines.push([`${mine() ? '● Recording' : '○ Session open, not following this video'} · ${s.pid} · ${s.title}`, mine() ? '#6be39a' : '#ffb86b']);
      const t = video ? video.currentTime : s.film_s;
      lines.push([`Film ${fmt(t)}${s.duration_s ? ` / ${fmt(s.duration_s)}` : ''} · ${video && !video.paused ? 'playing' : 'paused'}`]);
      if (s.every_min > 0 && s.next_due_s) lines.push([`Next question at ${fmt(s.next_due_s)} (in ${fmt(s.next_due_s - t)})`]);
      else lines.push(['No scheduled questions (Q still marks a moment)']);
      lines.push([`Marks ${s.marks} · answered ${s.answered} · missed ${s.missed}`]);
      const b = s.biosignal;
      if (!b || !b.recording) lines.push([`Biosignal Live is not recording ${s.pid}`, '#ff7b6b']);
      else if (b.bpm && b.age_ms < 15_000) lines.push([`Heart rate ${Math.round(b.bpm)} bpm · Biosignal Live recording`, '#6be39a']);
      else lines.push(['Biosignal Live recording, no heart rate in the last 15 s (watch on the wrist?)', '#ffb86b']);
    }
    lines.push(['T hides this · Q marks a moment', '#999']);
    hud.box.replaceChildren(...lines.map(([text, color]) => el('div', color ? `color:${color}` : '', text)));
  }
  function fmt(s) {
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(x).padStart(2, '0')}`;
  }
})();
