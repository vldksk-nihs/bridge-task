/**
 * BRIN Task Manager — 서버 (Cloudflare Pages Functions)
 *
 * 하는 일
 *  1) 아이디·비밀번호 로그인 / 로그아웃 / 비밀번호 변경 (계정·세션은 D1)
 *  2) 관리자 계정 관리 (추가 · 임시 비밀번호 발급 · 사용 중지)
 *  3) 구글 시트 중계: 앱이 보내던 Sheets API 요청을 서비스 계정으로 대신 처리
 *     → 팀원은 시트를 직접 공유받을 필요가 없다
 *  4) 시트 쓰기 기록(audit) — 누가 무엇을 고쳤는지
 *
 * 통합 로그인(2026-12-14): AUTH_DB(내수 D1 brin-naesu) 바인딩이 있으면 내수 계정 세션(brin_sso 쿠키)으로 인증.
 *   로그인은 통합 메인(home.brin.co.kr), 계정 관리는 내수(naesu.brin.co.kr)에서 한다. AUTH_DB가 없으면 예전 자체 로그인으로 동작.
 *
 * 필요한 설정 (Cloudflare Pages 프로젝트 brin-task)
 *  - D1 바인딩: DB (Task 전용: 변경 기록), AUTH_DB (brin-naesu: 통합 로그인)
 *  - 비밀 변수: GOOGLE_SA_KEY (서비스 계정 JSON 전체)
 */

const SHEET_ID = '1uvGVbhN6-OaS1EFS231LFHMyq6OTlE1K67nSJetw4Gw';
// 앱이 쓰지 않는 민감한 탭은 서버에서 막는다 (광고 계정 ID/PASS)
const BLOCKED_TABS = ['키워드광고계정'];

const SESSION_DAYS = 30;
const PBKDF2_ITER = 100000;          // Workers 의 PBKDF2 상한
const LOCK_FAILS = 5, LOCK_MIN = 10;  // 5회 실패 → 10분 잠금
const COOKIE = 'brin_sid';

// ── 공용 ────────────────────────────────────────────────
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const now = () => Date.now();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}
const err = (status, message) => json({ error: message }, status);

async function hashPassword(password, saltHex) {
  const salt = saltHex ? unhex(saltHex) : rand(16);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, key, 256);
  return { hash: hex(bits), salt: hex(salt) };
}
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function tempPassword() {
  // 헷갈리는 글자(0/O, 1/l/I) 제외, 10자리
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return [...rand(10)].map((b) => chars[b % chars.length]).join('');
}
function validNewPassword(p) {
  return typeof p === 'string' && p.length >= 8 && p.length <= 72 && /[A-Za-z]/.test(p) && /[0-9]/.test(p);
}

// ── DB 스키마 (최초 요청 때 한 번 만든다) ───────────────────
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      email TEXT,                       -- 예전 구글 로그인 이메일 (기존 팀·권한 판정에 사용)
      team TEXT,
      role TEXT NOT NULL DEFAULT 'member', -- admin | member
      pw_hash TEXT, pw_salt TEXT,
      must_change_pw INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      failed INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      last_login INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()*1000)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      sid_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      user_id INTEGER,
      username TEXT,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT
    )`),
  ]);
  schemaReady = true;
}

async function audit(db, user, action, target, detail) {
  try {
    await db.prepare('INSERT INTO audit (at,user_id,username,action,target,detail) VALUES (?,?,?,?,?,?)')
      .bind(now(), user ? user.id : null, user ? user.username : null, action, target || null,
        detail ? String(detail).slice(0, 2000) : null).run();
  } catch (e) { /* 기록 실패가 본 작업을 막지 않도록 */ }
}

// ── 세션 ────────────────────────────────────────────────
function readCookie(request, name) {
  const c = request.headers.get('Cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
function sessionCookie(sid, maxAgeSec) {
  return `${COOKIE}=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}
