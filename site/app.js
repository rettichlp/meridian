/**
 * Meridian front-end (vanilla JS, no build step).
 *
 * Structure of this file:
 *   Configuration · Helpers · Learning statistics · Settings · Screens ·
 *   Score & effects · Home screen · Map · Game · Session & code
 *
 * The user interface is intentionally German (the app teaches countries, capitals and
 * flags with German names); everything else – code, comments, docs – is English.
 */
(async () => {
'use strict';

/* =====================================================================
   Configuration
   ===================================================================== */
const REGIONS = {
  welt:         { label: 'Welt',                  box: null },
  europa:       { label: 'Europa',                box: [-25, 34, 45, 72] },
  asien:        { label: 'Asien',                 box: [25, -11, 150, 56] },
  afrika:       { label: 'Afrika',                box: [-20, -36, 55, 38] },
  nordamerika:  { label: 'Nord- & Mittelamerika', box: [-170, 6, -50, 75] },
  suedamerika:  { label: 'Südamerika',            box: [-82, -56, -33, 13] },
  ozeanien:     { label: 'Ozeanien',              box: [110, -48, 180, 10] },
};
// Question selection: freely combinable categories (each entry is classified by its current learning state)
const TOGGLES = [
  ['learned', 'Erlernt', 'L', '3× in Folge richtig'],
  ['partial', 'Noch nicht erlernt', 'N', '1× oder 2× in Folge richtig'],
  ['wrong',   'Falsch beantwortet', 'F', 'zuletzt falsch beantwortet'],
  ['fresh',   'Noch nie beantwortet', 'U', 'bisher nie gefragt'],
];
const DEFAULT_FILTER = { learned: true, partial: true, wrong: true, fresh: true };   // everything enabled by default
const FILTER_VERSION = 2;

const ICON = p => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const MODES = [
  { id: 'map-name',   title: 'Länder',   desc: 'Länder auf der Karte finden',
    icon: ICON('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.6 2.7 4 5.7 4 9s-1.4 6.3-4 9c-2.6-2.7-4-5.7-4-9s1.4-6.3 4-9z"/>') },
  { id: 'mc-capital', title: 'Städte',   desc: 'Hauptstädte eintippen',
    icon: ICON('<path d="M3 21h18"/><path d="M5 21V9l5-3v15"/><path d="M10 21V4l6 3v14"/><path d="M16 21v-8l3 1.5V21"/><path d="M7.5 12h.01M7.5 15h.01M13 9h.01M13 12h.01M13 15h.01"/>') },
  { id: 'map-flag',   title: 'Flaggen',  desc: 'Flaggen dem Land auf der Karte zuordnen',
    icon: ICON('<path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/>') },
];
const ALL_MODES = MODES.map(m => m.id);          // canonical order
const MAP_TYPES = new Set(['map-name', 'map-flag']);   // question types answered by clicking the map
const PROGRESS_OPEN_KEY = 'meridian-progress-open';   // localStorage: progress panel open/closed

/* =====================================================================
   Helpers
   ===================================================================== */
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Without the country list nothing works: show a visible message with a reload button instead of a blank page
const COUNTRIES = await fetch('resources/countries.json').then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }).catch(() => null);
if (!COUNTRIES) {
  $('#sessionNoteText').textContent = 'Die Länderdaten konnten nicht geladen werden. Bitte versuche es erneut.';
  $('#sessionRetry').onclick = () => location.reload();
  $('#sessionRetry').hidden = false; $('#sessionNote').hidden = false;
  return;
}
const BY_ID = Object.fromEntries(COUNTRIES.map(c => [c.id, c]));
const BY_NUM = Object.fromEntries(COUNTRIES.map(c => [c.num, c]));
const flagUrl = c => `resources/flags/${c.id}.svg`;

/* ---- Server API ---- */
// There is no login screen: the browser silently keeps a code (see "Session & code" below) and re-establishes the session when the cookie is gone.
async function rawApi(method, url, body, opts = {}) {
  try {
    const r = await fetch(url, { method, credentials: 'same-origin', keepalive: opts.keepalive,
      headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  } catch { return { ok: false, status: 0, data: { error: 'Server nicht erreichbar.' } }; }
}
// Account generation: bumped whenever this browser switches to another account (enter code, delete, or the stored code was rejected).
// A request remembers the generation it was made in and is never replayed or re-queued into a different account.
let gen = 0;
// opts.noCreate: on 401 only try to log in with the stored code, never create a new account (used for reading and deleting).
// On failure the result may carry `gone: true` = the stored code is unknown/missing, i.e. there is no account on the server.
async function api(method, url, body, opts = {}) {
  const g = gen;
  let r = await rawApi(method, url, body, opts);
  if (r.status === 401 && !url.startsWith('/api/login') && !url.startsWith('/api/pin/')) {
    const stale = { ok: false, status: 401, data: { error: 'Konto gewechselt.' }, stale: true };
    if (g !== gen) return stale;
    const s = await ensureSession({ create: !opts.noCreate });
    if (!s.ok) return { ...s, gone: !!(s.rejected || s.none) };
    if (g !== gen) return stale;                                   // a replacement account was created: do not replay into it
    r = await rawApi(method, url, body, opts);                     // retry the failed request once
  }
  return r;
}

/* ---- Learning statistics (stored on the server, only cached locally) ---- */
let stats = {};
let pending = [], flushTimer;
const MAX_PENDING = 500;                  // also the server's limit per request
const inflight = new Set();               // running uploads, awaited before switching/deleting the account
let busy = false;                         // true while switching/deleting the account: no uploads in that window
const capPending = () => { if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING); };   // keep the newest
const retryable = r => r.status === 0 || r.status === 429 || r.status >= 500 || r.status === 401;   // other 4xx would fail forever → drop
function sendPending(keepalive) {
  clearTimeout(flushTimer);
  if (!pending.length) return Promise.all(inflight);
  const g = gen, answers = pending; pending = [];
  const run = async () => {
    for (let i = 0; i < answers.length; i += MAX_PENDING) {
      const r = await api('POST', '/api/answers', { answers: answers.slice(i, i + MAX_PENDING) }, { keepalive });
      if (!r.ok && retryable(r)) {
        if (g === gen) { pending = answers.slice(i).concat(pending); capPending(); flushTimer = setTimeout(() => flush(), 15000); }
        return;
      }
    }
  };
  const p = run().finally(() => inflight.delete(p));
  inflight.add(p);
  return p;
}
const flush = keepalive => busy ? Promise.resolve() : sendPending(keepalive);
const LEARNED_AT = 3;   // consecutive correct answers needed to count as learned
// Learning areas. The keys are persisted on the server – do not rename them.
const KINDS = [
  { key: 'land',   label: 'Länder',  title: 'Land auf der Karte finden' },
  { key: 'stadt',  label: 'Städte',  title: 'Hauptstadt zum Land' },
  { key: 'flagge', label: 'Flaggen', title: 'Flagge zum Land' },
];
// which learning area is trained by which question type?
const KIND_OF = { 'map-name': 'land', 'map-flag': 'flagge', 'mc-capital': 'stadt' };
const stat = (id, kind) => stats[id]?.[kind];
// Points per entry = streak of consecutive correct answers (1× = 1, 2× = 2, 3× = learned = 3), last answer wrong = −1, never asked = 0
const pointsOf = s => !s || !(s.ok + s.bad) ? 0 : s.streak >= LEARNED_AT ? 3 : s.streak > 0 ? s.streak : -1;
function totalScore() { let t = 0; KINDS.forEach(k => itemsFor(k.key).forEach(c => { t += pointsOf(stat(c.id, k.key)); })); return t; }
const record = (id, kind, ok) => {
  const s = ((stats[id] ||= {})[kind] ||= { ok: 0, bad: 0, streak: 0 });
  const before = pointsOf(s);
  if (ok) { s.ok++; s.streak = (s.streak || 0) + 1; } else { s.bad++; s.streak = 0; }
  renderProgress();
  pending.push({ id, kind, ok }); capPending(); clearTimeout(flushTimer); flushTimer = setTimeout(() => flush(), 1500);
  return pointsOf(s) - before;      // change of the total score caused by this answer
};
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(true); });
window.addEventListener('pagehide', () => flush(true));

/* ---- Settings ---- */
const defaultSettings = () => ({ regions: Object.keys(REGIONS).filter(k => k !== 'welt'), filter: { v: FILTER_VERSION, ...DEFAULT_FILTER }, modes: ALL_MODES.slice() });
let settings = defaultSettings();
// Active game modes: whitelisted, deduplicated, canonical order. May be empty (= none selected).
const normModes = list => ALL_MODES.filter(m => Array.isArray(list) && list.includes(m));
function normFilter(f) {                       // unknown filter version → default: everything enabled
  if (f && typeof f === 'object' && f.v === FILTER_VERSION) return { v: FILTER_VERSION, learned: !!f.learned, partial: !!f.partial, wrong: !!f.wrong, fresh: !!f.fresh };
  return { v: FILTER_VERSION, ...DEFAULT_FILTER };
}
let settingsTimer, settingsDirty = false;
// False until the settings of the current account were loaded (/api/me succeeded, or there is no account yet): saving earlier
// would overwrite the server's settings with local defaults, e.g. after a failed load. Reset on every account change.
let settingsLoaded = false;
const saveSettings = () => {
  if (!settingsLoaded) return;
  settingsDirty = true; clearTimeout(settingsTimer); settingsTimer = setTimeout(() => sendSettings(), 600);
};
function sendSettings(force) {
  clearTimeout(settingsTimer);
  if (!settingsLoaded) { settingsDirty = false; return Promise.resolve(); }
  if (busy && !force) { settingsTimer = setTimeout(() => sendSettings(), 600); return Promise.resolve(); }   // account switch in progress: wait
  if (!settingsDirty) return Promise.resolve();
  settingsDirty = false;
  return api('PUT', '/api/settings', settings);
}

