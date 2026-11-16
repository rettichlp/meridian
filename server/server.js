/**
 * Meridian server: static files + JSON API (12-digit code, learning progress) backed by SQLite.
 *
 * - No login screen: the browser creates a code lazily on the first write (POST /api/pin/new)
 *   and re-logs in with it when the session cookie has expired. The code is both identity and key.
 * - No names, e-mail addresses or passwords are stored – only a SHA-256 hash of the
 *   code and the learning progress that belongs to it.
 * - No npm dependencies – Node built-ins only (node:sqlite, node:crypto, node:http).
 *
 * Naming: the user-facing term is "code", but API routes, JSON fields (`pin`), DB columns (`pin_hash`)
 * and helpers use "pin".
 *
 * Configuration is done through environment variables, see README.md.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, process.env.SITE_DIR || '../site');
const DATA_DIR = process.env.DATA_DIR || path.resolve(HERE, '../data');
const PORT = Number(process.env.PORT || 8080);
// PROD=true means running behind exactly one TLS-terminating reverse proxy
// (Secure cookie + client IP from the last X-Forwarded-For entry).
const PROD = process.env.PROD === 'true';
const SESSION_DAYS = 30;
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
// Session cookie name
const SESSION_COOKIE = 'session';

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'database.db'));
// Codes and session tokens are stored as a plain, unsalted SHA-256 hash. A numeric code has only 10^12 combinations,
// so anyone who obtains the database file can recover codes by offline brute force: the database, its volume and its backups must be kept secret.
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const makePin = () => String(crypto.randomInt(0, 1_000_000_000_000)).padStart(12, '0');

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, pin_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen INTEGER
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stats (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, country TEXT NOT NULL, kind TEXT NOT NULL,
    ok INTEGER NOT NULL DEFAULT 0, bad INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, country, kind)
  );
  CREATE TABLE IF NOT EXISTS settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, json TEXT NOT NULL
  );
`);
const q = {
  userByPin: db.prepare('SELECT id FROM users WHERE pin_hash = ?'),
  addUser: db.prepare('INSERT INTO users (pin_hash, created_at, last_seen) VALUES (?, ?, ?)'),
  delUser: db.prepare('DELETE FROM users WHERE id = ?'),
  delUserStats: db.prepare('DELETE FROM stats WHERE user_id = ?'),
  delUserSettings: db.prepare('DELETE FROM settings WHERE user_id = ?'),
  delUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  touchUser: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),
  staleUsers: db.prepare(`SELECT id FROM users WHERE last_seen < ?2
                          OR (last_seen < ?1 AND NOT EXISTS (SELECT 1 FROM stats WHERE stats.user_id = users.id))`),
  addSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
  capSessions: db.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND token_hash NOT IN
                           (SELECT token_hash FROM sessions WHERE user_id = ?1 ORDER BY expires_at DESC, rowid DESC LIMIT ?2)`),
  session: db.prepare('SELECT u.id, u.last_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'),
  delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  cleanSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  stats: db.prepare('SELECT country, kind, ok, bad, streak FROM stats WHERE user_id = ?'),
  // streak: every wrong answer resets the streak to 0, every correct answer increments it
  addStat: db.prepare(`INSERT INTO stats (user_id, country, kind, ok, bad, streak) VALUES (?, ?, ?, ?, ?, ?)
                       ON CONFLICT(user_id, country, kind) DO UPDATE SET ok = ok + excluded.ok, bad = bad + excluded.bad,
                       streak = CASE WHEN excluded.bad > 0 THEN 0 ELSE streak + excluded.ok END`),
  resetStats: db.prepare('DELETE FROM stats WHERE user_id = ?'),
  settings: db.prepare('SELECT json FROM settings WHERE user_id = ?'),
  setSettings: db.prepare('INSERT INTO settings (user_id, json) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET json = excluded.json'),
};
// Delete a user with everything that belongs to it (explicitly, so nothing is orphaned even if foreign keys were off)
function deleteUser(id) {
  db.exec('BEGIN');
  try {
    q.delUserStats.run(id); q.delUserSettings.run(id); q.delUserSessions.run(id); q.delUser.run(id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
// Cleanup policy: accounts without any progress are dropped after 30 days without activity, all others after 12 months.
const EMPTY_TTL = 30 * DAY, IDLE_TTL = 365 * DAY;
function cleanup() {
  const now = Date.now();
  q.cleanSessions.run(now);
  for (const u of q.staleUsers.all(now - EMPTY_TTL, now - IDLE_TTL)) deleteUser(u.id);
}
const safeCleanup = () => { try { cleanup(); } catch (e) { console.error('[cleanup] failed:', e.message); } };   // e.g. SQLITE_BUSY must not kill the process
safeCleanup();
setInterval(safeCleanup, HOUR).unref();

/* ---------- Helpers ---------- */
// HSTS is deliberately not sent here: it belongs on the TLS-terminating reverse proxy (see README).
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()',
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
const send = (res, code, body, headers = {}) => {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    ...SECURITY_HEADERS, ...headers });
  res.end(data);
};
// Only plain JSON objects are accepted; 'too large' → 413, 'bad json' → 400 (see the error handler below)
const readJson = req => new Promise((resolve, reject) => {
  let size = 0, failed = false; const chunks = [];
  req.on('data', c => {
    if (failed) return;                                   // keep draining so the error response can still be sent
    size += c.length;
    if (size > 100_000) { failed = true; reject(new Error('too large')); } else chunks.push(c);
  });
  req.on('end', () => {
    if (failed) return;
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a plain object');
      resolve(v);
    } catch { reject(new Error('bad json')); }
  });
  req.on('error', reject);
});
// Cookie header: "a=1; b=2" – each pair is split on the FIRST "=" only (values may contain "=")
const cookie = (name, req) => {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
};
const sessionCookie = (value, maxAge) =>
  `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${PROD ? '; Secure' : ''}`;