async function currentUser(db, request) {
  const sid = readCookie(request, COOKIE);
  if (!sid || !/^[0-9a-f]{64}$/.test(sid)) return null;
  const row = await db.prepare(
    `SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.sid_hash = ? AND s.expires_at > ? AND u.active = 1`
  ).bind(await sha256(sid), now()).first();
  return row || null;
}
function publicUser(u) {
  return { id: u.id, username: u.username, name: u.name, email: u.email || '', team: u.team || '',
    role: u.role, mustChangePw: !!u.must_change_pw };
}

// ── 구글 서비스 계정 토큰 (isolate 단위로 캐시) ───────────────
let gToken = null, gTokenExp = 0;
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlStr = (s) => b64url(enc.encode(s));
async function googleToken(env) {
  if (gToken && now() < gTokenExp - 60000) return gToken;
  if (!env.GOOGLE_SA_KEY) throw new Error('GOOGLE_SA_KEY 비밀 변수가 없습니다');
  let sa;
  try { sa = JSON.parse(env.GOOGLE_SA_KEY); } catch (e) { throw new Error('GOOGLE_SA_KEY 형식 오류(JSON 아님)'); }
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(now() / 1000);
  const head = b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64urlStr(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600,
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claim}`));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${claim}.${b64url(sig)}`,
  });
  const t = await res.json();
  if (!res.ok || !t.access_token) throw new Error('구글 토큰 발급 실패: ' + (t.error_description || t.error || res.status));
  gToken = t.access_token; gTokenExp = now() + (t.expires_in || 3600) * 1000;
  return gToken;
}

// ── 시트 중계 ───────────────────────────────────────────
// 앱은 https://sheets.googleapis.com/v4/spreadsheets/{ID}... 를 /api/sheets/{ID}... 로 보낸다.
function touchesBlockedTab(pathAndQuery) {
  let s = pathAndQuery;
  try { s = decodeURIComponent(pathAndQuery); } catch (e) { /* 그대로 검사 */ }
  return BLOCKED_TABS.some((t) => s.includes(t));
}
async function proxySheets(request, env, user, rest, search) {
  if (!(rest === SHEET_ID || rest.startsWith(SHEET_ID + '/') || rest.startsWith(SHEET_ID + ':') || rest.startsWith(SHEET_ID + '?'))) {
    return err(403, '허용되지 않은 시트입니다');
  }
  const method = request.method.toUpperCase();
  if (!['GET', 'PUT', 'POST'].includes(method)) return err(405, '허용되지 않은 요청');
  const body = method === 'GET' ? undefined : await request.text();
  if (touchesBlockedTab(rest + search) || (body && BLOCKED_TABS.some((t) => body.includes(t)))) {
    return err(403, '접근이 제한된 탭입니다');
  }
  let tk;
  try { tk = await googleToken(env); } catch (e) { return err(502, e.message); }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${rest}${search}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${tk}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body,
  });
  if (method !== 'GET') {
    let target = rest.slice(SHEET_ID.length);
    try { target = decodeURIComponent(target); } catch (e) {}
    await audit(env.DB, user, `sheet:${method}`, target, body);
  }
  return new Response(res.body, {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' },
  });
}

// ── 라우트 ──────────────────────────────────────────────
async function readJson(request) {
  try { return await request.json(); } catch (e) { return {}; }
}