/* =====================================================================
   Screens
   ===================================================================== */
const PROGRESS_SEGMENTS = [
  { key: 'learned',  label: 'Erlernt',                    hint: `${LEARNED_AT}× in Folge richtig` },
  { key: 'twice',    label: '2× richtig',                 hint: '2× in Folge richtig' },
  { key: 'once',     label: '1× richtig',                 hint: '1× richtig' },
  { key: 'wrong',    label: 'Zuletzt falsch',             hint: 'gefragt, letzte Antwort falsch' },
  { key: 'new',      label: 'Noch nie gefragt',           hint: '' },
];
const itemsFor = kind => kind === 'land' && map.ready ? COUNTRIES.filter(c => map.paths[c.id]) : COUNTRIES; // countries without a map shape (Tuvalu) cannot be asked as "find the country"
function countKind(kind) {
  const n = { learned: 0, twice: 0, once: 0, wrong: 0, new: 0 }, list = itemsFor(kind);
  list.forEach(c => {
    const s = stat(c.id, kind);
    if (!s || !(s.ok + s.bad)) n.new++;
    else if (s.streak >= LEARNED_AT) n.learned++;
    else if (s.streak === 2) n.twice++;
    else if (s.streak === 1) n.once++;
    else n.wrong++;
  });
  n.total = list.length; return n;
}
const barHtml = n => PROGRESS_SEGMENTS.map(p => n[p.key] ? `<i class="${p.key}" style="flex:${n[p.key]}" title="${p.label}: ${n[p.key]}"></i>` : '').join('');
function renderProgress() {
  const per = Object.fromEntries(KINDS.map(k => [k.key, countKind(k.key)]));
  const sum = { learned: 0, twice: 0, once: 0, wrong: 0, new: 0, total: 0 };
  Object.values(per).forEach(n => Object.keys(sum).forEach(k => sum[k] += n[k]));
  $('#pgSummary').innerHTML = `<b>${sum.learned}</b> von ${sum.total} erlernt <span>${Math.round(sum.learned / sum.total * 100)} %</span>`;
  setScore(totalScore());
  $('#pgBar').innerHTML = barHtml(sum);
  $('#pgLegend').innerHTML = PROGRESS_SEGMENTS.map(p => `<li title="${p.hint}"><i class="${p.key}"></i>${p.label} <b>${sum[p.key]}</b></li>`).join('');
  updatePracticeCount();
  $('#pgDetailRows').innerHTML = KINDS.map(k => { const n = per[k.key];
    return `<div class="pg-row" title="${k.title}"><span class="pg-name">${k.label}</span><div class="pg-bar sm">${barHtml(n)}</div>` +
      `<span class="pg-count"><b>${n.learned}</b>/${n.total}</span></div>`; }).join('');
}
// The details panel floats over the page (CSS animates its height).
function setDetailOpen(open) {
  $('#pgToggle').setAttribute('aria-expanded', String(open));
  $('#pgDetail').classList.toggle('open', open);
  $('#pgDetail').setAttribute('aria-hidden', String(!open));
}
$('#pgToggle').onclick = () => {
  const open = $('#pgToggle').getAttribute('aria-expanded') !== 'true';
  setDetailOpen(open);
  try { localStorage.setItem(PROGRESS_OPEN_KEY, open ? '1' : '0'); } catch {}
};
// the panel floats over the page, so a click anywhere else closes it
document.addEventListener('click', e => {
  if ($('#pgToggle').getAttribute('aria-expanded') === 'true' && !e.target.closest('.progress-top')) $('#pgToggle').click();
});
try { if (localStorage.getItem(PROGRESS_OPEN_KEY) === '1') setDetailOpen(true); } catch {}

function show(id) {
  $('#progressTop').hidden = false;
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id));
  window.scrollTo(0, 0);
}

/* =====================================================================
   Score & effects
   ===================================================================== */
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let shownScore = null, scoreRaf;
const fmtPts = n => n.toLocaleString('de-DE');
function setScore(target) {
  const out = $('#pgScore');
  if (shownScore === null || reduceMotion) { shownScore = target; out.textContent = fmtPts(target); return; }
  cancelAnimationFrame(scoreRaf);
  const from = shownScore, t0 = performance.now();
  const step = now => {
    const p = Math.min(1, (now - t0) / 450);
    shownScore = Math.round(from + (target - from) * (1 - Math.pow(1 - p, 3)));
    out.textContent = fmtPts(shownScore);
    if (p < 1) scoreRaf = requestAnimationFrame(step);
  };
  scoreRaf = requestAnimationFrame(step);
  const wrap = $('#pgScoreWrap'); wrap.classList.remove('up', 'down'); void wrap.offsetWidth; wrap.classList.add(target >= from ? 'up' : 'down');
}

const confetti = { cv: $('#confetti'), parts: [], raf: 0 };
function burst(n, ox, oy) {
  const cv = confetti.cv, dpr = window.devicePixelRatio || 1;
  cv.width = innerWidth * dpr; cv.height = innerHeight * dpr;
  const colors = ['#8dbf86', '#86aedb', '#e4e4e1', '#e0b04a', '#5a8fc4'];
  for (let i = 0; i < n; i++) {
    const ang = -Math.PI / 2 + (Math.random() - .5) * 2.2, sp = 5 + Math.random() * 9;
    confetti.parts.push({ x: ox, y: oy, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, w: 5 + Math.random() * 6, h: 3 + Math.random() * 4,
      r: Math.random() * 6, vr: (Math.random() - .5) * .4, c: colors[Math.random() * colors.length | 0], life: 0 });
  }
  if (!confetti.raf) confetti.raf = requestAnimationFrame(tickConfetti);
}
function tickConfetti() {
  const cv = confetti.cv, ctx = cv.getContext('2d'), dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, innerWidth, innerHeight);
  confetti.parts = confetti.parts.filter(p => p.life < 140 && p.y < innerHeight + 20);
  for (const p of confetti.parts) {
    p.vy += .28; p.vx *= .985; p.x += p.vx; p.y += p.vy; p.r += p.vr; p.life++;
    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.globalAlpha = Math.min(1, (140 - p.life) / 40);
    ctx.fillStyle = p.c; ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore();
  }
  confetti.raf = confetti.parts.length ? requestAnimationFrame(tickConfetti) : 0;
}

function celebrate(ok, delta, learned) {
  const stage = $('#stage').getBoundingClientRect();
  const cx = stage.width ? stage.left + stage.width / 2 : innerWidth / 2;
  const cy = stage.height ? stage.top + stage.height * .38 : innerHeight * .4;

  // floating score change
  const d = $('#fxDelta');
  d.className = 'fx-delta ' + (delta < 0 ? 'neg' : 'pos');
  d.innerHTML = `<b>${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${Math.abs(delta)}</b>` + (learned ? '<small>Erlernt!</small>' : '');
  d.style.left = cx + 'px'; d.style.top = cy + 'px';
  void d.offsetWidth; d.classList.add('show');

  if (ok) {
    if (learned && !reduceMotion) burst(140, cx, cy);     // confetti only on the transition to "learned"
  } else {
    const f = $('#fxFlash'); f.classList.remove('show'); void f.offsetWidth; f.classList.add('show');
    document.body.classList.remove('shake'); void document.body.offsetWidth; document.body.classList.add('shake');
    setTimeout(() => document.body.classList.remove('shake'), 500);
    navigator.vibrate?.(120);
  }
}

/* =====================================================================
   Home screen
   ===================================================================== */
/* ---- Region picker: world map with clickable regions ---- */
const RM_W = 1000;
const REGION_LABEL_AT = { europa: [16, 52], asien: [88, 36], afrika: [19, 5], nordamerika: [-102, 45], suedamerika: [-60, -16], ozeanien: [138, -26] };
// Territories without their own COUNTRIES entry are only assigned to a region for display purposes (they are never asked)
const EXTRA_REGION = {
  'Greenland': 'nordamerika', 'Puerto Rico': 'nordamerika', 'W. Sahara': 'afrika', 'Somaliland': 'afrika',
  'Taiwan': 'asien', 'Palestine': 'asien', 'Hong Kong': 'asien', 'Macao': 'asien', 'Siachen Glacier': 'asien',
  'Kosovo': 'europa', 'N. Cyprus': 'europa', 'Faeroe Is.': 'europa', 'Åland': 'europa', 'Isle of Man': 'europa', 'Jersey': 'europa', 'Guernsey': 'europa',
  'Falkland Is.': 'suedamerika', 'New Caledonia': 'ozeanien', 'Fr. Polynesia': 'ozeanien', 'Guam': 'ozeanien', 'N. Mariana Is.': 'ozeanien', 'American Samoa': 'ozeanien',
};
const REGION_KEYS = Object.keys(REGIONS).filter(k => k !== 'welt');
const regionCount = keys => COUNTRIES.filter(c => keys.includes(c.region)).length;
const allRegions = () => REGION_KEYS.every(k => settings.regions.includes(k));
const regionsLabel = (keys = settings.regions) => REGION_KEYS.every(k => keys.includes(k)) ? REGIONS.welt.label
  : keys.length ? REGION_KEYS.filter(k => keys.includes(k)).map(k => REGIONS[k].label).join(' + ') : 'Keine Region';
