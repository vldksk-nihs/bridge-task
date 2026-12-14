// 포털 함수 테스트: node --test portal/test  (D1을 node:sqlite로 흉내)
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import { onRequest } from '../functions/api/[[path]].js';

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL, team TEXT, email TEXT,
    apps TEXT NOT NULL DEFAULT 'naesu,task,report,meta', last_login_at TEXT, pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, must_change_pw INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1, failed_login_count INTEGER NOT NULL DEFAULT 0, login_locked_until TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE sso_sessions (sid_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at TEXT NOT NULL, ua TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => db.prepare(sql).run(...args),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async (list) => { for (const s of list) await s.run(); } };
}
// 내수 password.ts와 같은 방식으로 만든 해시
async function naesuHash(pw, iter = 50000) {
  const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const k = await webcrypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, k, 256));
  return { h: `pbkdf2_sha256$${iter}$${hex(bits)}`, s: hex(salt) };
}
const H = 'https://home.brin.co.kr';
const call = (env, path, { method = 'GET', body, cookie, origin } = {}) => onRequest({ env, request: new Request(H + path, {
  method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) },
  body: body ? JSON.stringify(body) : undefined }) });
const sidOf = (res) => (res.headers.get('set-cookie') || '').match(/brin_sso=([^;]*)/)?.[1];

async function setup() {
  const db = d1();
  const a = await naesuHash('Passw0rd!'), b = await naesuHash('Temp1234');
  db.raw.prepare("INSERT INTO users (username,name,role,team,apps,pw_hash,pw_salt,must_change_pw) VALUES ('vldksk','한신','ADMIN',NULL,'naesu,task,report,meta',?,?,0)").run(a.h, a.s);
  db.raw.prepare("INSERT INTO users (username,name,role,team,apps,pw_hash,pw_salt,must_change_pw) VALUES ('ja3hyun','김재현','TEAM','3팀','task,report',?,?,1)").run(b.h, b.s);
  db.raw.prepare("INSERT INTO users (username,name,role,team,pw_hash,pw_salt,must_change_pw) VALUES ('newbie','신규','TEAM','1팀','unset','',1)").run();
  return { AUTH_DB: db };
}

test('로그인 → me → 로그아웃 (내수 해시 호환, 쿠키 도메인)', async () => {
  const env = await setup();
  assert.equal((await call(env, '/api/me')).status, 401);
  const r = await call(env, '/api/login', { method: 'POST', body: { username: 'VLDKSK', password: 'Passw0rd!' }, origin: H });
  assert.equal(r.status, 200);
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /Domain=brin\.co\.kr/); assert.match(sc, /HttpOnly/); assert.match(sc, /Secure/); assert.match(sc, /Max-Age=604800/);
  const sid = sidOf(r);
  const row = env.AUTH_DB.raw.prepare('SELECT * FROM sso_sessions').get();
  assert.notEqual(row.sid_hash, sid); assert.equal(row.sid_hash.length, 64);
  const me = await (await call(env, '/api/me', { cookie: `brin_sso=${sid}` })).json();
  assert.equal(me.user.name, '한신'); assert.equal(me.user.isAdmin, true); assert.deepEqual(me.user.apps, ['naesu', 'task', 'report', 'meta']);
  assert.ok(env.AUTH_DB.raw.prepare("SELECT last_login_at FROM users WHERE username='vldksk'").get().last_login_at);
  const out = await call(env, '/api/logout', { method: 'POST', body: {}, cookie: `brin_sso=${sid}`, origin: H });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await call(env, '/api/me', { cookie: `brin_sso=${sid}` })).status, 401);
});

test('잘못된 비밀번호 5회 → 잠금, 비번 미설정 계정 거부', async () => {
  const env = await setup();
  for (let i = 0; i < 4; i++) assert.equal((await call(env, '/api/login', { method: 'POST', body: { username: 'vldksk', password: 'x' } })).status, 401);
  assert.equal((await call(env, '/api/login', { method: 'POST', body: { username: 'vldksk', password: 'x' } })).status, 429);
  assert.equal((await call(env, '/api/login', { method: 'POST', body: { username: 'vldksk', password: 'Passw0rd!' } })).status, 429);
  assert.equal((await call(env, '/api/login', { method: 'POST', body: { username: 'newbie', password: 'anything' } })).status, 401);
  assert.equal((await call(env, '/api/login', { method: 'POST', body: { username: 'nobody', password: 'x' } })).status, 401);
});

test('첫 로그인 비밀번호 변경: 다른 세션 정리, 새 비번 로그인', async () => {
  const env = await setup();
  const s1 = sidOf(await call(env, '/api/login', { method: 'POST', body: { username: 'ja3hyun', password: 'Temp1234' } }));
  const r2 = await call(env, '/api/login', { method: 'POST', body: { username: 'ja3hyun', password: 'Temp1234' } });
  const j2 = await r2.json(); const s2 = sidOf(r2);
  assert.equal(j2.user.mustChangePw, true); assert.deepEqual(j2.user.apps, ['task', 'report']);
  assert.equal((await call(env, '/api/password', { method: 'POST', body: { current: 'Temp1234', next: 'short' }, cookie: `brin_sso=${s2}` })).status, 400);
  assert.equal((await call(env, '/api/password', { method: 'POST', body: { current: 'wrong', next: 'NewPass99' }, cookie: `brin_sso=${s2}` })).status, 400);
  assert.equal((await call(env, '/api/password', { method: 'POST', body: { current: 'Temp1234', next: 'NewPass99' }, cookie: `brin_sso=${s2}` })).status, 200);
  assert.equal((await call(env, '/api/me', { cookie: `brin_sso=${s1}` })).status, 401);
  const me = await (await call(env, '/api/me', { cookie: `brin_sso=${s2}` })).json();
  assert.equal(me.user.mustChangePw, false);
  assert.match(env.AUTH_DB.raw.prepare("SELECT pw_hash FROM users WHERE username='ja3hyun'").get().pw_hash, /^pbkdf2_sha256\$50000\$[0-9a-f]{64}$/);
  assert.equal((await call(env, '/api/login', { method: 'POST', body: { username: 'ja3hyun', password: 'NewPass99' } })).status, 200);
});

test('다른 출처 쓰기 차단, 만료·비활성 세션 거부', async () => {
  const env = await setup();
  assert.equal((await call(env, '/api/login', { method: 'POST', body: { username: 'vldksk', password: 'Passw0rd!' }, origin: 'https://evil.example' })).status, 403);
  const sid = sidOf(await call(env, '/api/login', { method: 'POST', body: { username: 'vldksk', password: 'Passw0rd!' } }));
  env.AUTH_DB.raw.prepare("UPDATE sso_sessions SET expires_at='2000-01-01T00:00:00.000Z'").run();
  assert.equal((await call(env, '/api/me', { cookie: `brin_sso=${sid}` })).status, 401);
  const sid2 = sidOf(await call(env, '/api/login', { method: 'POST', body: { username: 'vldksk', password: 'Passw0rd!' } }));
  env.AUTH_DB.raw.prepare("UPDATE users SET active=0").run();
  assert.equal((await call(env, '/api/me', { cookie: `brin_sso=${sid2}` })).status, 401);
  assert.equal((await call(env, '/api/nope')).status, 404);
});
