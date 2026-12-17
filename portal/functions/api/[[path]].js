/**
 * BRIN 통합 메인(포털) — 로그인 · 비밀번호 변경 · 로그아웃 · 내 정보
 * 계정·세션 원장은 내수 D1(brin-naesu, 바인딩 AUTH_DB). 내수와 같은 규칙:
 *  - 비밀번호 PBKDF2-SHA256 ('pbkdf2_sha256$<iter>$<hex>', salt hex16), 5회 실패 → 10분 잠금
 *  - 세션 쿠키 brin_sso (Domain=brin.co.kr, 7일), DB에는 SHA-256만
 */
import { getDash, forTeam, hideMargin } from '../_lib/dash.js';

const COOKIE = 'brin_sso', DOMAIN = 'brin.co.kr', TTL = 7 * 24 * 3600;
const MAX_FAILS = 5, LOCK_MIN = 10, ITER = 50000;
const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}
const err = (status, error, extra = {}) => json({ error, ...extra }, status);

async function derive(password, saltBytes, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: iter }, key, 256));
}
async function verifyPassword(password, pwHash, pwSalt) {
  const [alg, iterStr, h] = String(pwHash || '').split('$');
  if (alg !== 'pbkdf2_sha256' || !iterStr || !h || !/^[0-9a-f]+$/i.test(pwSalt || '')) return false;
  const got = await derive(password, unhex(pwSalt), Number(iterStr));
  const want = unhex(h);
  if (got.length !== want.length) return false;
  let d = 0; for (let i = 0; i < got.length; i++) d |= got[i] ^ want[i];
  return d === 0;
}
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { pw_hash: `pbkdf2_sha256$${ITER}$${hex(await derive(password, salt, ITER))}`, pw_salt: hex(salt) };
}

function cookieHeader(sid, maxAge, host) {
  const dom = host === DOMAIN || host.endsWith('.' + DOMAIN) ? `; Domain=${DOMAIN}` : '';
  return `${COOKIE}=${sid}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax${dom}`;
}
function readCookie(request) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)brin_sso=([^;]+)/);
  return m ? m[1] : null;
}
const apps = (s) => String(s || '').split(',').filter(Boolean);
const publicUser = (u) => ({ name: u.name, username: u.username, team: u.team || '', role: u.role, isAdmin: u.role === 'ADMIN' || u.role === 'CEO', apps: apps(u.apps), mustChangePw: u.must_change_pw === 1, lastLogin: u.last_login_at || null });