const rmap = { ready: null, paths: {}, labels: {}, hover: null };

function initRegionMap() {
  return rmap.ready ||= loadTopo().then(topo => {
    const NS = 'http://www.w3.org/2000/svg', svg = $('#rmap');
    const obj = { type: 'GeometryCollection', geometries: topo.objects.countries.geometries.filter(g => g.id !== '010') };
    const regionOf = g => BY_NUM[g.id]?.region || EXTRA_REGION[g.properties?.name] || null;
    const land = topojson.feature(topo, obj);
    const projection = d3.geoNaturalEarth1().fitWidth(RM_W - 24, land);       // rectangular crop like the game map, trimmed to the landmasses
    const path = d3.geoPath(projection);
    const [[, y0], [, y1]] = path.bounds(land), top = Math.floor(y0) - 12, h = Math.ceil(y1 - y0) + 24;
    svg.setAttribute('viewBox', `-12 ${top} ${RM_W} ${h}`);
    svg.style.aspectRatio = `${RM_W} / ${h}`;
    svg.innerHTML = '';
    const add = (cls, d, parent = svg) => { const p = document.createElementNS(NS, 'path'); p.setAttribute('class', cls); p.setAttribute('d', d || ''); parent.appendChild(p); return p; };

    add('rm-sea', `M-12 ${top}h${RM_W}v${h}h-${RM_W}Z`);
    add('rm-neutral', path(topojson.merge(topo, obj.geometries.filter(g => !regionOf(g)))));
    for (const k of REGION_KEYS) {
      const p = add('rm-region', path(topojson.merge(topo, obj.geometries.filter(g => regionOf(g) === k))));
      p.dataset.region = k; p.setAttribute('tabindex', '0'); p.setAttribute('role', 'checkbox'); p.setAttribute('aria-label', REGIONS[k].label);
      p.addEventListener('click', () => toggleRegion(k));
      p.addEventListener('pointerenter', () => { rmap.hover = k; updateRegionMap(); });
      p.addEventListener('pointerleave', () => { if (rmap.hover === k) { rmap.hover = null; updateRegionMap(); } });
      p.addEventListener('keydown', e => { if (e.key === ' ') { e.preventDefault(); toggleRegion(k); } });   // Enter still starts the game (global handler)
      rmap.paths[k] = p;
    }
    add('rm-borders', path(topojson.mesh(topo, obj, (a, b) => a !== b && regionOf(a) === regionOf(b))));        // borders between countries within a region
    add('rm-edges', path(topojson.mesh(topo, obj, (a, b) => a !== b && regionOf(a) !== regionOf(b))));          // borders between regions
    for (const [k, ll] of Object.entries(REGION_LABEL_AT)) {
      const [x, y] = projection(ll), t = document.createElementNS(NS, 'text');
      t.setAttribute('x', x); t.setAttribute('y', y); t.setAttribute('class', 'rm-label'); t.textContent = REGIONS[k].label;
      svg.appendChild(t); rmap.labels[k] = t;
    }
  }).catch(e => { rmap.ready = null; throw e; });
}

function updateRegionMap() {
  const sel = settings.regions, hov = rmap.hover;
  for (const [k, p] of Object.entries(rmap.paths)) {
    p.classList.toggle('sel', sel.includes(k));
    p.classList.toggle('hover', hov === k);
    p.setAttribute('aria-checked', String(sel.includes(k)));
    rmap.labels[k]?.classList.toggle('sel', sel.includes(k));
  }
  $('#rmWorld').textContent = allRegions() ? 'Keine' : 'Alle';
  $('#rmCaption').innerHTML = hov
    ? `<b>${esc(REGIONS[hov].label)}</b> · ${regionCount([hov])} Länder <span>– klicken zum ${sel.includes(hov) ? 'Abwählen' : 'Hinzufügen'}</span>`
    : `<b>${esc(regionsLabel())}</b> · ${regionCount(sel)} Länder`;
}

function setRegions(keys) {
  settings.regions = REGION_KEYS.filter(k => keys.includes(k)); saveSettings();
  updateRegionMap(); updateStartCount();
}
const toggleRegion = k => setRegions(settings.regions.includes(k) ? settings.regions.filter(x => x !== k) : [...settings.regions, k]);

// Number of questions currently possible with the chosen regions, game modes and filter (= length of a full round)
function updateStartCount() {
  const n = questionPairs(settings.modes, settings.filter).length;
  $('#startBtn').disabled = !n;                                         // nothing to ask with this selection
  $('#startCount').textContent = n === 1 ? '(1 Frage)' : `(${n} Fragen)`;
  updatePracticeCount();
}

// Number of entries that can be practiced (last answer wrong) or repeated (learned), independent of regions, modes and filters
function updatePracticeCount() {
  const n = questionPairs(ALL_MODES, WRONG_ONLY, REGION_KEYS).length;
  $('#practiceCount').textContent = n === 1 ? '(1 Fehler)' : `(${n} Fehler)`;
  $('#practiceBtn').disabled = !n;
  const l = questionPairs(ALL_MODES, LEARNED_ONLY, REGION_KEYS).length;
  $('#repeatCount').textContent = `(${l} erlernt)`;
  $('#repeatBtn').disabled = !l;
}
$('#rmWorld').onclick = () => setRegions(allRegions() ? [] : REGION_KEYS);

/* ---- Filter toggles (home screen + game bar) ---- */
// The buttons are built once; later calls only update their state, so keyboard focus survives toggling.
function renderToggles() {
  for (const box of [$('#filterToggles'), $('#gameToggles')]) {
    if (!box.firstChild) {
      if (box.id === 'gameToggles') box.appendChild(el('span', 'toggles-label', 'Filter:'));
      TOGGLES.forEach(([key, label, hotkey, hint]) => {
        const b = el('button', 'btn toggle', `<span class="box" aria-hidden="true"></span>${esc(label)}`);
        b.type = 'button'; b.setAttribute('role', 'checkbox'); b.dataset.key = key;
        b.title = box.id === 'gameToggles' ? `${hint} · Taste ${hotkey}` : hint;   // hotkeys only work during a game
        b.onclick = () => toggleFilter(key);
        box.appendChild(b);
      });
    }
    box.querySelectorAll('.toggle').forEach(b => b.setAttribute('aria-checked', String(settings.filter[b.dataset.key])));
  }
}
function toggleFilter(key) {
  if (G && G.round !== 'play' && $('#game').classList.contains('active')) { toast(G.round === 'repeat' ? 'Beim Wiederholen sind die Filter fest' : 'Beim Üben sind die Filter fest'); return; }
  settings.filter[key] = !settings.filter[key];
  saveSettings(); renderToggles(); updateStartCount();
  if (G && $('#game').classList.contains('active')) refilter();
}

function renderHome() {
  updateRegionMap();
  initRegionMap().then(updateRegionMap).catch(() => {});
  renderToggles();
  settings.modes = normModes(settings.modes);

  const modes = $('#modes'); modes.innerHTML = '';
  MODES.forEach(m => {
    const b = el('button', 'mode',
      `<span class="box" aria-hidden="true"></span><div class="ico">${m.icon}</div><div class="txt"><b>${esc(m.title)}</b><small>${esc(m.desc)}</small></div>`);
    b.type = 'button'; b.setAttribute('role', 'checkbox'); b.setAttribute('aria-checked', String(settings.modes.includes(m.id)));
    b.onclick = () => {
      settings.modes = normModes(settings.modes.includes(m.id) ? settings.modes.filter(x => x !== m.id) : [...settings.modes, m.id]);
      saveSettings(); updateStartCount();
      b.setAttribute('aria-checked', String(settings.modes.includes(m.id)));
    };
    modes.appendChild(b);
  });

  updateStartCount();
  renderProgress();
}

/* =====================================================================
   Map (SVG, zoom & pan)
   ===================================================================== */
const VB_W = 1000, VB_H = 540;
let topoP;   // load the map data only once (game map + region picker)
const loadTopo = () => topoP ||= fetch('resources/map.json').then(r => r.json()).catch(e => { topoP = null; throw e; });
const map = { ready: false, svg: null, view: null, paths: {}, dots: {}, bounds: {}, k: 1, x: 0, y: 0, projection: null, onPick: null, interactive: false, region: 'welt' };

