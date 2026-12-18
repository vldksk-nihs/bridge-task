/**
 * 브릿지인사이트 업무진행 현황 (통합 메인, 대표·관리자 전용) — 데이터 모으기
 *
 * 출처
 *  - 구글시트 v2 '매체_집행_일정_관리' : PJT·매체·상태·기간·예산(견적)·실집행금액·팀
 *  - 구글시트 v2 '연차일정'           : 오늘·이번 주 부재
 *  - 구글시트 v2 '키워드광고_잔액'     : 잔액 부족 계정
 *  - 내수 D1(AUTH_DB=brin-naesu)       : 차수별 청구계·내수, 세금계산서 미발행, 팀(사람 이름→팀)
 *
 * 기준 (사용자 결정 2026-12-16)
 *  - 집행액: 실집행금액(VAT 별도), 없으면 예산(견적)으로 대체 합산하고 건수 표시, 둘 다 없으면 '금액 미입력'
 *    이번 달 집행액 = 이번 달과 겹치는 날 수만큼 일할 계산
 *  - DA/SA: 운영매체 이름 — 브랜드검색·파워링크·키워드·검색 = SA, 문자·카페·바이럴·이벤트 등 = 기타, 나머지 = DA
 *  - 미발행: 내수 사이트 기준(차수의 세금계산서 발행 여부), 지연 경고 없음
 *  - 평일 오전 8시 기준값: 8시 이후 첫 조회 때 만들어 저장(D1), [새로고침]은 지금 값으로 다시 만들어 저장
 */
const DASH_V = 5; // 응답 모양이 바뀌면 올린다 → 예전 스냅샷은 다시 계산
const SHEET_ID = '1uvGVbhN6-OaS1EFS231LFHMyq6OTlE1K67nSJetw4Gw';
const DAY = 86400000;
const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlStr = (s) => b64url(enc.encode(s));

let gToken = null, gTokenExp = 0;
async function googleToken(env) {
  if (gToken && Date.now() < gTokenExp - 60000) return gToken;
  if (!env.GOOGLE_SA_KEY) throw new Error('GOOGLE_SA_KEY 비밀 변수가 없습니다');
  const sa = JSON.parse(env.GOOGLE_SA_KEY);
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(Date.now() / 1000);
  const head = b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64urlStr(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly', aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claim}`));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${claim}.${b64url(sig)}`,
  });
  const t = await res.json();
  if (!res.ok || !t.access_token) throw new Error('구글 토큰 발급 실패: ' + (t.error_description || t.error || res.status));
  gToken = t.access_token; gTokenExp = Date.now() + (t.expires_in || 3600) * 1000;
  return gToken;
}

async function readSheets(env, ranges) {
  const tk = await googleToken(env);
  const q = ranges.map((r) => 'ranges=' + encodeURIComponent(r)).join('&');
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchGet?${q}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
  const d = await res.json();
  if (!res.ok) throw new Error('구글 시트 읽기 실패: ' + ((d.error && d.error.message) || res.status));
  return (d.valueRanges || []).map((v) => v.values || []);
}

// ── 날짜 (한국 시간 기준, 'YYYY-MM-DD' 문자열로 비교) ─────────────
const kstNow = (ms = Date.now()) => new Date(ms + 9 * 3600000);
const ymd = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => ymd(new Date(Date.parse(s + 'T00:00:00Z') + n * DAY));
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);
function toYmd(v) {
  if (v === '' || v == null) return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) return ymd(new Date(Date.UTC(1899, 11, 30) + Math.round(v) * DAY));
  const m = String(v).match(/(\d{2,4})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
  if (!m) return null;
  let y = +m[1]; if (y < 100) y += 2000;
  return `${y}-${String(+m[2]).padStart(2, '0')}-${String(+m[3]).padStart(2, '0')}`;
}
const money = (v) => (typeof v === 'number' ? Math.round(v) : parseInt(String(v || '').replace(/[^\d-]/g, ''), 10) || 0);

// ── 분류 ─────────────────────────────────────────────
export function mediaType(m) {
  const s = String(m || '');
  if (/브랜드\s*검색|파워\s*링크|키워드|검색|(^|[^A-Z])SA([^A-Z]|$)|SEM/i.test(s)) return 'SA';
  // 문자·카페·바이럴·이벤트·메시지·현장상주 등
  if (/문자|LMS|SMS|MMS|카페|바이럴|커뮤니티|블로그|체험단|부린이톡|이벤트|기프티쇼|채널톡|앱푸시|현장상주/i.test(s)) return 'ETC';
  return 'DA';
}
const norm = (s) => String(s || '').toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
const TEAMS = ['1팀', '2팀', '3팀'];
const teamOf = (t) => { const m = String(t || '').match(/([123])\s*팀/); return m ? m[1] + '팀' : '미분류'; };

