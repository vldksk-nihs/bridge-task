// 업무진행 현황 테스트: node --test portal/test
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import { mediaType, parseSchedule, scheduleStats, parseLeave, parseBalances, naesuStats } from '../functions/_lib/dash.js';
import { onRequest } from '../functions/api/[[path]].js';

const HDR = ['대행사', '렙사', 'PJT', '운영매체', '상태', '시작일', '종료일', '집행 기간', '비고', '담당자', '견적', '실집행금액 (VAT별도)', '정산상태', 'pjt_id', '팀'];
const row = (pjt, media, state, s, e, budget, exec, team, rep = '나스') => ['A', rep, pjt, media, state, s, e, '', '', '', budget, exec, '', 'P1', team];
const SHEET = [HDR,
  row('왕숙 한신더휴', '브랜드검색_네이버', '진행 중', '2026. 12. 1', '26. 12. 30 (수)', '₩3,000,000', '₩2,400,000', '1팀'),
  row('왕숙 한신더휴', 'GFA', '진행 중', '2026. 11. 16', '26. 12. 15 (화)', '₩6,000,000', '', '1팀'),      // 어제 종료 → 진행 아님, 예산 대체
  row('왕숙 한신더휴', '롤링보드', '연장 예정', '2026. 12. 10', '26. 12. 18 (금)', '', '', '1팀'),       // 금액 미입력
  row('경희사이버대', '키워드광고_네이버', '진행 중', '2026. 12. 1', '27. 1. 31 (일)', '₩2,000,000', '', '3팀'),
  row('경희사이버대', '신한카드_LMS', '대기', '2026. 12. 1', '26. 12. 31 (목)', '₩1,000,000', '', '3팀'), // 대기 → 진행 아님
  row('BNCI', '거래명세서', '종료', '2026. 12. 1', '26. 12. 1 (화)', '₩9,000,000', '', '1팀', '거래명세서'), // 제외
  row('용인 고림동문 디이스트', '홈페이지 호스팅 연장', '진행 중', '2026. 3. 1', '27. 2. 28 (일)', '₩500,000', '₩500,000', '1팀'), // 호스팅만 → 제외
  row('옛 현장', '브랜드검색_네이버', '종료', '2025. 1. 1', '25. 1. 31 (금)', '₩1,000,000', '₩1,000,000', '2팀'),
];
const TODAY = '2026-12-16';

test('매체 분류 (SA / DA / 기타)', () => {
  assert.equal(mediaType('브랜드검색_네이버'), 'SA');
  assert.equal(mediaType('키워드광고_구글'), 'SA');
  assert.equal(mediaType('GFA_메인/서브'), 'DA');
  assert.equal(mediaType('호갱노노 단지마커'), 'DA');
  assert.equal(mediaType('ASUM'), 'DA');
  assert.equal(mediaType('국민카드_LMS'), 'ETC');
  assert.equal(mediaType('카페배너_부동산스터디'), 'ETC');
  assert.equal(mediaType('호갱노노 채널톡 메시지'), 'ETC');
  assert.equal(mediaType('현장상주'), 'ETC');
});

test('진행 PJT · DA/SA 개수 · 이번 달 집행액(실집행 → 예산 대체 → 미입력)', () => {
  const rows = parseSchedule(SHEET, TODAY);
  assert.equal(rows.length, 6); // 거래명세서 제외
  const { list } = scheduleStats(rows, TODAY);
  const w = list.find((p) => p.name === '왕숙 한신더휴');
  assert.equal(w.live, true);
  assert.equal(w.sa, 1); assert.equal(w.da, 1); // 브랜드검색 + 롤링보드 (GFA는 어제 종료)
  assert.equal(w.subst, 1); assert.equal(w.missing, 1);
  // 브랜드검색 2,400,000 × 30/30 + GFA 6,000,000 × 15/30
  assert.equal(w.month, 2400000 + 3000000);
  assert.equal(w.dday, 2); // 롤링보드 12/18 종료
  const k = list.find((p) => p.name === '경희사이버대');
  assert.equal(k.sa, 1); assert.equal(k.etc, 0); // 대기 LMS는 진행 아님
  assert.equal(k.month, Math.round(2000000 * 31 / 62)); // 키워드 일할, 대기 LMS는 제외
  assert.ok(!list.find((p) => p.name === '옛 현장'));
  assert.ok(!list.find((p) => p.name === '용인 고림동문 디이스트')); // 호스팅만 있는 PJT 제외
});