async function handleLogin(request, env) {
  const db = env.DB;
  const { username, password } = await readJson(request);
  const uname = String(username || '').trim().toLowerCase();
  if (!uname || !password) return err(400, '아이디와 비밀번호를 입력하세요');
  const u = await db.prepare('SELECT * FROM users WHERE lower(username) = ?').bind(uname).first();
  const fail = () => err(401, '아이디 또는 비밀번호가 올바르지 않습니다');
  if (!u || !u.active) { await hashPassword(String(password)); return fail(); } // 응답 시간 차이로 계정 유무가 드러나지 않게
  if (u.locked_until > now()) {
    const m = Math.ceil((u.locked_until - now()) / 60000);
    return err(429, `로그인 시도가 너무 많습니다. ${m}분 뒤 다시 시도하세요`);
  }
  if (!u.pw_hash) return err(403, '아직 비밀번호가 발급되지 않은 계정입니다. 관리자에게 요청하세요');
  const { hash } = await hashPassword(String(password), u.pw_salt);
  if (!safeEqual(hash, u.pw_hash)) {
    const failed = u.failed + 1;
    const lock = failed >= LOCK_FAILS ? now() + LOCK_MIN * 60000 : 0;
    await db.prepare('UPDATE users SET failed = ?, locked_until = ? WHERE id = ?').bind(lock ? 0 : failed, lock, u.id).run();
    await audit(db, u, 'login:fail', null, lock ? 'locked' : `fail ${failed}`);
    return fail();
  }
  const sid = hex(rand(32));
  const exp = now() + SESSION_DAYS * 86400000;
  await db.batch([
    db.prepare('INSERT INTO sessions (sid_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').bind(await sha256(sid), u.id, exp, now()),
    db.prepare('UPDATE users SET failed = 0, locked_until = 0, last_login = ? WHERE id = ?').bind(now(), u.id),
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()),
  ]);
  await audit(db, u, 'login', null, null);
  return json({ ok: true, user: publicUser(u) }, 200, { 'Set-Cookie': sessionCookie(sid, SESSION_DAYS * 86400) });
}

async function handleLogout(request, env) {
  const sid = readCookie(request, COOKIE);
  if (sid && /^[0-9a-f]{64}$/.test(sid)) {
    await env.DB.prepare('DELETE FROM sessions WHERE sid_hash = ?').bind(await sha256(sid)).run();
  }
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
}

async function handlePassword(request, env, user) {
  const { current, next } = await readJson(request);
  const { hash } = await hashPassword(String(current || ''), user.pw_salt);
  if (!user.pw_hash || !safeEqual(hash, user.pw_hash)) return err(400, '현재 비밀번호가 올바르지 않습니다');
  if (!validNewPassword(next)) return err(400, '새 비밀번호는 8자 이상, 영문과 숫자를 함께 넣어 주세요');
  if (next === current) return err(400, '지금과 다른 비밀번호로 바꿔 주세요');
  const h = await hashPassword(next);
  const sid = readCookie(request, COOKIE);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET pw_hash = ?, pw_salt = ?, must_change_pw = 0 WHERE id = ?').bind(h.hash, h.salt, user.id),
    // 다른 기기의 세션은 모두 끊는다 (지금 기기는 유지)
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND sid_hash <> ?').bind(user.id, await sha256(sid || '')),
  ]);
  await audit(env.DB, user, 'password:change', null, null);
  return json({ ok: true });
}

