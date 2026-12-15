/* BRIN 사이트 이동 바 (메인 | 태스크 · 내수 · 리포트 · 메타) — 네 사이트 공통
 * brinSiteNav(el, { cur: 'task'|'naesu'|'report'|'meta', apps: [...], theme: 'light'|'dark', compactBelow: 1400 })
 * apps에 없는 사이트는 표시하지 않음(메인은 항상). 지금 사이트는 색칠한 칸(링크 아님).
 * compactBelow(px)보다 좁은 화면에서는 아이콘만, 이름은 마우스를 올리면(title) 보임. */
(function () {
  var SITES = [
    ['home', '메인', 'https://home.brin.co.kr/'],
    ['task', '태스크', 'https://task.brin.co.kr/'],
    ['naesu', '내수', 'https://naesu.brin.co.kr/'],
    ['report', '리포트', 'https://report.brin.co.kr/'],
    ['meta', '메타', 'https://meta.brin.co.kr/']
  ];
  var PATH = {
    home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>',
    task: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    naesu: '<ellipse cx="12" cy="7" rx="8" ry="3"/><path d="M4 7v5c0 1.7 3.6 3 8 3s8-1.3 8-3V7"/><path d="M4 12v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5"/>',
    report: '<path d="M4 21h16"/><rect x="5" y="12" width="3.5" height="6" rx="1"/><rect x="10.25" y="8" width="3.5" height="10" rx="1"/><rect x="15.5" y="4" width="3.5" height="14" rx="1"/>',
    meta: '<path d="M4 10v4a1.5 1.5 0 001.5 1.5H8l6 4V4.5l-6 4H5.5A1.5 1.5 0 004 10z"/><path d="M17.5 9a4 4 0 010 6M20 6.5a8 8 0 010 11"/>'
  };
  var COLOR = {
    light: { home: '#7A3B36', task: '#2F6FB5', naesu: '#B3651B', report: '#2F7A34', meta: '#C2372E' },
    dark: { home: '#E8B4AE', task: '#7FB2EC', naesu: '#F2C26B', report: '#8FD08A', meta: '#F08A80' }
  };
  var TINT = { home: '#FDE9E6', task: '#E3EFFB', naesu: '#FFF4D6', report: '#E7F5DE', meta: '#FDE7E4' };

  function css(compactBelow) {
    var id = 'brin-sitenav-css';
    if (document.getElementById(id)) return;
    var s = document.createElement('style');
    s.id = id;
    s.textContent =
      '.brin-sitenav{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:999px;font-size:12px;font-family:inherit;white-space:nowrap}' +
      '.brin-sitenav.light{background:#fff;border:1px solid #E4E7EC;box-shadow:0 1px 2px rgba(16,24,40,.06)}' +
      '.brin-sitenav.dark{background:#181C28;border:1px solid #2C3149}' +
      '.brin-sitenav.flat{background:transparent;border-color:transparent;box-shadow:none}' +
      '.brin-sitenav a,.brin-sitenav .cur{display:inline-flex;align-items:center;gap:5px;padding:5px 10px 5px 8px;border-radius:999px;text-decoration:none;line-height:1}' +
      '.brin-sitenav svg{flex:none}' +
      '.brin-sitenav.light a{color:#475467}.brin-sitenav.light a:hover{background:#F2F4F7;color:#101828}' +
      '.brin-sitenav.dark a{color:#C3CADB}.brin-sitenav.dark a:hover{background:#232838;color:#fff}' +
      '.brin-sitenav .cur{font-weight:700;cursor:default}' +
      '.brin-sitenav.light .cur{color:#101828}.brin-sitenav.dark .cur{color:#fff;background:#2A3147}' +
      '.brin-sitenav .sep{width:1px;height:16px;margin:0 2px;background:#E4E7EC}.brin-sitenav.dark .sep{background:#2C3149}' +
      '@media (max-width:' + (compactBelow - 1) + 'px){.brin-sitenav .lb{display:none}.brin-sitenav a,.brin-sitenav .cur{padding:5px 7px}}';
    document.head.appendChild(s);
  }

  window.brinSiteNav = function (el, opt) {
    if (!el) return;
    opt = opt || {};
    var theme = opt.theme === 'dark' ? 'dark' : 'light';
    var apps = opt.apps || ['task', 'naesu', 'report', 'meta'];
    css(opt.compactBelow || 900);
    var html = '';
    SITES.forEach(function (s) {
      var k = s[0];
      if (k !== 'home' && k !== opt.cur && apps.indexOf(k) < 0) return;
      var svg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="' + COLOR[theme][k] +
        '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + PATH[k] + '</svg>';
      var lb = '<span class="lb">' + s[1] + '</span>';
      if (k === opt.cur) {
        var bg = theme === 'light' ? ' style="background:' + TINT[k] + '"' : '';
        html += '<span class="cur"' + bg + ' title="지금 보고 있는 사이트: ' + s[1] + '" aria-current="page">' + svg + lb + '</span>';
      } else {
        html += '<a href="' + s[2] + '" title="' + (k === 'home' ? '브릿지인사이트 통합 메인' : s[1] + ' 사이트로 이동') + '">' + svg + lb + '</a>';
      }
      if (k === 'home') html += '<span class="sep" aria-hidden="true"></span>';
    });
    el.className = 'brin-sitenav ' + theme + (opt.flat ? ' flat' : '');
    el.setAttribute('role', 'navigation');
    el.setAttribute('aria-label', '브릿지인사이트 사이트 이동');
    el.innerHTML = html;
  };
})();