test('연차: 오늘 · 이번 주, 반차 구분, 팀 매칭', () => {
  const v = [['이름', '2026년도 연차계획표'], ['', '1', '2'], ['한신', '12월 16일 (수)', '12월 18일 (금)'], ['한신(반차)', '12월 17일 (목)'], ['민지현', '12월 21일 (월)'], ['이수정', 46283, 46372]];  // 날짜 서식 칸 = 일련번호(46372 = 2026-12-16)
  const r = parseLeave(v, TODAY, { 한신: '1팀' });
  assert.deepEqual(r.today.map((x) => `${x.name}/${x.kind}/${x.team}`), ['한신/연차/1팀', '이수정/연차/']);
  assert.deepEqual(r.week.map((x) => `${x.date}/${x.kind}`), ['2026-12-17/반차', '2026-12-18/연차']); // 12/21은 다음 주
});

test('키워드 잔액: 3만원 미만, 최근 5일 변동 없는 계정 제외, 낮은 순', () => {
  const v = [['계정ID', 'CUSTOMER_ID', '플랫폼', '잔액(원)', '갱신', '상태', '잔액변동일'],
    ['a', '1', 'n', '₩25,446', '', '', '2026-12-12 8:25:47'],   // 4일 전 변동 → 남김
    ['b', '2', 'n', '₩80,605', '', '', '2026-12-16 8:25:46'],   // 3만원 이상
    ['c', '3', 'n', 5000, '', '', ''],                           // 변동일 없음 → 남김
    ['d', '4', 'n', '₩12,000', '', '', '2026-09-09 8:25:47']];  // 오래 그대로 → 제외
  assert.deepEqual(parseBalances(v, TODAY).map((x) => `${x.id}:${x.level}`), ['c:충전 필요', 'a:잔액 부족']);
});

