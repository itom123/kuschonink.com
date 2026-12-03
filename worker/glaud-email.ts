import { normalizeEmail, type EmailAuthRpc } from './glaud-auth.ts';

export const EMAIL_COOKIE = '__Secure-glaud_email';
const PENDING_COOKIE = '__Secure-glaud_email_pending';
export interface GlaudEmailDeps {
  auth: EmailAuthRpc;
  eligible(proof: string): Promise<boolean>;
  send(email: string, code: string): Promise<void>;
}
export const cookieValue = (request: Request, name: string) => {
  const matches = (request.headers.get('Cookie') || '').split(';').map(s => s.trim()).filter(s => s.startsWith(name + '='));
  const value = matches.length === 1 ? matches[0].slice(name.length + 1) : '';
  return /^[a-f0-9]{64}$/.test(value) ? value : '';
};
const cookie = (name: string, value: string, age: number) => `${name}=${value}; Path=/glaud/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
function reply(body: unknown, status = 200, cookies: string[] = []) {
  const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Content-Type': 'application/json; charset=utf-8' });
  for (const value of cookies) headers.append('Set-Cookie', value);
  return new Response(JSON.stringify(body), { status, headers });
}
async function body(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('body');
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.length;
      if (size > 16384) { await reader.cancel(); throw new Error('body'); } chunks.push(next.value); }
  } finally { reader.releaseLock(); }
  const all = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
  const value = JSON.parse(new TextDecoder().decode(all));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body');
  return value;
}

/** The parent proxy has already checked host, Origin, method and rate limit. */
export async function handleGlaudEmail(request: Request, action: string, deps: GlaudEmailDeps): Promise<Response> {
  if (action === 'key' && request.method === 'GET') return reply({ public_key: await deps.auth.glaudPublicKey() });
  if (request.method !== 'POST') return reply({ error: 'method-not-allowed' }, 405);
  let data: Record<string, unknown>;
  try { data = await body(request); } catch { return reply({ error: 'bad-request' }, 400); }
  if (action === 'logout') {
    await deps.auth.glaudEnd(cookieValue(request, EMAIL_COOKIE));
    return reply({ status: 'signed-out' }, 200, [EMAIL_COOKIE, PENDING_COOKIE, '__Secure-glaud_session', '__Secure-glaud_pending'].map(name => cookie(name, '', 0)));
  }
  const email = normalizeEmail(data.email);
  if (!email) return reply({ error: 'bad-email' }, 400);
  if (action === 'start') {
    try {
      const allowed = await deps.eligible(await deps.auth.glaudProof(email, 'admission'));
      const issued = allowed ? await deps.auth.glaudIssue(email) : null;
      if (issued) await deps.send(email, issued.code);
      // Eligible and unlisted addresses receive the same browser response.
      // Never send an email to an address absent from the service's invitation list.
      const pending = issued?.challenge || cookieValue(request, PENDING_COOKIE) || [...crypto.getRandomValues(new Uint8Array(32))].map(n => n.toString(16).padStart(2, '0')).join('');
      return reply({ status: 'code-requested', expires_in: 600, retry_after: 60 }, 200, [cookie(PENDING_COOKIE, pending, 600)]);
    } catch { return reply({ error: 'email-unavailable' }, 503); }
  }
  if (action === 'verify') {
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    try {
      if (!await deps.eligible(await deps.auth.glaudProof(email, 'admission'))) return reply({ error: 'invalid-code' }, 401);
      const token = await deps.auth.glaudVerify(email, cookieValue(request, PENDING_COOKIE), code);
      return token ? reply({ status: 'signed-in' }, 200, [cookie(EMAIL_COOKIE, token, 7 * 86400), cookie(PENDING_COOKIE, '', 0)])
        : reply({ error: 'invalid-code' }, 401);
    } catch { return reply({ error: 'email-unavailable' }, 503); }
  }
  return reply({ error: 'not-found' }, 404);
}