async function initMap() {
  if (map.ready) return;
  const topo = await loadTopo();
  const feats = topojson.feature(topo, topo.objects.countries).features.filter(f => f.id !== '010'); // without Antarctica
  const projection = d3.geoNaturalEarth1().fitExtent([[8, 16], [VB_W - 8, VB_H - 20]], { type: 'Sphere' });
  const path = d3.geoPath(projection);
  map.projection = projection;

  const svg = $('#map');
  svg.innerHTML = '';
  const NS = 'http://www.w3.org/2000/svg';
  const view = document.createElementNS(NS, 'g'); view.setAttribute('class', 'view');
  const dotLayer = document.createElementNS(NS, 'g');
  svg.appendChild(view);

  feats.forEach(f => {
    const c = BY_NUM[f.id];
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', path(f) || '');
    p.setAttribute('class', 'c' + (c ? ' q' : ' neutral'));
    if (c) { p.dataset.id = c.id; (map.paths[c.id] ||= []).push(p); }
    view.appendChild(p);
    if (c) {
      const b = path.bounds(f);
      map.bounds[c.id] = b;
      if (b[1][0] - b[0][0] < 5 && b[1][1] - b[0][1] < 5) {      // tiny states: click dot
        const [cx, cy] = path.centroid(f);
        const d = document.createElementNS(NS, 'circle');
        d.setAttribute('cx', cx); d.setAttribute('cy', cy); d.setAttribute('class', 'dot'); d.dataset.id = c.id;
        dotLayer.appendChild(d); map.dots[c.id] = d;
      }
    }
  });
  // States without a shape in the map dataset: fixed click point (lon, lat)
  const POINT_ONLY = { tv: [179.2, -8.5] };
  for (const [id, ll] of Object.entries(POINT_ONLY)) {
    if (map.paths[id] || !BY_ID[id]) continue;
    const [cx, cy] = projection(ll);
    const d = document.createElementNS(NS, 'circle');
    d.setAttribute('cx', cx); d.setAttribute('cy', cy); d.setAttribute('class', 'dot'); d.dataset.id = id;
    dotLayer.appendChild(d); map.dots[id] = d; map.paths[id] = []; map.bounds[id] = [[cx - 1, cy - 1], [cx + 1, cy + 1]];
  }
  view.appendChild(dotLayer);
  map.svg = svg; map.view = view; map.dotLayer = dotLayer;

  bindMapInput();
  map.ready = true;
}

function applyView(animate = false) {
  map.view.classList.toggle('animate', animate);
  map.view.setAttribute('transform', `translate(${map.x} ${map.y}) scale(${map.k})`);
  const r = 4.5 / map.k;
  Object.values(map.dots).forEach(d => d.setAttribute('r', r));
}

function boxToView(box) {
  if (!box) return { k: 1, x: 0, y: 0 };
  const [w, s, e, n] = box, P = map.projection, pts = [];
  for (let i = 0; i <= 8; i++) {
    const lon = w + (e - w) * i / 8, lat = s + (n - s) * i / 8;
    pts.push(P([lon, s]), P([lon, n]), P([w, lat]), P([e, lat]));
  }
  return fitPoints(pts, 0.92);
}
function fitPoints(pts, fill) {
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const k = Math.min(VB_W / (x1 - x0), VB_H / (y1 - y0)) * fill;
  return { k, x: VB_W / 2 - k * (x0 + x1) / 2, y: VB_H / 2 - k * (y0 + y1) / 2 };
}
function setRegionView(regions, animate) {
  const boxes = regions.map(k => REGIONS[k].box);          // view = bounding box enclosing all selected regions
  const box = !boxes.length || REGION_KEYS.every(k => regions.includes(k)) ? null
    : [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))];
  Object.assign(map, boxToView(box));
  applyView(animate);
}
function focusCountry(id) {
  const b = map.bounds[id]; if (!b) return;
  const w = b[1][0] - b[0][0], h = b[1][1] - b[0][1];
  const cx = (b[0][0] + b[1][0]) / 2, cy = (b[0][1] + b[1][1]) / 2;
  const half = Math.max(w, h * 1.4, 24) * 1.2;   // don't zoom in too far
  const v = fitPoints([[cx - half, cy - half / 1.8], [cx + half, cy + half / 1.8]], 1);
  // only zoom in if the target is small in the current view
  if (v.k > map.k) { Object.assign(map, v); applyView(true); }
}

function svgPoint(cx, cy) {
  const m = map.svg.getScreenCTM().inverse();
  return { x: m.a * cx + m.e, y: m.d * cy + m.f, s: m.a };
}
function zoomAt(px, py, factor, animate = false) {
  const k2 = Math.min(80, Math.max(0.8, map.k * factor)), f = k2 / map.k;
  map.x = px - (px - map.x) * f; map.y = py - (py - map.y) * f; map.k = k2;
  applyView(animate);
}

function bindMapInput() {
  const svg = map.svg;
  const ptrs = new Map();
  let moved = false, startPt = null, pinch = null;

  svg.addEventListener('wheel', e => {
    e.preventDefault();
    const p = svgPoint(e.clientX, e.clientY);
    zoomAt(p.x, p.y, Math.exp(-e.deltaY * 0.0018));
  }, { passive: false });

  svg.addEventListener('pointerdown', e => {
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 1) { moved = false; startPt = { x: e.clientX, y: e.clientY }; }
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); moved = true; }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  function onMove(e) {
    const prev = ptrs.get(e.pointerId); if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    if (ptrs.size === 1) {
      if (!moved && Math.hypot(cur.x - startPt.x, cur.y - startPt.y) > 5) { moved = true; svg.classList.add('dragging'); }
      if (moved) { const s = svgPoint(0, 0).s; map.x += (cur.x - prev.x) * s; map.y += (cur.y - prev.y) * s; applyView(); }
    } else if (ptrs.size === 2 && pinch) {
      ptrs.set(e.pointerId, cur);
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
      const p = svgPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
      zoomAt(p.x, p.y, d / pinch); pinch = d;
    }
    ptrs.set(e.pointerId, cur);
  }
  function onUp(e) {
    ptrs.delete(e.pointerId); pinch = null; svg.classList.remove('dragging');
    if (!ptrs.size) {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setTimeout(() => { moved = false; }, 0);
    }
  }
  svg.addEventListener('click', e => {
    if (moved || !map.interactive) return;
    const t = e.target.closest('[data-id]');
    if (t && map.onPick && !t.classList.contains('out')) map.onPick(t.dataset.id);
  });

  const centre = () => svgPoint(svg.getBoundingClientRect().left + svg.clientWidth / 2, svg.getBoundingClientRect().top + svg.clientHeight / 2);
  $('#zIn').onclick = () => { const p = centre(); zoomAt(p.x, p.y, 1.6, true); };
  $('#zOut').onclick = () => { const p = centre(); zoomAt(p.x, p.y, 1 / 1.6, true); };
  $('#zReset').onclick = () => setRegionView(map.region, true);
}

/* Markers on the map */
const mark = (id, cls) => { (map.paths[id] || []).forEach(p => p.classList.add(cls)); map.dots[id]?.classList.add(cls); };
const svgAll = sel => map.svg ? [...map.svg.querySelectorAll(sel)] : [];
function resetMarks() {
  svgAll('.c, .dot').forEach(n => n.classList.remove('ok', 'bad', 'focus', 'pulse'));
}
function applyRegionFilter(regions) {
  map.region = regions;
  COUNTRIES.forEach(c => {
    const out = !regions.includes(c.region);
    (map.paths[c.id] || []).forEach(p => p.classList.toggle('out', out));
    map.dots[c.id]?.classList.toggle('out', out);
  });
}

let toastTimer;
function toast(msg, ms = 1800) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* =====================================================================
   Game
   ===================================================================== */
let G = null; // current game state

const needWeight = (id, kind) => {
  const s = stat(id, kind);
  // last answer wrong > in progress > never asked > learned
  return !s || !(s.ok + s.bad) ? 1.5 : s.streak >= LEARNED_AT ? 0.3 : s.streak === 0 ? 3 : 2;
};
// Does the country (in this learning area) belong to the selected question categories?
function qualifies(c, kind, f) {
  const s = stat(c.id, kind), asked = s && (s.ok + s.bad) > 0;
  return !asked ? f.fresh : s.streak >= LEARNED_AT ? f.learned : s.streak === 0 ? f.wrong : f.partial;
}

// Practice mode ("Üben"): only entries whose last answer was wrong, regardless of the selected regions, modes and filters.
const WRONG_ONLY = { learned: false, partial: false, wrong: true, fresh: false };
// Repeat mode ("Wiederholen"): only entries that are already learned, regardless of the selected regions, modes and filters.
const LEARNED_ONLY = { learned: true, partial: false, wrong: false, fresh: false };
// During practice an entry stays in the round until it is learned (3 correct answers in a row).
const PRACTICE_OPEN = { learned: false, partial: true, wrong: true, fresh: true };
/**
 * All questions possible for a set of game modes (question types): one per (country, learning area) pair that matches the filter.
 * With several modes a country with open capital and flag therefore yields two questions.
 * Returns [{ c: country, kind: learning area, type: question type }].
 */
