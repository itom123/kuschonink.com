import type { EmailAuthRpc } from './glaud-auth.ts';
import { normalizeEmail } from './glaud-auth.ts';
import { cookieValue } from './glaud-email.ts';

const ORIGIN = 'https://sg-api.route.getag.org';
const PENDING = '__Secure-glaud_request';
const out = (data: unknown, status = 200, cookie?: string) => Response.json(data, { status, headers: {
  'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', ...(cookie ? { 'Set-Cookie': cookie } : {}),
} });
const pendingCookie = (value: string, age = 600) => `${PENDING}=${value}; Path=/glaud/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
export async function requestBody(request: Request) {
  const reader = request.body?.getReader(); if (!reader) throw new Error('bad-request');
  let text = '', size = 0; const decoder = new TextDecoder();
  try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length;
    if (size > 16384) { await reader.cancel(); throw new Error('too-large'); } text += decoder.decode(part.value, { stream: true }); }
  } finally { reader.releaseLock(); }
  const body = JSON.parse(text + decoder.decode());
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('bad-request');
  return body as Record<string, unknown>;
}
export interface AccessDeps {
  auth: EmailAuthRpc;
  fetch(request: Request): Promise<Response>;
  send(email: string, code: string): Promise<void>;
}
export async function serviceAccess(deps: Pick<AccessDeps, 'auth' | 'fetch'>, action: string, body?: unknown, email = 'site-admin@kuschonink.com', purpose: 'request' | 'site-admin' = 'site-admin') {
  const method = body === undefined ? 'GET' : 'POST', path = '/glaud/api/access/' + action;
  const raw = body === undefined ? '' : JSON.stringify(body);
  if (!deps.auth.glaudAction) throw new Error('access-unavailable');
  const proof = await deps.auth.glaudAction(email, purpose, method, path, raw);
  return deps.fetch(new Request(ORIGIN + path, { method, headers: {
    Origin: 'https://kuschonink.com', 'X-Glaud-Request': '1', 'X-Glaud-Email-Proof': proof,
    ...(body !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(new TextEncoder().encode(raw).length) } : {}),
  }, ...(body !== undefined ? { body: raw } : {}), signal: AbortSignal.timeout(20000) }));
}
export async function handleAccessRequest(request: Request, action: string, deps: AccessDeps) {
  if (request.method !== 'POST') return out({ error: 'method-not-allowed' }, 405);
  let body: Record<string, unknown>;
  try { body = await requestBody(request); } catch { return out({ error: 'bad-request' }, 400); }
  const email = normalizeEmail(body.email), name = typeof body.name === 'string' ? body.name.trim() : '', reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!email || !name || name.length > 60 || reason.length > 600 || /[\x00-\x08\x0b-\x1f]/.test(name + reason)) return out({ error: 'bad-request' }, 400);
  try {
    if (action === 'start') {
      const issued = await deps.auth.glaudRequestIssue?.(email);
      if (!issued) return out({ error: 'wait' }, 429);
      await deps.send(email, issued.code);
      return out({ status: 'code-requested' }, 200, pendingCookie(issued.challenge));
    }
    if (action !== 'verify') return out({ error: 'not-found' }, 404);
    const verified = await deps.auth.glaudRequestVerify?.(email, cookieValue(request, PENDING), String(body.code || '').trim());
    if (!verified) return out({ error: 'invalid-code' }, 401);
    const result = await serviceAccess(deps, 'submit', { email, name, reason }, email, 'request');
    const value = await result.json();
    return out(value, result.status, pendingCookie('', 0));
  } catch { return out({ error: 'service-unavailable' }, 503); }
}

export async function manageAccess(action: string, body: Record<string, unknown> | undefined, deps: Pick<AccessDeps, 'auth' | 'fetch'> & { approveEmail(email: string): Promise<void> }) {
  try {
    if (action !== 'retry') {
      const response = await serviceAccess(deps, action, body);
      const value = await response.json() as Record<string, unknown>;
      if (!response.ok || action !== 'decision' || body?.decision !== 'approve') return out(value, response.status);
    }
    const claimResponse = await serviceAccess(deps, 'delivery-claim', { id: body?.id });
    const claim = await claimResponse.json() as { send?: boolean; email?: string; claim?: string; notification?: string; error?: string };
    if (!claimResponse.ok) return out({ error: claim.error }, claimResponse.status);
    if (!claim.send) return out({ status: 'approved', notification: claim.notification });
    let sent = false;
    try { await deps.approveEmail(claim.email!); sent = true; } catch { /* access remains granted; owner can retry delivery */ }
    let ack: Response;
    try { ack = await serviceAccess(deps, 'delivery-result', { id: body?.id, claim: claim.claim, ok: sent }); }
    catch { return out({ status: 'approved', notification: 'unknown' }); }
    if (!ack.ok) return out({ status: 'approved', notification: 'unknown' });
    return out({ status: 'approved', notification: sent ? 'sent' : 'failed' });
  } catch { return out({ error: 'service-unavailable' }, 503); }
}
