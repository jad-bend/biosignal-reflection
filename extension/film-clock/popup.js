// Film Clock panel: set up a recording session (participant, film, how often to ask), watch its status, end it, export.
// The server records everything (server/stream.ts); this panel only starts, checks and ends it.
const SERVER = 'http://localhost:5173';
const $ = (id) => document.getElementById(id);
const OTHER = '__other__';

async function api(path, body) {
  const r = await fetch(SERVER + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `The server said ${r.status}`);
  return j;
}
function error(e) {
  $('err').hidden = !e;
  $('err').textContent = e ? String(e.message || e) : '';
}
function show(which) {
  for (const id of ['setup', 'running', 'ended']) $(id).hidden = id !== which;
}
function fmt(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(x).padStart(2, '0')}`;
}
function line(text, cls) {
  const d = document.createElement('div');
  d.textContent = text;
  if (cls) d.className = cls;
  return d;
}

// ---------------- setup ----------------

async function loadFilms() {
  const sel = $('film');
  sel.replaceChildren();
  try {
    const st = await api('/api/films/status');
    for (const f of st.films || []) {
      const o = document.createElement('option');
      o.value = f.id;
      o.textContent = f.title;
      sel.appendChild(o);
    }
  } catch {
    /* no index: type the title */
  }
  const o = document.createElement('option');
  o.value = OTHER;
  o.textContent = 'Another film (type its title)…';
  sel.appendChild(o);
  const last = localStorage.getItem('film');
  if (last && [...sel.options].some((x) => x.value === last)) sel.value = last;
  sel.onchange = () => ($('title').hidden = sel.value !== OTHER);
  sel.onchange();
  $('title').value = localStorage.getItem('title') || '';
}

$('start').onclick = async () => {
  error(null);
  const sel = $('film');
  const other = sel.value === OTHER;
  const title = other ? $('title').value.trim() : sel.options[sel.selectedIndex].textContent;
  const body = { action: 'start', pid: $('pid').value.trim(), title, every: Number($('every').value) || 0, film_id: other ? null : sel.value };
  try {
    await api('/api/stream/session', body);
    localStorage.setItem('pid', body.pid);
    localStorage.setItem('film', sel.value);
    localStorage.setItem('title', other ? title : '');
    localStorage.setItem('every', String(body.every));
    refresh();
  } catch (e) {
    error(e);
  }
};

// ---------------- running ----------------

$('baseline').onclick = async () => {
  error(null);
  try {
    await api('/api/stream/session', { action: 'baseline', minutes: 5 });
    refresh();
  } catch (e) {
    error(e);
  }
};

let armed = 0;
$('end').onclick = async () => {
  error(null);
  // two clicks, so a slip doesn't end the recording
  if (Date.now() - armed > 4000) {
    armed = Date.now();
    $('end').textContent = 'Click again to end';
    setTimeout(() => ($('end').textContent = 'The film is over'), 4000);
    return;
  }
  try {
    const s = await api('/api/stream/session');
    const r = await api('/api/stream/session', { action: 'end' });
    if (s.active) localStorage.setItem('ended', JSON.stringify({ pid: s.pid, viewing_id: r.ended, title: s.title }));
    $('exported').hidden = true;
    refresh();
  } catch (e) {
    error(e);
  }
};

function drawStatus(s) {
  const out = [];
  out.push(line(`${s.pid} · ${s.title}`));
  if (!s.started) out.push(line('Waiting for the film to play in a tab', 'warn'));
  else if (s.playing) out.push(line(`● Following ${s.host}: ${fmt(s.film_s)}${s.duration_s ? ` / ${fmt(s.duration_s)}` : ''}`, 'ok'));
  else out.push(line(`‖ Paused at ${fmt(s.film_s)}${s.host ? ` · ${s.host}` : ''}`, 'warn'));
  if (s.every_min > 0 && s.next_due_s) out.push(line(`Asks every ${s.every_min} min · next at ${fmt(s.next_due_s)}`));
  else out.push(line('No scheduled questions'));
  out.push(line(`Marks ${s.marks} · answered ${s.answered} · missed ${s.missed}`));
  const b = s.biosignal;
  if (!b || !b.recording) out.push(line(`Biosignal Live is not recording ${s.pid}. In its window: participant ID “${s.pid}”, then Start recording.`, 'bad'));
  else if (b.bpm && b.age_ms < 15000) out.push(line(`Biosignal Live recording · ${Math.round(b.bpm)} bpm${b.battery ? ` · watch battery ${b.battery}` : ''}`, 'ok'));
  else out.push(line('Biosignal Live recording, but no heart rate in the last 15 s (watch on the wrist?)', 'warn'));
  $('status').replaceChildren(...out);

  const rest = s.baseline;
  $('rest').hidden = !rest;
  if (rest) $('rest').textContent = rest.left_s > 0 ? `Resting: ${fmt(rest.left_s)} left. Sit still, eyes open, no film yet.` : 'Rest done. Start the film.';
  $('baseline').hidden = s.started || !!rest;
}

// ---------------- ended ----------------

function drawEnded() {
  const e = JSON.parse(localStorage.getItem('ended') || 'null');
  $('endedText').replaceChildren(line(e ? `Session ended: ${e.pid} · ${e.title}` : 'No session running.'));
  $('export').hidden = !e;
}
$('export').onclick = async () => {
  error(null);
  const e = JSON.parse(localStorage.getItem('ended') || 'null');
  if (!e) return;
  $('export').disabled = true;
  $('export').textContent = 'Exporting…';
  try {
    const r = await api('/api/export', { pid: e.pid, viewing_id: e.viewing_id });
    const box = $('exported');
    box.hidden = false;
    const c = r.counts || {};
    box.replaceChildren(
      line('Exported to the wiser-mind folder:', 'ok'),
      Object.assign(document.createElement('code'), { textContent: r.zip }),
      line(Object.entries(c).map(([k, v]) => `${k} ${v}`).join(' · ')),
    );
  } catch (err) {
    error(err);
  } finally {
    $('export').disabled = false;
    $('export').textContent = 'Export the data';
  }
};
$('another').onclick = () => {
  localStorage.removeItem('ended');
  $('exported').hidden = true;
  refresh();
};

// ---------------- refresh ----------------

let setupShown = false;
async function refresh() {
  try {
    const s = await api('/api/stream/session');
    error(null);
    if (s.active) {
      show('running');
      drawStatus(s);
      setupShown = false;
    } else if (localStorage.getItem('ended')) {
      show('ended');
      drawEnded();
    } else {
      show('setup');
      if (!setupShown) {
        setupShown = true;
        $('pid').value = localStorage.getItem('pid') || '';
        $('every').value = localStorage.getItem('every') ?? '5';
        loadFilms();
      }
    }
  } catch {
    show(null);
    error('The study server is not answering. In the wiser-mind folder, run: npm run dev');
  }
}
refresh();
setInterval(refresh, 1000);