// ── 1) 매체 집행 일정 ────────────────────────────────
export const INFRA = /호스팅|도메인|홈페이지|예약\s*시스템/;
export function parseSchedule(values, today) {
  const hdr = values[0] || [];
  const col = (name) => hdr.findIndex((h) => String(h).replace(/\s/g, '').startsWith(name));
  const C = { pjt: col('PJT'), media: col('운영매체'), state: col('상태'), start: col('시작일'), end: col('종료일'), budget: col('견적'), exec: col('실집행금액'), team: col('팀'), rep: col('렙사'), pid: col('pjt_id') };
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    const pjt = String(r[C.pjt] ?? '').trim();
    const media = String(r[C.media] ?? '').trim();
    if (!pjt || !media) continue;
    if (/거래명세서/.test(media) || /거래명세서/.test(String(r[C.rep] ?? ''))) continue;
    if (INFRA.test(media)) continue; // 홈페이지·호스팅·도메인·예약시스템은 광고 집행이 아니라 현황에서 뺀다 (이것만 있는 PJT는 목록에 안 나옴)
    const start = toYmd(r[C.start]), end = toYmd(r[C.end]) || start;
    if (!start) continue;
    rows.push({
      pjt, media, type: mediaType(media), state: String(r[C.state] ?? '').trim(),
      start, end: end < start ? start : end,
      budget: money(r[C.budget]), exec: money(r[C.exec]),
      team: teamOf(r[C.team]), pid: String(r[C.pid] ?? '').trim(),
    });
  }
  return rows;
}

export function scheduleStats(rows, today) {
  const monthStart = today.slice(0, 8) + '01';
  const nextMonth = (() => { const [y, m] = today.split('-').map(Number); return ymd(new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1))); })();
  const monthEnd = addDays(nextMonth, -1);
  const dow = new Date(today + 'T00:00:00Z').getUTCDay(); // 0=일
  const weekEnd = addDays(today, dow === 0 ? 0 : 7 - dow);
  const live = (r) => r.start <= today && today <= r.end && !/중단|대기|^종료$|시작\s*전/.test(r.state);

  const pjts = new Map();
  const getP = (r) => {
    const k = norm(r.pjt);
    if (!pjts.has(k)) pjts.set(k, { name: r.pjt, team: r.team, live: false, combos: new Map(), month: 0, subst: 0, missing: 0, nearestEnd: null, startsToday: false });
    const p = pjts.get(k);
    if (p.team === '미분류' && r.team !== '미분류') p.team = r.team;
    return p;
  };
  for (const r of rows) {
    // 이번 달 집행액 (일할)
    const s = r.start > monthStart ? r.start : monthStart;
    const e = r.end < monthEnd ? r.end : monthEnd;
    if (s <= e && !/중단|대기/.test(r.state)) { // 이번 달 예상 집행액: 중단·대기 건 제외
      const p = getP(r);
      const base = r.exec || r.budget;
      if (!base) p.missing++;
      else {
        if (!r.exec) p.subst++;
        const total = daysBetween(r.start, r.end) + 1;
        p.month += base * (daysBetween(s, e) + 1) / total;
      }
    }
    if (live(r)) {
      const p = getP(r);
      p.live = true;
      p.combos.set(norm(r.media), r.type);
      if (!p.nearestEnd || r.end < p.nearestEnd) p.nearestEnd = r.end;
      if (r.start === today) p.startsToday = true;
      if (r.end <= weekEnd) p.endsThisWeek = (p.endsThisWeek || 0) + 1;
    }
  }
  const list = [...pjts.values()].filter((p) => p.live || p.month > 0).map((p) => {
    const cnt = { DA: 0, SA: 0, ETC: 0 };
    p.combos.forEach((t) => cnt[t]++);
    return { name: p.name, team: p.team, live: p.live, da: cnt.DA, sa: cnt.SA, etc: cnt.ETC, month: Math.round(p.month), subst: p.subst, missing: p.missing, dday: p.nearestEnd ? daysBetween(today, p.nearestEnd) : null, startsToday: p.startsToday, endsThisWeek: p.endsThisWeek || 0 };
  });
  return { list, monthLabel: `${+today.slice(5, 7)}월`, weekEnd };
}