// Authenticated requests refresh last_seen at most once per day (cheap, feeds the account cleanup)
const currentUser = req => {
  const t = cookie(SESSION_COOKIE, req), u = t ? q.session.get(sha(t), Date.now()) : null;
  if (u && Date.now() - (u.last_seen || 0) > DAY) q.touchUser.run(Date.now(), u.id);
  return u;
};

/* In-memory rate limits (no IP addresses are written to disk): one counter per bucket + IP within a time window */
// Rate-limit key: IPv4-mapped IPv6 → the IPv4; other IPv6 addresses → their /64 prefix (one subscriber usually owns a whole /64)
function ipKey(ip) {
  ip = String(ip || '').split('%')[0].toLowerCase();
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (m) return m[1];
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::'), h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return groups.slice(0, 4).map(g => g.padStart(4, '0')).join(':') + '::/64';
}
// Behind a proxy the LAST X-Forwarded-For entry is used – the one the proxy appended (earlier entries are client-controlled).
// It must be a valid IP address (which also bounds the key length); anything else falls back to the socket address.
function clientIp(req) {
  let ip = req.socket.remoteAddress;
  if (PROD) {
    const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (last.length <= 45 && net.isIP(last)) ip = last;
  }
  return ipKey(ip);
}
// Fixed windows per key. The Map is kept in recency order (re-inserted on every hit), so eviction drops the least recently used bucket.
const hits = new Map();
const hitCount = (key, windowMs) => { const h = hits.get(key); return h && Date.now() - h.t < windowMs ? h.n : 0; };
const MAX_BUCKETS = 100_000;                                 // memory bound: rotating (IPv6) keys cannot grow the map without limit
const addHit = (key, windowMs) => {
  const h = hits.get(key), live = h && Date.now() - h.t < windowMs;
  hits.delete(key);
  hits.set(key, { n: (live ? h.n : 0) + 1, t: live ? h.t : Date.now() });
  for (const k of hits.keys()) { if (hits.size <= MAX_BUCKETS) break; hits.delete(k); }   // least recently used first
};
setInterval(() => { for (const [k, h] of hits) if (Date.now() - h.t > HOUR) hits.delete(k); }, 10 * MINUTE).unref();
// Per IP: failed logins, successful logins, and new accounts. NEW_PINS stays at 30/h: generous for shared networks
// (school, office), but a single address cannot flood the database with accounts.
const LOGIN_FAILS = { max: 30, windowMs: 10 * MINUTE }, LOGIN_OKS = { max: 120, windowMs: 10 * MINUTE }, NEW_PINS = { max: 30, windowMs: HOUR };
// Authenticated writes (POST/PUT/DELETE): per account, and per IP with a higher ceiling because many users may share one address.
const WRITES_USER = { max: 120, windowMs: MINUTE }, WRITES_IP = { max: 600, windowMs: MINUTE };
const MAX_SESSIONS = 10;                                    // per user; the oldest sessions are dropped when a new one starts