function questionPairs(modes, f, regions = settings.regions) {
  const out = [];
  for (const c of COUNTRIES) {
    if (!regions.includes(c.region)) continue;
    const seen = new Set();
    for (const t of modes) {
      const kind = KIND_OF[t];
      if (seen.has(kind)) continue;                                              // one question type per learning area
      if (MAP_TYPES.has(t) && map.ready && !map.paths[c.id]) continue;           // no map questions for countries without a map shape (Tuvalu)
      if (!qualifies(c, kind, f)) continue;
      seen.add(kind);
      out.push({ c, kind, type: t });
    }
  }
  return out;
}

// Weighted random order (higher need = earlier). While building the order, the same country is not placed twice in a row if avoidable.
function orderPairs(pairs, lastCountryId = null) {
  const rest = pairs.map(p => ({ p, key: Math.pow(Math.random(), 1 / needWeight(p.c.id, p.kind)) }))
    .sort((a, b) => b.key - a.key).map(x => x.p);
  const out = [];
  while (rest.length) {
    const i = rest.findIndex(p => p.c.id !== (out.at(-1)?.c.id ?? lastCountryId));
    out.push(rest.splice(i > -1 ? i : 0, 1)[0]);
  }
  return out;
}

const buildItems = (pairs, lastCountryId = null) => orderPairs(pairs, lastCountryId).map(p => ({ type: p.type, c: p.c }));

/**
 * Starts a round: 'play' (selected regions, modes and filter), 'practice' ("Üben": only wrongly answered entries) or
 * 'repeat' ("Wiederholen": every learned entry once). Practice and repeat use all regions and all three learning areas;
 * the saved region/mode/filter settings are left untouched.
 */
async function startGame(round = 'play') {
  try { await initMap(); }
  catch { toast('Die Karte konnte nicht geladen werden. Bitte versuche es später erneut.', 6000); return; }
  const modes = round === 'play' ? settings.modes.slice() : ALL_MODES.slice();
  const f = round === 'practice' ? WRONG_ONLY : round === 'repeat' ? LEARNED_ONLY : settings.filter;
  const regions = round === 'play' ? settings.regions : REGION_KEYS;

  const pairs = questionPairs(modes, f, regions);
  if (!pairs.length) {
    const reason = round === 'practice' ? 'Keine Fehler zum Üben – gut gemacht!' : round === 'repeat' ? 'Noch nichts erlernt, das sich wiederholen lässt.' : '';
    if (!$('#home').classList.contains('active')) { renderHome(); show('home'); }   // e.g. "Nochmal" on the result screen
    if (reason) toast(reason);
    return;
  }
  const items = buildItems(pairs);
  G = { round, modes, regions: regions.slice(), items, i: 0, score: 0, done: 0, wrong: [], locked: false,
        log: [], learned: 0, exhausted: false, start: Date.now(), points: 0, extraDelta: 0,
        practiceSet: round === 'practice' ? new Set(pairs.map(p => `${p.c.id}|${p.kind}`)) : null };   // practice: the entries that were wrong at the start

  applyRegionFilter(regions);
  renderToggles();
  show('game');
  nextQuestion();
}

// Filter changed during a round: rebuild the remaining open questions
function refilter() {
  if (G.round !== 'play') return;                                // practice and repeat rounds have fixed filters
  const keep = G.i + (G.locked ? 0 : 1);                         // the current (still open) question stays
  const head = G.items.slice(0, keep);
  const used = new Set(head.map(it => `${it.c.id}|${KIND_OF[it.type]}`));
  const f = settings.filter;
  const pairs = questionPairs(G.modes, f, G.regions).filter(p => !used.has(`${p.c.id}|${p.kind}`));
  G.items = head.concat(buildItems(pairs));
  updateTop();
  if (!questionPairs(G.modes, f, G.regions).length) toast('Keine weiteren passenden Fragen – die Runde endet nach dieser Frage');
}

/**
 * Rounds are endless: when the current pass is used up, a new pass is built from the current learning state,
 * region and filter. Returns false (and marks the round as exhausted) when no question qualifies any more.
 */
function nextPass() {
  if (G.round === 'repeat') { G.exhausted = true; return false; }   // repeat asks every learned entry exactly once (snapshot taken at the start)
  // Practice keeps asking exactly the entries that were wrong at the start, until each of them is learned.
  const pairs = G.round === 'practice'
    ? questionPairs(G.modes, PRACTICE_OPEN, G.regions).filter(p => G.practiceSet.has(`${p.c.id}|${p.kind}`))
    : questionPairs(G.modes, settings.filter, G.regions);
  if (!pairs.length) { G.exhausted = true; return false; }
  G.items = buildItems(pairs, G.items.at(-1)?.c.id ?? null);
  G.i = 0;
  return true;
}

// Record an answer: learning state (server) + log of this round
function rec(id, kind, ok) {
  const delta = record(id, kind, ok) + G.extraDelta;   // incl. deduction for additionally reset entries
  G.extraDelta = 0;
  const learned = ok && stat(id, kind).streak === LEARNED_AT;
  G.log.push({ id, kind, ok });
  G.points += delta;
  if (learned) G.learned++;
  celebrate(ok, delta, learned);
}

function updateTop() {
  $('#qNum').textContent = G.done + 1;                                   // number of the current question in this round
  $('#scoreVal').textContent = G.score;
}

function nextQuestion() {
  if (G.i >= G.items.length && !nextPass()) return finish();
  const q = G.items[G.i];
  G.q = q; G.locked = false;
  map.interactive = false; map.onPick = null;
  resetMarks();
  $('#feedback').hidden = true; $('#feedback').className = 'feedback';
  $('#nextBtn').hidden = true;
  $('#options').innerHTML = '';
  $('#qFlag').hidden = true; $('#qMain').textContent = '';
  updateTop();

  const c = q.c;
  $('#question').classList.toggle('mapq', MAP_TYPES.has(q.type));   // map questions: compact question bar above the map on narrow screens
  setRegionView(G.regions, false);

  switch (q.type) {
    case 'map-name':
      $('#qLabel').textContent = 'Klicke auf der Karte auf …';
      $('#qMain').textContent = c.name; break;
    case 'map-flag':
      $('#qLabel').textContent = 'Klicke das Land mit dieser Flagge an';
      showFlag(c); break;
    case 'mc-capital':
      $('#qLabel').textContent = 'Wie heißt die Hauptstadt von …';
      $('#qMain').textContent = c.name; mark(c.id, 'focus');
      askCapital(c); break;
  }
  if (MAP_TYPES.has(q.type)) { map.interactive = true; map.onPick = id => onMapPick(id); }
}

function showFlag(c) {
  $('#qFlag').hidden = false;
  const img = $('#qFlag img'); img.src = flagUrl(c); img.alt = 'Flagge – Land gesucht';
}

/* ---------- Map questions ---------- */
function onMapPick(id) {
  if (G.locked) return;
  const c = G.q.c;
  if (id === c.id) {
    mark(id, 'ok');
    return answered(true, `Richtig! ${c.name}`, c, true);
  }
  // wrong click = mistake: reveal the correct country
  G.locked = true; map.interactive = false;
  const picked = BY_ID[id];
  mark(id, 'bad');
  mark(c.id, 'ok'); mark(c.id, 'pulse'); focusCountry(c.id);
  let msg = `Falsch – das war ${picked.name}`;
  // Mix-up with a country that was already answered correctly (1×, 2× or learned): should have been known → reset it
  // (in the same learning area as the question: name → 'land', flag → 'flagge')
  const kind = KIND_OF[G.q.type];
  const prev = stat(picked.id, kind)?.streak || 0;
  if (prev > 0) {
    G.extraDelta = record(picked.id, kind, false);
    G.log.push({ id: picked.id, kind, ok: false });
    msg += prev >= LEARNED_AT ? ` – ${picked.name} gilt nicht mehr als erlernt` : ` – ${picked.name} wird zurückgesetzt`;
  }
  answered(false, msg, c, false);
}

/* ---------- Capital input (text field + suggestion list) ---------- */
const normTxt = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(/[^a-z0-9]/g, '');
const CAPITALS = [...new Set(COUNTRIES.map(c => c.capital))].sort((a, b) => a.localeCompare(b, 'de'));
const CAP_OWNERS = new Map();
COUNTRIES.forEach(c => { const k = normTxt(c.capital); CAP_OWNERS.set(k, [...(CAP_OWNERS.get(k) || []), c]); });
const CAP_ALIASES = { cn: ['Beijing'], ua: ['Kyiv', 'Kiev'], in: ['New Delhi', 'Delhi'], mn: ['Ulan Bator'], us: ['Washington', 'Washington DC'], bo: ['La Paz'] };
function isCapitalCorrect(text, c) {
  const n = normTxt(text); if (!n) return false;
  return [c.capital, c.capital.split(',')[0], ...(CAP_ALIASES[c.id] || [])].some(x => normTxt(x) === n);
}