async function handleAdmin(request, env, user, parts) {
  if (user.role !== 'admin') return err(403, '관리자만 사용할 수 있습니다');
  const db = env.DB;
  const method = request.method.toUpperCase();
  // GET /api/admin/users
  if (parts.length === 1 && parts[0] === 'users' && method === 'GET') {
    const { results } = await db.prepare(
      `SELECT id, username, name, email, team, role, active, must_change_pw,
              (pw_hash IS NOT NULL) AS has_pw, last_login, locked_until
       FROM users ORDER BY role = 'admin' DESC, team, name`
    ).all();
    return json({ users: results });
  }
  // POST /api/admin/users  { username, name, email, team, role }
  if (parts.length === 1 && parts[0] === 'users' && method === 'POST') {
    const b = await readJson(request);
    const username = String(b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) return err(400, '아이디는 영문 소문자·숫자·._- 3~32자로 정해 주세요');
    if (!String(b.name || '').trim()) return err(400, '이름을 입력하세요');
    const exists = await db.prepare('SELECT id FROM users WHERE lower(username) = ?').bind(username).first();
    if (exists) return err(409, '이미 있는 아이디입니다');
    const tmp = tempPassword(); const h = await hashPassword(tmp);
    await db.prepare(`INSERT INTO users (username,name,email,team,role,pw_hash,pw_salt,must_change_pw,created_at)
                      VALUES (?,?,?,?,?,?,?,1,?)`)
      .bind(username, String(b.name).trim(), String(b.email || '').trim().toLowerCase() || null, String(b.team || '').trim() || null,
        b.role === 'admin' ? 'admin' : 'member', h.hash, h.salt, now()).run();
    await audit(db, user, 'admin:create', username, `${b.name} / ${b.team || ''} / ${b.role || 'member'}`);
    return json({ ok: true, tempPassword: tmp });
  }
  // POST /api/admin/users/:id/reset | /active | /update
  if (parts.length === 3 && parts[0] === 'users' && method === 'POST') {
    const id = parseInt(parts[1], 10);
    const target = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    if (!target) return err(404, '계정을 찾을 수 없습니다');
    if (parts[2] === 'reset') {
      const tmp = tempPassword(); const h = await hashPassword(tmp);
      await db.batch([
        db.prepare('UPDATE users SET pw_hash = ?, pw_salt = ?, must_change_pw = 1, failed = 0, locked_until = 0 WHERE id = ?').bind(h.hash, h.salt, id),
        db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
      ]);
      await audit(db, user, 'admin:reset', target.username, null);
      return json({ ok: true, tempPassword: tmp });
    }
    if (parts[2] === 'active') {
      const { active } = await readJson(request);
      if (target.id === user.id && !active) return err(400, '내 계정은 사용 중지할 수 없습니다');
      await db.batch([
        db.prepare('UPDATE users SET active = ? WHERE id = ?').bind(active ? 1 : 0, id),
        ...(active ? [] : [db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id)]),
      ]);
      await audit(db, user, active ? 'admin:activate' : 'admin:deactivate', target.username, null);
      return json({ ok: true });
    }
    if (parts[2] === 'update') {
      const b = await readJson(request);
      const role = b.role === 'admin' ? 'admin' : 'member';
      if (target.id === user.id && role !== 'admin') return err(400, '내 관리자 권한은 해제할 수 없습니다');
      await db.prepare('UPDATE users SET name = ?, email = ?, team = ?, role = ? WHERE id = ?')
        .bind(String(b.name || target.name).trim(), String(b.email || '').trim().toLowerCase() || null,
          String(b.team || '').trim() || null, role, id).run();
      await audit(db, user, 'admin:update', target.username, `${b.name} / ${b.team || ''} / ${role}`);
      return json({ ok: true });
    }
  }
  // GET /api/admin/audit?limit=
  if (parts.length === 1 && parts[0] === 'audit' && method === 'GET') {
    const limit = Math.min(500, parseInt(new URL(request.url).searchParams.get('limit') || '200', 10) || 200);
    const { results } = await db.prepare('SELECT at, username, action, target, substr(detail,1,300) AS detail FROM audit ORDER BY id DESC LIMIT ?').bind(limit).all();
    return json({ audit: results });
  }
  return err(404, '없는 관리 기능입니다');
}

// ── 통합 로그인(SSO): 내수 D1의 세션·계정 ──────────────────
const SSO_COOKIE = 'brin_sso', SSO_DOMAIN = 'brin.co.kr', SSO_LOGIN = 'https://home.brin.co.kr/';
const SSO_TTL = 7 * 24 * 3600, SSO_RENEW_BELOW = 3 * 24 * 3600;
function ssoCookie(sid, maxAge, host) {
  const dom = host === SSO_DOMAIN || host.endsWith('.' + SSO_DOMAIN) ? `; Domain=${SSO_DOMAIN}` : '';
  return `${SSO_COOKIE}=${sid}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax${dom}`;
}
// 반환: { user } | { user, setCookie } | { denied: '사유' } | null
async function ssoUser(adb, request) {
  const sid = readCookie(request, SSO_COOKIE);
  if (!sid || sid.length > 100) return null;
  const h = await sha256(sid);
  const r = await adb.prepare(`SELECT s.expires_at, u.id, u.username, u.name, u.role, u.team, u.email, u.apps, u.must_change_pw, u.active
    FROM sso_sessions s JOIN users u ON u.id = s.user_id WHERE s.sid_hash = ?`).bind(h).first();
  if (!r || r.active !== 1) return null;
  const left = Date.parse(r.expires_at) - Date.now();
  if (!(left > 0) || r.must_change_pw) return null;
  if (!String(r.apps || '').split(',').includes('task')) return { denied: `${r.name}님 계정은 Task Manager 사용 권한이 없습니다. 관리자에게 요청하세요.` };
  let setCookie = null;
  if (left < SSO_RENEW_BELOW * 1000) {
    await adb.prepare('UPDATE sso_sessions SET expires_at = ? WHERE sid_hash = ?').bind(new Date(Date.now() + SSO_TTL * 1000).toISOString(), h).run();
    setCookie = ssoCookie(sid, SSO_TTL, new URL(request.url).hostname);
  }
  return {
    setCookie,
    user: { id: r.id, username: r.username, name: r.name, email: r.email || '', team: r.team || '',
      role: r.role === 'ADMIN' || r.role === 'CEO' ? 'admin' : 'member', must_change_pw: 0, sso: true,
      apps: String(r.apps || '').split(',').filter(Boolean) },
  };
}
async function ssoLogout(adb, request) {
  const sid = readCookie(request, SSO_COOKIE);
  if (sid) await adb.prepare('DELETE FROM sso_sessions WHERE sid_hash = ?').bind(await sha256(sid)).run();
  return json({ ok: true, login: SSO_LOGIN }, 200, { 'Set-Cookie': ssoCookie('', 0, new URL(request.url).hostname) });
}