// ── 내수 D1 흉내 ──
function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, name TEXT, role TEXT, team TEXT, apps TEXT DEFAULT '', pw_hash TEXT DEFAULT '', pw_salt TEXT DEFAULT '',
      must_change_pw INTEGER DEFAULT 0, active INTEGER DEFAULT 1, failed_login_count INTEGER DEFAULT 0, login_locked_until TEXT, last_login_at TEXT);
    CREATE TABLE sso_sessions (sid_hash TEXT PRIMARY KEY, user_id INTEGER, expires_at TEXT, ua TEXT);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, team TEXT, name TEXT);
    CREATE TABLE rounds (id INTEGER PRIMARY KEY, project_id INTEGER, billing INTEGER, naesu INTEGER, invoice_issued INTEGER, created_at TEXT, invoice_date TEXT, unconfirmed_count INTEGER DEFAULT 0);
    CREATE TABLE line_items (id INTEGER PRIMARY KEY, round_id INTEGER, period_start TEXT, period_end TEXT);
    INSERT INTO projects VALUES (1,'1팀','왕숙 한신더휴'),(2,'3팀','경희사이버대학교');
    INSERT INTO rounds VALUES (1,1,10000000,1500000,0,'2026-12-05',NULL,2),(2,1,8000000,1000000,1,'2026-11-05','2026-12-01',0),(3,2,4000000,800000,1,'2026-12-03','2026-12-10',0),(4,2,5000000,900000,1,'2026-12-14','2026-11-28',0),(5,2,7000000,700000,0,'2026-12-14',NULL,0);
    
    INSERT INTO line_items VALUES (1,1,'2026-12-01','2026-12-30'),(2,2,'2026-11-01','2026-11-30'),(3,3,'2026-12-01','2026-12-31');`);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => db.prepare(sql).run(...args),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async (list) => { for (const s of list) await s.run(); } };
}

test('내수: 이번 달·전월(집행 시작월 → 발행월), 미발행, PJT 누적', async () => {
  const n = await naesuStats(d1(), TODAY);
  assert.equal(n.ym, '2026-12'); assert.equal(n.prevYm, '2026-11');
  // 12월(집행 시작 기준) = 1·3번, 4번은 라인 없음 → 발행일 11월, 5번은 날짜 없음 → 월별 제외
  assert.equal(n.total.billing, 14000000); assert.equal(n.total.naesu, 2300000); assert.equal(n.total.est, 1);
  assert.equal(n.prev.billing, 13000000);
  assert.equal(n.unissued.unissuedCnt, 2); assert.equal(n.unissued.unissuedAmt, 17000000);
  assert.equal(n.byTeam['3팀'].cur.naesu, 800000);
  assert.equal(n.byProject.get('경희사이버대학교').billing, 16000000); // PJT는 누적
});

test('/api/dash: 로그인 필요, 팀 미지정 403, 팀원은 자기 팀만, 대표 계정은 집계 + 8시 스냅샷 저장', async () => {
  const db = d1();
  const sha = async (s) => [...new Uint8Array(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const exp = new Date(Date.now() + 3600e3).toISOString();
  db.raw.exec(`INSERT INTO users (id,username,name,role,team) VALUES (1,'ceo','대표','CEO',NULL),(2,'t','팀원','TEAM','1팀'),(3,'hs','한신','ADMIN','1팀'),(4,'nt','무소속','TEAM',NULL)`);
  db.raw.prepare('INSERT INTO sso_sessions VALUES (?,?,?,?)').run(await sha('sidceo'), 1, exp, '');
  db.raw.prepare('INSERT INTO sso_sessions VALUES (?,?,?,?)').run(await sha('sidteam'), 2, exp, '');
  db.raw.prepare('INSERT INTO sso_sessions VALUES (?,?,?,?)').run(await sha('sidnoteam'), 4, exp, '');

  const kp = await webcrypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', kp.privateKey)).toString('base64');
  const env = { AUTH_DB: db, GOOGLE_SA_KEY: JSON.stringify({ client_email: 'x@y', private_key: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n` }) };

  let sheetCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('oauth2')) return new Response(JSON.stringify({ access_token: 'tk', expires_in: 3600 }));
    sheetCalls++;
    return new Response(JSON.stringify({ valueRanges: [{ values: SHEET }, { values: [['이름', '2026년도 연차계획표'], ['한신', '12월 16일 (수)']] }, { values: [['계정ID', 'c', 'p', '잔액'], ['b5', '1', 'n', '₩25,446']] }] }));
  };
  try {
    const call = (cookie, q = '') => onRequest({ env, request: new Request('https://home.brin.co.kr/api/dash' + q, { headers: cookie ? { cookie } : {} }) });
    assert.equal((await call()).status, 401);
    assert.equal((await call('brin_sso=sidnoteam')).status, 403);
    const r = await call('brin_sso=sidceo');
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.cached, false);
    assert.ok(d.kpi.livePjt >= 1);
    assert.equal(d.balances[0].id, 'b5');
    assert.equal(d.teams[0].team, '1팀');
    const w = d.projects.find((p) => p.name === '왕숙 한신더휴');
    assert.equal(w.unissuedCnt, 1); assert.equal(w.naesuPid, 1); assert.equal(w.naesu, 2500000);
    // 두 번째 조회는 저장된 값 (8시 기준 이후 만든 스냅샷)
    const d2 = await (await call('brin_sso=sidceo')).json();
    assert.equal(d2.cached, true); assert.equal(sheetCalls, 1);
    // 새로고침은 다시 계산
    const d3 = await (await call('brin_sso=sidceo', '?fresh=1')).json();
    assert.equal(d3.cached, false); assert.equal(sheetCalls, 2);
    // 팀원(1팀)은 1팀 PJT·1팀 줄만
    const dt = await (await call('brin_sso=sidteam')).json();
    assert.equal(dt.scope, '1팀');
    assert.ok(dt.projects.length > 0 && dt.projects.every((p) => p.team === '1팀'));
    assert.deepEqual(dt.teams.map((x) => x.team), ['1팀']);
    assert.equal(dt.kpi.livePjt, dt.projects.filter((p) => p.live).length);
    assert.equal(dt.kpi.unissuedCnt, 1);
    // 팀장이 아닌 팀원 → 내수 없음
    assert.equal(dt.showMargin, false);
    assert.ok(!JSON.stringify(dt).replace(/"naesuPid":[^,}]*/g, "").match(/naesu/i)); // naesuPid(링크용 id)만 남음
    // 팀장으로 지정하면 자기 팀 내수가 보임
    db.raw.exec('ALTER TABLE users ADD COLUMN is_lead INTEGER NOT NULL DEFAULT 0');
    db.raw.exec("UPDATE users SET is_lead = 1 WHERE id = 2");
    const dl = await (await call('brin_sso=sidteam')).json();
    assert.equal(dl.showMargin, true); assert.equal(dl.kpi.naesu, 1500000);
  } finally { globalThis.fetch = realFetch; }
});
