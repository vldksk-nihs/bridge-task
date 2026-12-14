/**
 * 주소별 분기 — 같은 Pages 프로젝트(brin-task)에서 두 사이트를 서비스한다.
 *  - home.brin.co.kr : 통합 메인(포털) → portal/ 폴더의 화면 + portal 로그인 API
 *  - 그 외(task.brin.co.kr 등): 기존 Task Manager. /portal/* 는 메인 주소로 보낸다.
 */
import { onRequest as portalApi } from '../portal/functions/api/[[path]].js';

const HOME = 'home.brin.co.kr';
const isHome = (host) => host === HOME || host.startsWith('home.');

export async function onRequest(ctx) {
  const url = new URL(ctx.request.url);
  if (isHome(url.hostname)) {
    if (url.pathname.startsWith('/api/')) return portalApi(ctx);
    if (/^\/img\/[\w.-]+\.(webp|png|jpg|svg)$/.test(url.pathname)) {
      return ctx.env.ASSETS.fetch(new Request(new URL('/portal' + url.pathname, url), ctx.request));
    }
    if (url.pathname !== '/') return Response.redirect(`https://${url.host}/${url.search}`, 302);
    const res = await ctx.env.ASSETS.fetch(new Request(new URL('/portal/', url), { headers: ctx.request.headers }));
    const out = new Response(res.body, res);
    out.headers.set('cache-control', 'no-cache');
    out.headers.set('x-frame-options', 'DENY');
    out.headers.set('referrer-policy', 'strict-origin-when-cross-origin');
    return out;
  }
  if (url.pathname === '/portal' || url.pathname.startsWith('/portal/')) {
    return Response.redirect(`https://${HOME}/`, 302);
  }
  return ctx.next();
}