function askCapital(c) {
  const box = $('#options'); box.innerHTML = '';
  const wrap = el('div', 'capbox');
  const input = el('input'); input.type = 'text'; input.id = 'capInput'; input.placeholder = 'Hauptstadt eingeben …';
  input.autocomplete = 'off'; input.spellcheck = false; input.autocapitalize = 'words';
  input.setAttribute('role', 'combobox'); input.setAttribute('aria-expanded', 'false'); input.setAttribute('aria-controls', 'capList');
  const list = el('ul', 'caplist'); list.id = 'capList'; list.setAttribute('role', 'listbox'); list.hidden = true;
  wrap.append(input, list);
  const actions = el('div', 'cap-actions');
  const check = el('button', 'btn primary', 'Prüfen'); check.type = 'button';
  const skip = el('button', 'btn', 'Überspringen <span class="kbd-combo"><kbd>⇧</kbd><span>+</span><kbd>↵</kbd></span>'); skip.type = 'button';
  actions.append(check, skip);
  box.append(wrap, actions);

  let shown = [], activeIdx = -1;
  const matches = () => {
    const q = normTxt(input.value);
    if (!q) return CAPITALS;                                            // empty: full list (scrollable)
    const starts = CAPITALS.filter(x => normTxt(x).startsWith(q)).sort((x, y) => (normTxt(y) === q) - (normTxt(x) === q)),   // exact match first
      has = CAPITALS.filter(x => !normTxt(x).startsWith(q) && normTxt(x).includes(q));
    return starts.concat(has).slice(0, 8);
  };
  const render = (open = true) => {
    shown = matches();
    list.innerHTML = '';
    shown.forEach((name, i) => {
      const li = el('li', i === activeIdx ? 'active' : '', esc(name)); li.setAttribute('role', 'option');
      li.onmousedown = e => { e.preventDefault(); submit(name); };       // mousedown: the input keeps focus
      list.appendChild(li);
    });
    const vis = open && shown.length && !G.locked;
    list.hidden = !vis; input.setAttribute('aria-expanded', String(!!vis));
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  };

  function submit(text, skipped = false) {
    if (G.locked) return;
    const ok = !skipped && isCapitalCorrect(text, c);
    G.locked = true; input.disabled = check.disabled = skip.disabled = true; list.hidden = true;
    mark(c.id, ok ? 'ok' : 'bad');
    let msg;
    if (ok) msg = `Richtig! ${c.capital}`;
    else if (skipped) msg = 'Übersprungen';
    else {
      const owner = (CAP_OWNERS.get(normTxt(text)) || [])[0];
      msg = owner ? `Falsch – ${owner.capital} ist die Hauptstadt von ${owner.name}` : `Falsch – „${text.trim()}“`;
    }
    answered(ok, msg, c, false);
  }
  // Enter/Check: the suggestion selected with the arrow keys, otherwise the best match (the top one, preselected), otherwise the raw text
  const resolve = () => {
    if (activeIdx >= 0 && shown[activeIdx]) return shown[activeIdx];
    const m = matches(); return input.value.trim() && m.length ? m[0] : input.value;
  };

  input.addEventListener('input', () => { activeIdx = input.value.trim() ? 0 : -1; render(); });   // the top match is preselected
  input.addEventListener('focus', () => render());
  input.addEventListener('blur', () => { list.hidden = true; });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!shown.length) return;                                         // nothing to navigate (the focus/input renders keep `shown` current)
      activeIdx =(activeIdx + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length; render();
    } else if (e.key === 'Enter') {
      e.preventDefault();                                                // prevents the same key press from triggering the "Next" button
      e.shiftKey ? submit('', true) : submit(resolve());
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (!list.hidden) list.hidden = true; else finish();               // first close the list, then interrupt the round
    }
  });
  check.onclick = () => submit(resolve());
  skip.onclick = () => submit('', true);
  requestAnimationFrame(() => input.focus());
}

/* ---------- Shared answer evaluation ---------- */
async function answered(ok, msg, c, autoAdvance) {
  G.locked = true; map.interactive = false;
  rec(c.id, KIND_OF[G.q.type], ok);
  if (ok) G.score++; else G.wrong.push(c.id);
  G.done++; G.i++;
  $('#scoreVal').textContent = G.score;

  const f = $('#feedback'); f.hidden = false; f.className = 'feedback ' + (ok ? 'ok' : 'bad');
  f.innerHTML = `${ok ? '✓ ' : '✗ '}${esc(msg)}<small>${ok ? '' : 'Richtig: '}${esc(c.name)} · Hauptstadt: ${esc(c.capital)}</small>`;

  if (ok) { const g = G; await sleep(autoAdvance ? 750 : 900); if (G === g && $('#game').classList.contains('active')) nextQuestion(); return; }
  const n = $('#nextBtn'); n.hidden = false; n.focus({ preventScroll: true });
}

$('#nextBtn').onclick = () => { if (G && G.locked && !$('#nextBtn').hidden) nextQuestion(); };