// ── 2) 내수 (D1) ────────────────────────────────────
export async function naesuStats(db, today) {
  // 월 귀속: 차수의 집행 시작일(라인 최소 period_start) → 없으면 세금계산서 발행일. 둘 다 없으면 월별 합계에서 빠지고 미발행·누적에만 들어간다
  const { results: rs } = await db.prepare(
    `SELECT p.id AS pid, p.name, p.team, r.billing, r.naesu, r.invoice_issued, r.unconfirmed_count AS unc,
            COALESCE((SELECT MIN(period_start) FROM line_items WHERE round_id = r.id), r.invoice_date) AS ps
       FROM rounds r JOIN projects p ON p.id = r.project_id`,
  ).all();
  const ym = today.slice(0, 7);
  const [y, mo] = ym.split('-').map(Number);
  const prevYm = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
  const agg = () => ({ billing: 0, naesu: 0, rounds: 0, est: 0 });
  const total = agg(), prev = agg(), byTeam = {}, byProject = new Map();
  const unissued = { unissuedCnt: 0, unissuedAmt: 0 };
  const add = (o, r) => { o.billing += r.billing; o.naesu += r.naesu; o.rounds++; if (r.unc > 0) o.est++; };
  for (const r of rs) {
    const t = teamOf(r.team), m = String(r.ps || '').slice(0, 7);
    byTeam[t] = byTeam[t] || { cur: agg(), prev: agg(), unissuedCnt: 0, unissuedAmt: 0 };
    const k = norm(r.name);
    if (!byProject.has(k)) byProject.set(k, { pid: r.pid, name: r.name, ...agg(), unissuedCnt: 0, unissuedAmt: 0 });
    const P = byProject.get(k);
    add(P, r); // PJT는 누적
    if (m === ym) { add(total, r); add(byTeam[t].cur, r); }
    if (m === prevYm) { add(prev, r); add(byTeam[t].prev, r); }
    if (!r.invoice_issued) {
      for (const o of [unissued, byTeam[t], P]) { o.unissuedCnt++; o.unissuedAmt += r.billing; }
    }
  }
  return { ym, prevYm, total, prev, unissued, byTeam, byProject };
}
function findProject(byProject, name) {
  const k = norm(name);
  if (byProject.has(k)) return byProject.get(k);
  if (k.length < 4) return null;
  for (const [pk, v] of byProject) if (pk.length >= 4 && (pk.includes(k) || k.includes(pk))) return v;
  return null;
}

// ── 3) 연차 ─────────────────────────────────────────
export function parseLeave(values, today, teamByName) {
  let planYear = +today.slice(0, 4);
  for (const r of values) { const m = (r || []).join(' ').match(/(20\d{2})\s*년도?\s*연차/); if (m) { planYear = +m[1]; break; } }
  const dow = new Date(today + 'T00:00:00Z').getUTCDay();
  const weekEnd = addDays(today, dow === 0 ? 0 : 7 - dow);
  const todayList = [], weekList = [];
  for (const r of values) {
    const raw = String((r || [])[0] || '').trim();
    if (!raw || raw === '이름' || /^※/.test(raw)) continue;
    const half = /\(반차\)/.test(raw);
    const name = raw.replace(/\(반차\)/g, '').trim();
    for (let j = 1; j < r.length; j++) {
      // 칸이 '12월 18일 (금)' 같은 글자이거나, 날짜 서식 칸이면 시트 일련번호(46374 = 2026-12-18)로 온다
      let d = null;
      if (typeof r[j] === 'number') d = toYmd(r[j]);
      else {
        const m = String(r[j] ?? '').match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
        if (m) d = `${planYear}-${String(+m[1]).padStart(2, '0')}-${String(+m[2]).padStart(2, '0')}`;
      }
      if (!d) continue;
      const item = { name, team: teamByName[name] || '', kind: half ? '반차' : '연차', date: d };
      if (d === today) todayList.push(item);
      else if (d > today && d <= weekEnd) weekList.push(item);
    }
  }
  weekList.sort((a, b) => a.date.localeCompare(b.date));
  return { today: todayList, week: weekList };
}