function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  q.addSession.run(sha(token), userId, Date.now() + SESSION_DAYS * DAY);
  q.capSessions.run(userId, MAX_SESSIONS);
  q.touchUser.run(Date.now(), userId);
  res.setHeader('Set-Cookie', sessionCookie(token, SESSION_DAYS * DAY / 1000));
}
const PIN_FORMAT = /^\d{4}\s?\d{4}\s?\d{4}$/;           // 12 digits, optionally in blocks of 4
const normPin = p => typeof p === 'string' && PIN_FORMAT.test(p.trim()) ? p.replace(/\s/g, '') : '';
const COUNTRY = /^[a-z]{2}$/;
// Learning areas: country (find on map), capital (city), flag. These keys are persisted in the database – do not rename them.
const KINDS = new Set(['land', 'stadt', 'flagge']);
const GAME_MODES = ['map-name', 'mc-capital', 'map-flag'];   // question types selectable on the home screen, canonical order
const JSON_TYPE = /^application\/json\s*(;.*)?$/i;           // exactly application/json, optionally followed by parameters (charset=…)

/* ---------- API ---------- */
async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (req.method !== 'GET' && !JSON_TYPE.test(String(req.headers['content-type'] || '')))
    return send(res, 415, { error: 'JSON erwartet' });

  if (route === 'POST /api/pin/new') {                       // create a new 12-digit code (called lazily by the front-end on the first write)
    const ip = clientIp(req), key = 'new|' + ip;
    if (hitCount(key, NEW_PINS.windowMs) >= NEW_PINS.max) return send(res, 429, { error: 'Zu viele neue Spielstände von dieser Adresse. Bitte später erneut versuchen.' });
    addHit(key, NEW_PINS.windowMs);
    let pin, tries = 0;
    do { pin = makePin(); } while (q.userByPin.get(sha(pin)) && ++tries < 20);
    if (tries >= 20) return send(res, 503, { error: 'Kein freier Code gefunden. Bitte erneut versuchen.' });
    const now = Date.now(), { lastInsertRowid } = q.addUser.run(sha(pin), now, now);
    startSession(res, Number(lastInsertRowid));
    return send(res, 201, { pin });
  }

  // Login and "does this code exist?" are the same oracle and share validation and limits. Returns `{ user }` on a hit,
  // otherwise `{ error: [status, body] }` for the caller to send (400/429, or `missStatus` for an unknown code).
  // A miss counts as a failed attempt.
  async function lookupPin(missStatus) {
    const { pin } = await readJson(req);
    const p = normPin(pin), ip = clientIp(req), key = 'login|' + ip, okKey = 'loginok|' + ip;
    if (p.length !== 12) return { error: [400, { error: 'Der Code hat 12 Ziffern.' }] };
    if (hitCount(key, LOGIN_FAILS.windowMs) >= LOGIN_FAILS.max || hitCount(okKey, LOGIN_OKS.windowMs) >= LOGIN_OKS.max)
      return { error: [429, { error: 'Zu viele Versuche. Bitte in ein paar Minuten erneut probieren.' }] };
    const user = q.userByPin.get(sha(p));
    if (!user) {
      addHit(key, LOGIN_FAILS.windowMs);
      return { error: [missStatus, missStatus === 401 ? { error: 'Unbekannter Code.' } : { exists: false }] };
    }
    addHit(okKey, LOGIN_OKS.windowMs);
    return { user };
  }

  if (route === 'POST /api/login') {
    const { user, error } = await lookupPin(401);
    if (error) return send(res, ...error);
    startSession(res, user.id);
    return send(res, 200, { ok: true });
  }

  if (route === 'POST /api/pin/check') {                     // does this code exist? No session, no cookie, no last_seen update
    const { error } = await lookupPin(200);
    return error ? send(res, ...error) : send(res, 200, { exists: true });
  }

  if (route === 'POST /api/logout') {
    const t = cookie(SESSION_COOKIE, req); if (t) q.delSession.run(sha(t));
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }

  const user = currentUser(req);
  if (!user) return send(res, 401, { error: 'Nicht angemeldet.' });
  if (req.method !== 'GET') {                                // modest write limit, see WRITES_USER / WRITES_IP
    const userKey = 'write|u' + user.id, addrKey = 'write|' + clientIp(req);
    if (hitCount(userKey, WRITES_USER.windowMs) >= WRITES_USER.max || hitCount(addrKey, WRITES_IP.windowMs) >= WRITES_IP.max)
      return send(res, 429, { error: 'Zu viele Anfragen. Bitte kurz warten.' });
    addHit(userKey, WRITES_USER.windowMs); addHit(addrKey, WRITES_IP.windowMs);
  }

  if (route === 'GET /api/me') {
    const stats = {}; for (const r of q.stats.all(user.id)) (stats[r.country] ||= {})[r.kind] = { ok: r.ok, bad: r.bad, streak: r.streak };
    const s = q.settings.get(user.id);
    return send(res, 200, { stats, settings: s ? JSON.parse(s.json) : null });
  }
  if (route === 'POST /api/answers') {            // [{id:'de', kind:'land', ok:true}, …] – increments the counters
    const { answers } = await readJson(req);
    if (!Array.isArray(answers) || answers.length > 500) return send(res, 400, { error: 'ungültig' });
    db.exec('BEGIN');
    try {
      for (const a of answers) {
        // invalid entries are skipped instead of failing the whole batch
        if (typeof a?.id !== 'string' || !COUNTRY.test(a.id) || !KINDS.has(a.kind) || typeof a.ok !== 'boolean') continue;
        q.addStat.run(user.id, a.id, a.kind, a.ok ? 1 : 0, a.ok ? 0 : 1, a.ok ? 1 : 0);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 200, { ok: true });
  }
  if (route === 'DELETE /api/account') {                       // irrevocably delete the code and all progress
    deleteUser(user.id);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (route === 'DELETE /api/stats') { q.resetStats.run(user.id); return send(res, 200, { ok: true }); }
  if (route === 'PUT /api/settings') {
    const b = await readJson(req);
    const regions = Array.isArray(b.regions) ? b.regions.filter(x => typeof x === 'string').map(x => x.slice(0, 20)).slice(0, 10) : [];
    // active game modes (may be empty = none selected); anything but an array falls back to all three
    const modes = Array.isArray(b.modes) ? GAME_MODES.filter(m => b.modes.includes(m)) : GAME_MODES.slice();
    const fv = Number(b.filter?.v);                           // non-finite numbers would serialize to null
    const clean = { regions, filter: { v: Number.isFinite(fv) ? fv : 0, learned: !!b.filter?.learned, partial: !!b.filter?.partial, wrong: !!b.filter?.wrong, fresh: !!b.filter?.fresh }, modes };
    q.setSettings.run(user.id, JSON.stringify(clean));
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'nicht gefunden' });
}

