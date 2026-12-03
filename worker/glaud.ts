/** Same-origin entrance to the existing Glaud service. No bot credentials live here. */
import { cookieValue, EMAIL_COOKIE, handleGlaudEmail, type GlaudEmailDeps } from './glaud-email.ts';
import { handleAccessRequest } from './glaud-access.ts';
const PREFIX = '/glaud/app/';
// Glaud's tunnel terminates in Singapore. Use its fixed regional hostname;
// the shared connect hostname follows the fleet's changing API DNS route.
const UPSTREAM = 'https://sg-api.route.getag.org';
const HOSTS = new Set(['kuschonink.com', 'www.kuschonink.com']);
const COOKIES = new Set(['__Secure-glaud_session', '__Secure-glaud_pending']);

export const isGlaudPath = (path: string) => path === '/glaud/app' || path.startsWith(PREFIX);
export interface GlaudDeps {
  fetch(request: Request): Promise<Response>;
  allow?(key: string): Promise<boolean>;
  email?: Omit<GlaudEmailDeps, 'eligible'>;
  requestSend?(email: string, code: string): Promise<void>;
}
const error = (status: number, code: string) => Response.json({ error: code }, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
});

export async function handleGlaud(request: Request, deps: GlaudDeps): Promise<Response> {
  const url = new URL(request.url);
  if (!HOSTS.has(url.hostname) || url.protocol !== 'https:') return error(403, 'invalid-host');
  if (url.pathname === '/glaud/app') return Response.redirect(`${url.origin}${PREFIX}`, 308);
  if (!url.pathname.startsWith(PREFIX)) return error(404, 'not-found');
  const path = url.pathname.slice(PREFIX.length);
  if (!/^(?:$|static\/(?:index\.html|app\.js|style\.css|favicon\.svg|icon\.svg)$|api\/[A-Za-z0-9/_-]+$|dl\/[A-Za-z0-9_.-]+$)/.test(path)) {
    return error(404, 'not-found');
  }
  const read = ['GET', 'HEAD'].includes(request.method);
  if (!read && !['POST', 'PUT', 'DELETE'].includes(request.method)) return error(405, 'method-not-allowed');
  if (!read && (request.headers.get('Origin') !== url.origin || request.headers.get('X-Glaud-Request') !== '1')) {
    return error(403, 'invalid-origin');
  }
  if (/^(?:api\/auth\/(?:start|email\/(?:start|verify))|api\/access\/request\/(?:start|verify))$/.test(path) && deps.allow && !await deps.allow(request.headers.get('CF-Connecting-IP') || 'unknown')) {
    return error(429, 'busy');
  }
  const length = request.headers.get('Content-Length');
  const limit = request.method === 'PUT' && /^api\/uploads\/[a-f0-9]{32}$/.test(path) ? 4 * 1024 * 1024 : 64 * 1024;
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) return error(413, 'too-large');
  if (path.startsWith('api/access/')) {
    if (!['api/access/request/start', 'api/access/request/verify'].includes(path)) return error(404, 'not-found');
    if (!deps.email) return error(503, 'email-unavailable');
    return handleAccessRequest(request, path.split('/').pop()!, { auth: deps.email.auth, fetch: deps.fetch, send: deps.requestSend || deps.email.send });
  }
  if (path.startsWith('api/auth/email/')) {
    const action = path.slice('api/auth/email/'.length);
    if (!['key', 'start', 'verify'].includes(action)) return error(404, 'not-found');
    if (!deps.email) return error(503, 'email-unavailable');
    return handleGlaudEmail(request, action, { ...deps.email, eligible: async proof => {
      const response = await deps.fetch(new Request(`${UPSTREAM}/glaud/api/auth/email/eligible`, { method: 'POST',
        headers: { Origin: url.origin, 'X-Glaud-Request': '1', 'X-Glaud-Email-Proof': proof,
          'Content-Type': 'application/json', 'Content-Length': '2' },
        body: '{}', signal: AbortSignal.timeout(15000) }));
      if (!response.ok) throw new Error('admission-unavailable');
      return (await response.json() as { allowed?: boolean }).allowed === true;
    } });
  }
  if (path === 'api/auth/logout' && deps.email && cookieValue(request, EMAIL_COOKIE)) {
    return handleGlaudEmail(request, 'logout', deps.email as GlaudEmailDeps);
  }
  const headers = new Headers();
  headers.set('X-Glaud-Browser', '1');
  for (const name of ['Content-Type', 'Content-Length', 'X-Telegram-Init-Data', 'X-Upload-Offset', 'X-Glaud-Request']) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // Caddy strips Cookie. Forward only Glaud's opaque cookies in a separate
  // header; unrelated site cookies and caller-supplied proxy headers stop here.
  const cookie = (request.headers.get('Cookie') || '').split(';').map(v => v.trim()).filter(v => {
    const [key, value] = v.split('=');
    return COOKIES.has(key) && /^[a-f0-9]{64}$/.test(value || '');
  }).join('; ');
  if (cookie) headers.set('X-Glaud-Web-Cookie', cookie);
  if (!read) headers.set('Origin', url.origin);
  const nativeToken = cookieValue(request, EMAIL_COOKIE);
  if (nativeToken && deps.email) {
    const proof = await deps.email.auth.glaudSession(nativeToken);
    if (!proof) {
      const response = error(401, 'unauthorized');
      response.headers.set('Set-Cookie', '__Secure-glaud_email=; Path=/glaud/; Max-Age=0; Secure; HttpOnly; SameSite=Lax');
      return response;
    }
    headers.set('X-Glaud-Email-Proof', proof);
  }
  try {
    const upstream = await deps.fetch(new Request(`${UPSTREAM}/glaud/${path}${url.search}`, {
      method: request.method, headers, body: read ? undefined : request.body,
      redirect: 'manual', signal: AbortSignal.timeout(60000),
      ...(!read && request.body ? { duplex: 'half' } : {}),
    }));
    if (upstream.status >= 500) return error(503, 'service-unavailable');
    const out = new Headers();
    for (const name of ['Content-Type', 'Content-Disposition', 'Content-Length']) {
      const value = upstream.headers.get(name);
      if (value !== null) out.set(name, value);
    }
    const setCookie = upstream.headers.get('Set-Cookie');
    if (setCookie && /^__Secure-glaud_(session|pending)=/.test(setCookie)) out.set('Set-Cookie', setCookie);
    if (nativeToken && upstream.status === 401) out.append('Set-Cookie', '__Secure-glaud_email=; Path=/glaud/; Max-Age=0; Secure; HttpOnly; SameSite=Lax');
    out.set('Cache-Control', 'no-store');
    out.set('Referrer-Policy', 'no-referrer');
    out.set('X-Content-Type-Options', 'nosniff');
    out.set('X-Robots-Tag', 'noindex, nofollow');
    out.set('Content-Security-Policy', "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
    return new Response(upstream.body, { status: upstream.status, headers: out });
  } catch {
    return error(503, 'service-unavailable');
  }
}