// ── 진입점 ──────────────────────────────────────────────
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method.toUpperCase();

  if (!env.DB) return err(500, 'D1 바인딩(DB)이 설정되지 않았습니다');
  try {
    await ensureSchema(env.DB);

    // 다른 사이트에서 로그인된 세션을 이용한 쓰기 요청 차단 (CSRF)
    if (method !== 'GET') {
      const origin = request.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return err(403, '허용되지 않은 출처입니다');
    }

    // 통합 로그인 모드: 계정·비밀번호는 내수에서 관리
    if (env.AUTH_DB) {
      if (path === 'logout' && method === 'POST') return await ssoLogout(env.AUTH_DB, request);
      if (path === 'login' || path === 'password' || path.startsWith('admin/users')) {
        return json({ error: '통합 로그인으로 바뀌었습니다. 계정·비밀번호는 내수(naesu.brin.co.kr)에서 관리합니다', login: SSO_LOGIN }, 410);
      }
      const s = await ssoUser(env.AUTH_DB, request);
      if (!s) return json({ error: '로그인이 필요합니다', login: SSO_LOGIN, sso: true }, 401);
      if (s.denied) return json({ error: s.denied, login: SSO_LOGIN, sso: true, denied: true }, 403);
      const user = s.user;
      let res;
      if (path === 'me' && method === 'GET') res = json({ user: { ...publicUser(user), sso: true } });
      else if (path.startsWith('sheets/')) res = await proxySheets(request, env, user, path.slice('sheets/'.length), url.search);
      else if (path.startsWith('admin/')) res = await handleAdmin(request, env, user, path.slice('admin/'.length).split('/').filter(Boolean));
      else res = err(404, '없는 요청입니다');
      if (s.setCookie) { res = new Response(res.body, res); res.headers.append('Set-Cookie', s.setCookie); }
      return res;
    }

    if (path === 'login' && method === 'POST') return await handleLogin(request, env);
    if (path === 'logout' && method === 'POST') return await handleLogout(request, env);

    const user = await currentUser(env.DB, request);
    if (!user) return err(401, '로그인이 필요합니다');

    if (path === 'me' && method === 'GET') return json({ user: publicUser(user) });
    if (path === 'password' && method === 'POST') return await handlePassword(request, env, user);

    // 비밀번호를 바꾸기 전에는 다른 기능을 쓸 수 없다
    if (user.must_change_pw) return err(403, '먼저 비밀번호를 변경하세요');

    if (path.startsWith('sheets/')) return await proxySheets(request, env, user, path.slice('sheets/'.length), url.search);
    if (path.startsWith('admin/')) return await handleAdmin(request, env, user, path.slice('admin/'.length).split('/').filter(Boolean));

    return err(404, '없는 요청입니다');
  } catch (e) {
    return err(500, '서버 오류: ' + (e && e.message ? e.message : e));
  }
}