// ── 4) 키워드 잔액 (Task와 같은 기준: 3만원 미만 부족, 1만원 미만 충전 필요) ──
//    G열 '잔액변동일'이 최근 5일(오늘 포함 이전 5일) 안에 없는 계정은 쓰지 않는 계정으로 보고 뺀다. 변동일이 비어 있으면 남긴다
const STALE_DAYS = 5;
export function parseBalances(values, today) {
  const out = [];
  const since = addDays(today, -STALE_DAYS);
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    if (!r[0]) continue;
    const bal = money(r[3]);
    if (bal >= 30000) continue;
    const changed = toYmd(r[6]);
    if (changed && changed < since) continue;
    out.push({ id: String(r[0]), balance: bal, level: bal < 10000 ? '충전 필요' : '잔액 부족', changed });
  }
  return out.sort((a, b) => a.balance - b.balance);
}

// ── 합치기 ──────────────────────────────────────────
export async function buildDash(env) {
  const now = kstNow();
  const today = ymd(now);
  const [sheets, nae, usersRes] = await Promise.all([
    readSheets(env, ['매체_집행_일정_관리!A1:O4000', '연차일정!A3:ZZ60', '키워드광고_잔액!A1:G50']),
    naesuStats(env.AUTH_DB, today),
    env.AUTH_DB.prepare("SELECT name, team FROM users WHERE active = 1").all(),
  ]);
  const teamByName = {};
  for (const u of usersRes.results) if (u.team) teamByName[u.name] = teamOf(u.team);

  const sched = scheduleStats(parseSchedule(sheets[0], today), today);
  const leave = parseLeave(sheets[1], today, teamByName);
  const balances = parseBalances(sheets[2], today);
  const ts = (v) => {
    if (typeof v === 'number') return new Date(Date.UTC(1899, 11, 30) + v * DAY).toISOString().slice(0, 16).replace('T', ' ');
    const m = String(v || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
    return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')} ${m[4].padStart(2, '0')}:${m[5]}` : null;
  };
  const kwUpdated = sheets[2].slice(1).map((r) => ts((r || [])[4])).filter(Boolean).sort().pop() || null; // 'YYYY-MM-DD HH:MM' (KST)

  const projects = sched.list.map((p) => {
    const n = findProject(nae.byProject, p.name);
    return { ...p, naesu: n ? n.naesu : null, naesuBilling: n ? n.billing : 0, unissuedCnt: n ? n.unissuedCnt : 0, unissuedAmt: n ? n.unissuedAmt : 0, naesuPid: n ? n.pid : null };
  });
  // 정렬: 종료 임박(D-3 이내) > 오늘 시작 → 진행 중 → 종료 가까운 순 → 이번 달 집행액 큰 순 (미발행은 정렬에 쓰지 않음)
  const issue = (p) => (p.live && p.dday != null && p.dday <= 3 ? 2 : 0) + (p.startsToday ? 1 : 0);
  projects.sort((a, b) => issue(b) - issue(a) || (b.live - a.live) || (a.dday ?? 999) - (b.dday ?? 999) || b.month - a.month);

  const liveP = projects.filter((p) => p.live);
  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const teamRow = (t) => {
    const ps = projects.filter((p) => p.team === t), lp = ps.filter((p) => p.live);
    const z = { billing: 0, naesu: 0, rounds: 0, est: 0 };
    const n = nae.byTeam[t] || { cur: z, prev: z, unissuedCnt: 0, unissuedAmt: 0 };
    return { team: t, live: lp.length, da: sum(lp, (p) => p.da), sa: sum(lp, (p) => p.sa), etc: sum(lp, (p) => p.etc), month: sum(ps, (p) => p.month),
      naesu: n.cur.naesu, billing: n.cur.billing, naesuRounds: n.cur.rounds, naesuEst: n.cur.est, prevNaesu: n.prev.naesu, prevBilling: n.prev.billing,
      unissuedCnt: n.unissuedCnt, unissuedAmt: n.unissuedAmt, endsThisWeek: sum(lp, (p) => p.endsThisWeek ? 1 : 0),
      away: leave.today.filter((x) => x.team === t).map((x) => `${x.name} ${x.kind}`) };
  };
  const teams = TEAMS.map(teamRow);
  if (projects.some((p) => p.team === '미분류')) teams.push(teamRow('미분류'));

  return {
    v: DASH_V, takenAt: new Date().toISOString(), today,
    kpi: {
      livePjt: liveP.length,
      da: sum(liveP, (p) => p.da), sa: sum(liveP, (p) => p.sa), etc: sum(liveP, (p) => p.etc),
      month: sum(projects, (p) => p.month), monthLabel: sched.monthLabel,
      subst: sum(projects, (p) => p.subst), missing: sum(projects, (p) => p.missing),
      naesu: nae.total.naesu, billing: nae.total.billing, naesuRounds: nae.total.rounds, naesuEst: nae.total.est, naesuYm: nae.ym,
      prevNaesu: nae.prev.naesu, prevBilling: nae.prev.billing, prevRounds: nae.prev.rounds, prevEst: nae.prev.est, prevYm: nae.prevYm,
      unissuedCnt: nae.unissued.unissuedCnt, unissuedAmt: nae.unissued.unissuedAmt,
    },
    teams, projects, leave, balances, kwUpdated,
  };
}

// ── 평일 08:00 기준값 (D1 저장) ─────────────────────
function lastBaseline(nowMs = Date.now()) {
  // 가장 최근의 '평일 08:00 KST' 시각(UTC ms)
  let k = kstNow(nowMs);
  let base = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate(), 8) - 9 * 3600000;
  if (base > nowMs) base -= DAY;
  for (let i = 0; i < 7; i++) {
    const d = new Date(base + 9 * 3600000).getUTCDay();
    if (d !== 0 && d !== 6) return base;
    base -= DAY;
  }
  return base;
}
async function ensureTable(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS home_dash_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, taken_at TEXT NOT NULL, data TEXT NOT NULL)').run();
}
export async function getDash(env, { fresh = false } = {}) {
  const db = env.AUTH_DB;
  await ensureTable(db);
  if (!fresh) {
    const row = await db.prepare('SELECT taken_at, data FROM home_dash_snapshots ORDER BY id DESC LIMIT 1').first();
    if (row && Date.parse(row.taken_at) >= lastBaseline()) {
      const d = JSON.parse(row.data);
      if (d.v === DASH_V) return { ...d, cached: true };
    }
  }
  const data = await buildDash(env);
  await db.batch([
    db.prepare('INSERT INTO home_dash_snapshots (taken_at, data) VALUES (?, ?)').bind(data.takenAt, JSON.stringify(data)),
    db.prepare('DELETE FROM home_dash_snapshots WHERE id NOT IN (SELECT id FROM home_dash_snapshots ORDER BY id DESC LIMIT 30)'),
  ]);
  return { ...data, cached: false };
}