/* ---------- Static files ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml' };
function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed');
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Bad Request'); }   // malformed %-escape
  if (rel.includes('\0')) return send(res, 400, 'Bad Request');                                      // null byte (%00)
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, path.normalize(rel));
  // Defence in depth: `rel` always starts with "/" (so ".." cannot climb out of ROOT) and null bytes are rejected above, so this is practically unreachable
  if (!file.startsWith(ROOT + path.sep)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    // Flags and vendor libraries rarely change: cache for a week, but not `immutable` (their URLs carry no version, so an update must reach users)
    const long = /^\/(resources\/flags|vendor)\//.test(url.pathname);
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size,
      'Cache-Control': long ? 'public, max-age=604800' : 'no-cache', ...SECURITY_HEADERS };
    if (req.method === 'HEAD') { res.writeHead(200, headers); return res.end(); }
    // Headers go out only once the file is open, so an I/O error can still become a clean 500
    const stream = fs.createReadStream(file);
    stream.on('error', () => { if (res.headersSent) res.destroy(); else send(res, 500, 'Internal Server Error'); });
    stream.on('open', () => { res.writeHead(200, headers); stream.pipe(res); });
    res.on('close', () => stream.destroy());              // aborted download: release the file descriptor (no-op after a normal end)
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');   // req.url is only a path + query; the dummy base merely makes it parseable (the host is never used)
    if (url.pathname.startsWith('/api/')) { res.setHeader('Cache-Control', 'no-store'); return await api(req, res, url); }
    serveStatic(req, res, url);
  } catch (e) {
    const bad = e.message === 'bad json', big = e.message === 'too large';
    if (!bad && !big) console.error(e);
    if (big) res.once('finish', () => req.destroy());     // response is flushed: drop the connection instead of draining the rest of the body
    if (!res.headersSent) send(res, bad ? 400 : big ? 413 : 500, { error: bad ? 'Ungültige Anfrage' : big ? 'Anfrage zu groß' : 'Serverfehler' }, big ? { Connection: 'close' } : {});
    else if (big) req.destroy();
  }
});
// Explicit timeouts against slow-header / slow-body clients. keepAliveTimeout must exceed the upstream keep-alive of common reverse
// proxies (nginx: 60 s), otherwise the server may close an idle connection just as the proxy reuses it (sporadic 502s).
server.headersTimeout = 15_000; server.requestTimeout = 30_000; server.keepAliveTimeout = 65_000;
server.listen(PORT, () => console.log(`Meridian listening on :${PORT} (data: ${DATA_DIR}, proxy: ${PROD})`));

// Graceful shutdown (docker stop sends SIGTERM): stop accepting, drop open connections, close the database cleanly
const shutdown = () => {
  server.close(); server.closeAllConnections();
  try { db.close(); } catch (e) { console.error('[shutdown] db.close failed:', e.message); }
  process.exit(0);
};
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