async function session(db, request) {
  const sid = readCookie(request);
  if (!sid || sid.length > 100) return null;
  const h = await sha256(sid);
  const u = await db.prepare(`SELECT s.expires_at, u.* FROM sso_sessions s JOIN users u ON u.id = s.user_id WHERE s.sid_hash = ?`).bind(h).first();
  if (!u || u.active !== 1 || !(Date.parse(u.expires_at) > Date.now())) return null;
  return { u, h };
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method.toUpperCase();
  const db = env.AUTH_DB;
  if (!db) return err(500, 'AUTH_DB(내수 D1) 바인딩이 설정되지 않았습니다');
  if (method !== 'GET') {
    const o = request.headers.get('origin');
    if (o) { try { if (new URL(o).host !== url.host) return err(403, '허용되지 않은 요청입니다'); } catch { return err(403, '허용되지 않은 요청입니다'); } }
  }
  const body = method === 'POST' ? await request.json().catch(() => ({})) : {};
  try {
    if (path === 'me' && method === 'GET') {
      const s = await session(db, request);
      return s ? json({ user: publicUser(s.u) }) : err(401, '로그인이 필요합니다');
    }

    // 브릿지인사이트 업무진행 현황 — 대표(CEO)·관리자(ADMIN)는 전체, 팀원(TEAM)은 자기 팀만. ?fresh=1 = 지금 값으로 다시 계산
    if (path === 'dash' && method === 'GET') {
      const s = await session(db, request);
      if (!s) return err(401, '로그인이 필요합니다');
      const isMgr = s.u.role === 'CEO' || s.u.role === 'ADMIN';
      const team = (String(s.u.team || '').match(/([123])\s*팀/) || [])[1];
      if (!isMgr && !team) return err(403, '소속 팀이 지정되지 않아 볼 수 없습니다. 관리자에게 팀 지정을 요청하세요');
      const d = await getDash(env, { fresh: url.searchParams.get('fresh') === '1' });
      if (isMgr) return json({ ...d, showMargin: true });
      const mine = forTeam(d, team + '팀');
      return json(Number(s.u.is_lead) === 1 ? { ...mine, showMargin: true } : hideMargin(mine)); // 팀장만 자기 팀 내수
    }

    if (path === 'login' && method === 'POST') {
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!username || !password) return err(400, '아이디와 비밀번호를 입력하세요');
      const u = await db.prepare('SELECT * FROM users WHERE lower(username) = ?').bind(username).first();
      const invalid = () => err(401, '아이디 또는 비밀번호가 올바르지 않습니다');
      if (!u || u.active !== 1) return invalid();
      const now = new Date().toISOString();
      if (u.login_locked_until && u.login_locked_until > now) return err(429, `로그인 ${MAX_FAILS}회 실패로 잠겼습니다. 잠시 후 다시 시도하세요`);
      if (!(await verifyPassword(password, u.pw_hash, u.pw_salt))) {
        const fails = (u.failed_login_count || 0) + 1;
        if (fails >= MAX_FAILS) {
          await db.prepare('UPDATE users SET failed_login_count = 0, login_locked_until = ? WHERE id = ?').bind(new Date(Date.now() + LOCK_MIN * 60000).toISOString(), u.id).run();
          return err(429, `로그인 ${MAX_FAILS}회 실패로 ${LOCK_MIN}분간 잠겼습니다`);
        }
        await db.prepare('UPDATE users SET failed_login_count = ? WHERE id = ?').bind(fails, u.id).run();
        return invalid();
      }
      const sid = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      await db.batch([
        db.prepare("UPDATE users SET failed_login_count = 0, login_locked_until = NULL, last_login_at = datetime('now') WHERE id = ?").bind(u.id),
        db.prepare('DELETE FROM sso_sessions WHERE expires_at < ?').bind(now),
        db.prepare('INSERT INTO sso_sessions (sid_hash, user_id, expires_at, ua) VALUES (?,?,?,?)').bind(await sha256(sid), u.id, new Date(Date.now() + TTL * 1000).toISOString(), (request.headers.get('user-agent') || '').slice(0, 200)),
      ]);
      return json({ user: publicUser(u) }, 200, { 'set-cookie': cookieHeader(sid, TTL, url.hostname) });
    }

    if (path === 'logout' && method === 'POST') {
      const sid = readCookie(request);
      if (sid) await db.prepare('DELETE FROM sso_sessions WHERE sid_hash = ?').bind(await sha256(sid)).run();
      return json({ ok: true }, 200, { 'set-cookie': cookieHeader('', 0, url.hostname) });
    }

    if (path === 'password' && method === 'POST') {
      const s = await session(db, request);
      if (!s) return err(401, '로그인이 필요합니다');
      const cur = String(body.current || ''), next = String(body.next || '');
      if (next.length < 8) return err(400, '새 비밀번호는 8자 이상이어야 합니다');
      if (next === cur) return err(400, '현재 비밀번호와 다른 비밀번호를 입력하세요');
      if (!(await verifyPassword(cur, s.u.pw_hash, s.u.pw_salt))) return err(400, '현재 비밀번호가 올바르지 않습니다');
      const h = await hashPassword(next);
      await db.batch([
        db.prepare('UPDATE users SET pw_hash = ?, pw_salt = ?, must_change_pw = 0 WHERE id = ?').bind(h.pw_hash, h.pw_salt, s.u.id),
        db.prepare('DELETE FROM sso_sessions WHERE user_id = ? AND sid_hash <> ?').bind(s.u.id, s.h),
      ]);
      return json({ ok: true });
    }
    return err(404, '없는 요청입니다');
  } catch (e) {
    return err(500, '서버 오류: ' + (e && e.message ? e.message : e));
  }
}