// ── 팀원용: 자기 팀 데이터만 ─────────────────────────
export function forTeam(d, team) {
  const projects = d.projects.filter((p) => p.team === team);
  const teams = d.teams.filter((x) => x.team === team);
  const t = teams[0] || { naesu: 0, billing: 0, naesuRounds: 0, naesuEst: 0, prevNaesu: 0, prevBilling: 0, unissuedCnt: 0, unissuedAmt: 0 };
  const live = projects.filter((p) => p.live);
  const sum = (arr, f) => arr.reduce((s, x) => s + (f(x) || 0), 0);
  return {
    ...d, scope: team, projects, teams,
    kpi: {
      ...d.kpi,
      livePjt: live.length, da: sum(live, (p) => p.da), sa: sum(live, (p) => p.sa), etc: sum(live, (p) => p.etc),
      month: sum(projects, (p) => p.month), subst: sum(projects, (p) => p.subst), missing: sum(projects, (p) => p.missing),
      naesu: t.naesu, billing: t.billing, naesuRounds: t.naesuRounds, naesuEst: t.naesuEst, prevNaesu: t.prevNaesu, prevBilling: t.prevBilling, unissuedCnt: t.unissuedCnt, unissuedAmt: t.unissuedAmt,
    },
    // 연차·부재는 팀과 상관없이 모두에게 보임 (2026-12-18 요청)
  };
}

// ── 팀장이 아닌 팀원: 내수·내수율 제거 (내수 정산 사이트와 같은 기준 — 대표·관리자·팀장만 내수를 봄) ──
export function hideMargin(d) {
  const drop = (o) => { const r = {}; for (const [k, v] of Object.entries(o)) if (k === 'naesuPid' || !/naesu/i.test(k)) r[k] = v; return r; }; // naesuPid = 내수 사이트 PJT 링크용 id
  const { billing: _b, prevBilling: _pb, ...kpi } = drop(d.kpi);
  return {
    ...d, showMargin: false, kpi,
    projects: d.projects.map(drop),
    teams: d.teams.map((t) => { const { billing: _x, prevBilling: _y, ...r } = drop(t); return r; }),
  };
}