/* ---------- End of round / statistics ---------- */
const fmtTime = ms => { const s = Math.round(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} min` : `${s} s`; };
function finish() {
  flush();
  const g = G, n = g.log.length;
  if (!n) { renderHome(); show('home'); return; }       // nothing answered → no statistics
  const right = g.log.filter(x => x.ok).length, wrong = n - right, pct = Math.round(right / n * 100);
  const completed = g.exhausted;                                // no question left for the current filter
  show('result');
  $('#resPct').textContent = pct + ' %';
  requestAnimationFrame(() => $('#ring').style.setProperty('--p', pct));
  $('#resTitle').textContent = completed ? 'Runde abgeschlossen' : 'Runde beendet';
  const roundLabel = g.round === 'practice' ? 'Üben' : g.round === 'repeat' ? 'Wiederholen' : MODES.filter(m => g.modes.includes(m.id)).map(m => m.title).join(' · ');
  const doneNote = g.round === 'practice' ? ' · alles erlernt' : g.round === 'repeat' ? ' · alles wiederholt' : ' · alle Fragen durch';
  $('#resSub').textContent = `${roundLabel} · ${regionsLabel(g.regions)}${completed ? doneNote : ''}`;
  const pts = (g.points > 0 ? '+' : g.points < 0 ? '−' : '') + Math.abs(g.points);
  const tiles = [
    ['Beantwortet', n], ['Richtig', right, 'ok'], ['Falsch', wrong, wrong ? 'bad' : ''], ['Neu erlernt', g.learned, g.learned ? 'ok' : ''],
    ['Punkte', pts, g.points > 0 ? 'ok' : g.points < 0 ? 'bad' : ''], ['Dauer', fmtTime(Date.now() - g.start)],
  ];
  $('#resTiles').innerHTML = tiles.map(([l, v, c]) => `<div class="tile ${c || ''}"><b>${v}</b><span>${l}</span></div>`).join('');
  $('#resKinds').innerHTML = '<tr><th>Bereich</th><th>Richtig</th><th>Falsch</th><th>Quote</th></tr>' + KINDS.map(k => {
    const l = g.log.filter(x => x.kind === k.key); if (!l.length) return '';
    const r = l.filter(x => x.ok).length;
    return `<tr><td>${k.label}</td><td class="ok">${r}</td><td class="bad">${l.length - r}</td><td>${Math.round(r / l.length * 100)} %</td></tr>`;
  }).join('');
  const box = $('#mistakes'); box.innerHTML = '';
  const wrongIds = [...new Set(g.log.filter(x => !x.ok).map(x => x.id))];
  if (wrongIds.length) {
    box.appendChild(el('h3', '', 'Zum Wiederholen'));
    wrongIds.forEach(id => { const c = BY_ID[id];
      box.appendChild(el('div', 'mrow', `<img src="${flagUrl(c)}" alt=""><b>${esc(c.name)}</b><span>${esc(c.capital)}</span>`)); });
  }
  $('#againBtn').onclick = () => startGame(g.round);
  G = null;
}
$('#startBtn').onclick = () => startGame('play');
$('#practiceBtn').onclick = () => startGame('practice');
$('#repeatBtn').onclick = () => startGame('repeat');
$('#menuBtn').onclick = () => { renderHome(); show('home'); };
$('#quitBtn').onclick = () => { if (G) finish(); };

/* ---------- Keyboard ---------- */
const active = id => $(id).classList.contains('active');
function toggleKey(k) {
  const t = TOGGLES.find(x => x[2].toLowerCase() === k.toLowerCase());
  if (t) toggleFilter(t[0]);
  return !!t;
}
// A mouse/touch click leaves focus on the clicked button, which would then swallow Enter / Shift+Enter (start / practice, next question).
// Keyboard activation (click with detail 0) keeps the focus, so keyboard users stay where they are.
document.addEventListener('click', e => {
  if (e.detail !== 0) e.target.closest?.('.mode, .chip, .toggle')?.blur();
});
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  if (e.target.closest?.('input, textarea, select')) return;
  const k = e.key;
  // Enter/Space on a focused control (button, link, menu, dialog) belongs to that control and must not start a round
  if ((k === 'Enter' || k === ' ') && e.target.closest?.('button, a, summary, dialog, .account-menu')) return;

  if (active('#home')) {
    if (k === 'Enter') { e.preventDefault(); $(e.shiftKey ? '#practiceBtn' : '#startBtn').click(); }   // Enter = start, Shift+Enter = practice (the only home-screen shortcuts)
    return;
  }

  if (active('#result')) {
    if (k === 'Enter') { e.preventDefault(); $('#againBtn').click(); }
    else if (k === 'Escape') $('#menuBtn').click();
    return;
  }

  if (!active('#game') || !G) return;
  if (k === 'Escape') { e.preventDefault(); finish(); return; }                            // interrupt the round
  if ((k === 'Enter' || k === ' ') && !$('#nextBtn').hidden) { e.preventDefault(); nextQuestion(); return; }
  toggleKey(k);                                                                             // toggle filters live
});

/* =====================================================================
   Session & code
   The code (12 digits) is both identity and key. It is created lazily on the first write
   (answers or settings) – a visitor who only looks around creates nothing on the server – and kept in localStorage.
   The account menu lets the user copy it or switch to another code (e.g. from a different machine).
   ===================================================================== */
const CODE_KEY = 'meridian-code';          // local only, so the code can be shown, copied and used to re-login
const fmtPin = d => d.replace(/(\d{4})(?=\d)/g, '$1 ');           // blocks of 4: "1234 5678 9012"
const storePin = p => { try { localStorage.setItem(CODE_KEY, p); } catch {} };
const clearPin = () => { try { localStorage.removeItem(CODE_KEY); } catch {} };
const storedPin = () => { try { return localStorage.getItem(CODE_KEY) || ''; } catch { return ''; } };

// Forget everything that belongs to the current account (switch, delete, replacement). Nothing of the previous account may reach the new one.
function resetAccount() {
  gen++;
  clearTimeout(flushTimer); clearTimeout(settingsTimer); settingsDirty = false; settingsLoaded = false;
  pending = []; stats = {}; shownScore = null; pinVisible = false;
}

// Step 1 of (re-)establishing a session: log in with the stored code. Failed results carry `none` (no code stored)
// or `rejected` (the server does not know the code). Concurrent callers share one attempt, so a burst of 401s cannot cause a login loop.
let loginPromise = null, createPromise = null;
const loginStored = () => {
  if (loginPromise) return loginPromise;
  const attempt = (async () => {
    const p = storedPin();
    if (!p) return { ok: false, status: 401, data: {}, none: true };
    const r = await rawApi('POST', '/api/login', { pin: p });
    if (!r.ok && (r.status === 401 || r.status === 400)) r.rejected = true;
    return r;                                                          // other errors (network, 429, 5xx): keep the code, retry later
  })();
  loginPromise = attempt;                                              // assign first, reset after settling (the async body may finish synchronously)
  attempt.finally(() => { if (loginPromise === attempt) loginPromise = null; });
  return attempt;
};
// Step 2: without a usable code, create an account (only for writes; reads pass create: false).
async function ensureSession({ create = true } = {}) {
  const s = await loginStored();
  if (s.ok || !(s.rejected || s.none) || !create) return s;
  return createPromise ||= (async () => {
    try {
      const r = await rawApi('POST', '/api/pin/new', {});
      if (r.ok) {
        if (s.rejected) {                                              // the account is gone: start from scratch, tell the user
          resetAccount(); renderProgress();
          sessionNote('Dein bisheriger Code war nicht mehr gültig, es wurde ein neuer Spielstand angelegt.', false);
        }
        storePin(r.data.pin); showCode(pinVisible);
        settingsLoaded = true;                                         // a brand-new account has no settings that could be overwritten
        if (s.rejected) saveSettings();                                // keep the local settings in the new account
      }
      return r;
    } finally { createPromise = null; }
  })();
}

// Small non-blocking note; with retry = true it offers a manual retry and retries once automatically after a while (no tight loop),
// otherwise it is purely informational and disappears by itself.
let sessionRetryTimer;
// loadSession should never reject; if something unexpected breaks it, say so instead of leaving an unhandled rejection
const reloadSession = () => loadSession().catch(() => sessionNote('Der Spielstand konnte nicht geladen werden.'));
function sessionNote(msg, retry = true) {
  clearTimeout(sessionRetryTimer);
  $('#sessionNote').hidden = !msg;
  if (!msg) return;
  $('#sessionNoteText').textContent = msg;
  $('#sessionRetry').hidden = !retry;
  sessionRetryTimer = setTimeout(retry ? reloadSession : () => sessionNote(''), retry ? 20000 : 15000);
}
$('#sessionRetry').onclick = reloadSession;

// Account menu (avatar): one code field – the own code (masked, eye to reveal, copy) or the entry of another code – plus delete
const EYE_SVG = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const EYE = EYE_SVG('<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>');
const EYE_OFF = EYE_SVG('<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><path d="M4 4l16 16"/>');
const codeInput = $('#codeInput'), codeEye = $('#codeEye'), codeCopy = $('#codeCopy');
const checkDialog = $('#checkDialog'), switchDialog = $('#switchDialog');
const digitsOf = s => s.replace(/\D/g, '').slice(0, 12);
let pinVisible = false;
let editing = false;                      // the field holds user input instead of the own code
let refocus = false;                      // the field is being focused by code (after a check), not by the user
let checkSeq = 0;                         // identifies the running check; bumping it cancels it
let checking = false;                     // loading layer or confirmation is open: the field must keep its value
let keepField = false;                    // the confirmation was closed by the switch itself, not cancelled
let pendingCode = '';                     // the code the user is about to switch to

function showCode(visible) {
  const p = storedPin();
  pinVisible = !!p && visible;
  if (!editing) {
    codeInput.type = p && !pinVisible ? 'password' : 'text';
    codeInput.value = fmtPin(p);
    codeInput.placeholder = p ? '' : 'Code eingeben';
  }
  codeEye.hidden = !p || editing;
  codeEye.innerHTML = pinVisible ? EYE_OFF : EYE;
  const label = pinVisible ? 'Code ausblenden' : 'Code anzeigen';
  codeEye.setAttribute('aria-pressed', String(pinVisible)); codeEye.setAttribute('aria-label', label); codeEye.title = label;
  codeCopy.hidden = !pinVisible || editing;
  $('#codeHelp').textContent = (p ? 'Gib hier einen anderen Code ein, um dessen Spielstand zu laden.'
    : 'Dein Code wird angelegt, sobald etwas gespeichert wird – mit der ersten Antwort oder Einstellung. Hast du schon einen Code, gib ihn hier ein.');
}
const codeMsg = (note = '', err = '') => { $('#codeNote').textContent = note; $('#codeError').textContent = err; };
function restoreCode() {                  // back to the own code, masked
  checkSeq++; editing = false; codeMsg(); showCode(false);
}
// the Clipboard API needs a secure context; fall back to execCommand otherwise
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const t = el('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(t); t.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  t.remove(); return ok;
}
codeEye.onclick = () => showCode(!pinVisible);
codeCopy.onclick = async () => {
  const label = $('#codeCopyLabel'), ok = !!storedPin() && await copyText(storedPin());
  clearTimeout(codeCopy._t); label.textContent = ok ? 'Kopiert ✓' : 'Nicht kopiert';
  codeCopy._t = setTimeout(() => { label.textContent = 'Kopieren'; }, 1200);
};

// Refocus after a check: caret at the end, no select-all (the next digit must not replace what was typed)
function focusCode() {
  refocus = true;
  try { codeInput.focus(); const n = codeInput.value.length; codeInput.setSelectionRange(n, n); } finally { refocus = false; }
}
codeInput.addEventListener('focus', () => {
  if (refocus) return;
  setTimeout(() => { if (document.activeElement === codeInput) codeInput.select(); });   // click/Tab: typing/pasting replaces the code
});
codeInput.addEventListener('blur', () => {
  if (checking || !document.hasFocus()) return;                            // modal layers and switching windows (to copy a code elsewhere) keep the input
  if (editing) restoreCode(); else codeMsg();
});
codeInput.addEventListener('input', onCodeInput);
function onCodeInput() {                                                   // digits only, groups of 4, visible while editing so typos show
  codeMsg();
  const n = digitsOf(codeInput.value.slice(0, codeInput.selectionStart)).length, d = digitsOf(codeInput.value);
  codeInput.type = 'text'; codeInput.value = fmtPin(d);
  editing = d !== storedPin();
  showCode(!editing || pinVisible);                                        // typing the own code again counts as showing it
  const caret = n + Math.floor(Math.max(n - 1, 0) / 4);                    // keep the caret after the same digit despite the added spaces
  codeInput.setSelectionRange(caret, caret);
  if (d.length === 12) checkCode(d);                                       // the last digit: check right away
}
codeInput.addEventListener('keydown', e => {
  if (e.isComposing) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    const d = digitsOf(codeInput.value);
    if (d.length === 12) checkCode(d); else codeMsg('', 'Ein Code hat 12 Ziffern.');
  } else if (e.key === 'Backspace' && codeInput.selectionStart === codeInput.selectionEnd) {
    const v = codeInput.value, c = codeInput.selectionStart;
    if (c >= 2 && v[c - 1] === ' ') {                                      // "1234 |5678": delete the digit before the group space, not just the space
      e.preventDefault();
      codeInput.value = v.slice(0, c - 2) + v.slice(c);
      codeInput.setSelectionRange(c - 2, c - 2);
      onCodeInput();
    }
  }
});
// a pasted "Code: 1234 5678 9012" is filtered by the input handler; clicks on non-interactive parts must not blur the field
$('#accountMenu').addEventListener('mousedown', e => { if (!e.target.closest('input, button, label')) e.preventDefault(); });

// Does the code exist? Only asks (POST /api/pin/check does not touch the session); the switch happens after the confirmation below.
async function checkCode(d) {
  if (busy || checking) { codeMsg('Bitte einen Moment …'); return; }      // the field stays as it is: Enter tries again
  if (d === storedPin()) { codeMsg('Das ist dein aktueller Code.'); return; }
  checking = true;
  const seq = ++checkSeq, t0 = Date.now();
  let confirming = false;
  try {
    checkDialog.showModal();
    const r = await rawApi('POST', '/api/pin/check', { pin: d });
    await sleep(400 - (Date.now() - t0));                                  // no flicker for fast answers
    if (seq !== checkSeq) return;                                          // cancelled with Esc meanwhile
    // Unsent answers but no code yet: uploading them creates the account right now, so its code exists (and can be copied
    // in the confirmation below) before the switch; otherwise they would silently end up under a code the user never saw.
    if (r.ok && r.data.exists && !storedPin() && pending.length) {
      await sendPending();
      if (seq !== checkSeq) return;
    }
    checkDialog.close();
    if (r.ok && r.data.exists) {
      pendingCode = d; keepField = false;
      $('#switchTarget').textContent = fmtPin(d); $('#switchCopy').textContent = 'Aktuellen Code kopieren'; $('#switchCopy').hidden = !storedPin();
      switchDialog.showModal();                                            // `checking` stays set until it is closed
      confirming = true;
      return;
    }
    codeMsg('', r.ok ? 'Unbekannter Code.' : r.data.error || 'Fehler');
  } catch {
    if (seq === checkSeq) codeMsg('', 'Der Code konnte nicht geprüft werden.');
  } finally {
    if (!confirming && seq === checkSeq) { checking = false; if (checkDialog.open) checkDialog.close(); focusCode(); }
  }
}
checkDialog.addEventListener('cancel', e => { e.preventDefault(); checkSeq++; checking = false; checkDialog.close(); focusCode(); });
for (const dlg of [checkDialog, switchDialog]) dlg.addEventListener('keydown', e => { if (e.key === 'Escape' || e.key === 'Enter') e.stopPropagation(); });   // Esc closes only the dialog, Enter must not start a round

function accountMenu(open) {
  $('#accountMenu').hidden = !open; $('#accountBtn').setAttribute('aria-expanded', String(open));
  if (open) { showCode(pinVisible); (matchMedia('(hover: hover)').matches ? codeInput : $('#accountMenu')).focus(); }   // no on-screen keyboard on touch devices
  else { restoreCode(); clearTimeout(codeCopy._t); $('#codeCopyLabel').textContent = 'Kopieren'; }
}
$('#accountBtn').onclick = () => accountMenu($('#accountMenu').hidden);
// the dialogs belong to the menu flow; the path is fixed at dispatch, so a click handler that re-renders its own target (eye, copy) can't detach it from the check
document.addEventListener('click', e => { if (!e.composedPath().some(n => n.matches?.('.account, dialog'))) accountMenu(false); });
$('#accountMenu').addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); accountMenu(false); $('#accountBtn').focus(); }   // don't end the round at the same time
  else if (e.key === 'Enter') e.stopPropagation();                                                                    // don't trigger "Start" at the same time
});

// Confirmation: only now this browser switches to the other code
switchDialog.addEventListener('close', () => {
  checking = false;
  if (keepField) { keepField = false; return; }                            // the switch handler took over
  restoreCode(); focusCode();                                       // cancelled: own code again
});
$('#switchCancel').onclick = () => switchDialog.close();
$('#switchCopy').onclick = async () => {
  const b = $('#switchCopy'), ok = await copyText(storedPin());
  clearTimeout(b._t); b.textContent = ok ? 'Kopiert ✓' : 'Nicht kopiert';
  b._t = setTimeout(() => { b.textContent = 'Aktuellen Code kopieren'; }, 1200);
};
$('#switchConfirm').onclick = async () => {
  if (busy) return;
  const d = pendingCode, btn = $('#switchConfirm');
  let err = '';
  btn.disabled = true; busy = true; keepField = true;
  try {
    // Hand everything to the current account first and wait for it: the login below replaces the session cookie.
    // Without a stored code there is no account yet: drop the settings instead of creating a throw-away account for them.
    if (storedPin()) await sendSettings(true); else { settingsDirty = false; clearTimeout(settingsTimer); }
    await sendPending();
    await Promise.all(inflight);                                         // also uploads started earlier (flush timer); failed ones re-queue into `pending`
    if (pending.length) err = 'Dein Fortschritt konnte noch nicht gespeichert werden. Bitte später erneut versuchen.';
    else {
      const r = await rawApi('POST', '/api/login', { pin: d });
      if (!r.ok) err = r.data.error || 'Fehler';
      else { resetAccount(); storePin(d); G = null; settings = defaultSettings(); }
    }
  } catch {
    err = 'Der Wechsel ist fehlgeschlagen. Bitte später erneut versuchen.';
  } finally {
    btn.disabled = false; busy = false; if (pending.length) flush();     // answers recorded meanwhile must not be left without a timer
    switchDialog.close();
  }
  if (err) { codeMsg('', err); focusCode(); return; }             // the typed code stays in the field for another try
  accountMenu(false); $('#accountBtn').focus();
  if (storedPin() === d) await reloadSession();
};

$('#deleteAccountBtn').onclick = async () => {
  accountMenu(false);
  if (busy) return;
  const has = !!storedPin();
  if (!confirm(has ? 'Code und gesamten Spielstand unwiderruflich vom Server löschen? Das kann nicht rückgängig gemacht werden. Danach beginnst du mit einem neuen, leeren Spielstand.'
                   : 'Lokalen Spielstand zurücksetzen? Es ist noch kein Code auf dem Server angelegt.')) return;
  busy = true;
  try {
    if (has) {
      await Promise.all(inflight);                                         // running uploads must not hit the account while it is deleted
      const r = await api('DELETE', '/api/account', {}, { noCreate: true });   // never creates an account just to delete it
      if (!r.ok && !r.gone) { toast(r.data.error || 'Löschen fehlgeschlagen'); return; }   // keep all local state; r.gone = unknown code, nothing to delete
    }
    resetAccount(); clearPin(); G = null; settings = defaultSettings();
  } finally { busy = false; if (pending.length) flush(); }
  await reloadSession();                                                // no code any more → empty state, a new code is created on the next write
};

// Another tab of this browser switched or deleted the code. The session cookie is shared between tabs, so it already belongs to the new
// account: unsent answers of the previous one cannot be posted any more without landing in the new one – they are dropped, then the state is reloaded.
window.addEventListener('storage', e => {
  if (e.key !== null && (e.key !== CODE_KEY || e.newValue === e.oldValue)) return;     // key null = storage cleared
  if (e.key !== null && !e.oldValue && e.newValue) { sendPending().then(reloadSession); return; }   // first code created elsewhere: our unsent answers belong to it
  resetAccount(); G = null; settings = defaultSettings();
  accountMenu(false);
  reloadSession();
});

// Show the loaded (or empty) state. A retry must not pull the user out of a running round.
function enterHome() {
  showCode(pinVisible);
  renderProgress();
  if (!(G && $('#game').classList.contains('active'))) { renderHome(); show('home'); }
}

async function loadSession() {
  clearTimeout(sessionRetryTimer);
  if (!storedPin()) { sessionNote(''); settingsLoaded = true; return enterHome(); }   // anonymous visitor: nothing on the server yet
  const r = await api('GET', '/api/me', null, { noCreate: true });         // api() re-logs in with the stored code on 401
  if (!r.ok && r.gone) {                                                   // the code is unknown (e.g. cleaned up): forget it, a new one is created on the next write
    resetAccount(); clearPin(); settingsLoaded = true;
    sessionNote('Dein bisheriger Code war nicht mehr gültig. Ein neuer Spielstand wird beim nächsten Spielen angelegt.', false);
    return enterHome();
  }
  if (!r.ok) {
    sessionNote(r.status === 429 ? (r.data.error || 'Zu viele Anfragen.') + ' Neuer Versuch in Kürze.'
      : r.status === 0 ? 'Server nicht erreichbar. Dein Fortschritt wird gerade nicht gespeichert.'
      : 'Der Server meldet ein Problem. Dein Fortschritt wird gerade nicht gespeichert.');
    if ($('#progressTop').hidden || (!G && $('#game').classList.contains('active'))) { showCode(pinVisible); renderHome(); show('home'); }   // no dead game screen after a switch/delete; look around meanwhile
    return;
  }
  sessionNote('');
  settingsLoaded = true;
  stats = r.data.stats || {};
  settings = defaultSettings();                                            // an account without saved settings must not inherit the previous one's
  if (r.data.settings) Object.assign(settings, r.data.settings);
  settings.filter = normFilter(settings.filter);
  settings.regions = REGION_KEYS.filter(k => settings.regions.includes(k));
  settings.modes = normModes(settings.modes);
  enterHome();
}

// Expose the height of the global progress bar to the screen layouts (the floating details panel is out of flow and not included).
new ResizeObserver(() => document.documentElement.style.setProperty('--pt', ($('#progressTop').hidden ? 0 : $('#progressTop').offsetHeight) + 'px'))
  .observe($('#progressTop'));

initMap().then(() => { renderProgress(); updateStartCount(); }).catch(() => {});   // counts depend on which countries have a map shape
reloadSession();
})();
