import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GlaudAuthCore, type AuthStore, type EmailAuthRpc } from './glaud-auth.ts';
import { handleGlaudEmail } from './glaud-email.ts';
import { handleGlaud } from './glaud.ts';

class Memory implements AuthStore {
  values = new Map<string, unknown>();
  async get<T>(key: string) { return structuredClone(this.values.get(key)) as T | undefined; }
  async put(key: string, value: unknown) { this.values.set(key, structuredClone(value)); }
  async delete(key: string) { return this.values.delete(key); }
  async list<T>({ prefix }: { prefix: string }) { return new Map([...this.values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value) as T])); }
}
const rpc = (core: GlaudAuthCore): EmailAuthRpc => ({ glaudPublicKey: () => core.publicKey(), glaudProof: (email, purpose) => core.proof(email, purpose),
  glaudIssue: email => core.issue(email), glaudVerify: (email, challenge, code) => core.verify(email, challenge, code),
  glaudSession: token => core.session(token), glaudEnd: token => core.end(token), glaudSweep: () => core.sweep() });
const address = 'member@example.test';
const makeRequest = (body: unknown, cookie = '') => new Request('https://kuschonink.com/glaud/app/api/auth/email/start', {
  method: 'POST', headers: { Origin: 'https://kuschonink.com', 'X-Glaud-Request': '1', Cookie: cookie }, body: JSON.stringify(body),
});

test('email code is single-use, browser-bound and stored without plaintext', async () => {
  const store = new Memory(), auth = new GlaudAuthCore(store);
  const issued = (await auth.issue(address))!;
  assert.match(issued.code, /^\d{8}$/);
  assert.equal(await auth.verify(address, 'a'.repeat(64), issued.code), null);
  const [code] = [...(await store.list<{ hash: string; code?: string }>({ prefix: 'glaud:code:' })).values()];
  assert.ok(code.hash); assert.equal(code.code, undefined);
  const results = await Promise.all([auth.verify(address, issued.challenge, issued.code), auth.verify(address, issued.challenge, issued.code)]);
  assert.equal(results.filter(Boolean).length, 1);
  const token = results.find(Boolean)!;
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.ok(await auth.session(token));
  await auth.end(token);
  assert.equal(await auth.session(token), null);
});
test('five incorrect guesses invalidate a code; code and session expiry are enforced', async () => {
  let now = 1000000; const auth = new GlaudAuthCore(new Memory(), () => now);
  const issued = (await auth.issue(address))!;
  const wrong = issued.code === '00000000' ? '11111111' : '00000000';
  for (let n = 0; n < 5; n++) assert.equal(await auth.verify(address, issued.challenge, wrong), null);
  assert.equal(await auth.verify(address, issued.challenge, issued.code), null);
  now += 61000;
  const expired = (await auth.issue(address))!; now += 601000;
  assert.equal(await auth.verify(address, expired.challenge, expired.code), null);
  const fresh = (await auth.issue(address))!;
  const token = (await auth.verify(address, fresh.challenge, fresh.code))!;
  now += 7 * 86400000 + 1;
  assert.equal(await auth.session(token), null);
});
test('resend cooldown and hourly delivery cap are bounded', async () => {
  let now = 1000000; const auth = new GlaudAuthCore(new Memory(), () => now);
  for (let n = 0; n < 6; n++) { assert.ok(await auth.issue(address)); assert.equal(await auth.issue(address), null); now += 61000; }
  assert.equal(await auth.issue(address), null);
  now += 3600000; assert.ok(await auth.issue(address));
});
test('signing key survives an object restart and assertions have a short audience-bound life', async () => {
  const store = new Memory(), first = new GlaudAuthCore(store);
  const pem = await first.publicKey();
  assert.equal(await new GlaudAuthCore(store).publicKey(), pem);
  const proof = await first.proof(address, 'admission'), [payload, signature] = proof.split('.');
  const content = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.deepEqual([content.iss, content.aud, content.purpose, content.exp - content.iat], ['glaud-email', 'glaud-api', 'admission', 60]);
  const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
  const publicKey = await crypto.subtle.importKey('spki', der, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, publicKey, Buffer.from(signature, 'base64url'), new TextEncoder().encode(payload)));
});
test('unlisted email gets a generic response without any delivery', async () => {
  const auth = rpc(new GlaudAuthCore(new Memory())); let sent = 0;
  const deps = { auth, eligible: async () => false, send: async () => { sent++; } };
  const response = await handleGlaudEmail(makeRequest({ email: address }), 'start', deps);
  assert.equal(response.status, 200); assert.equal(sent, 0);
  assert.deepEqual(await response.json(), { status: 'code-requested', expires_in: 600, retry_after: 60 });
});
test('invited email signs in, sets HttpOnly cookies, and delivery failures stay explicit', async () => {
  const auth = rpc(new GlaudAuthCore(new Memory())); let code = '';
  const deps = { auth, eligible: async () => true, send: async (_email: string, issued: string) => { code = issued; } };
  const start = await handleGlaudEmail(makeRequest({ email: address }), 'start', deps);
  const pending = start.headers.getSetCookie()[0].split(';')[0];
  assert.match(pending, /^__Secure-glaud_email_pending=/);
  const verified = await handleGlaudEmail(makeRequest({ email: address, code }, pending), 'verify', deps);
  assert.equal(verified.status, 200);
  assert.match(verified.headers.getSetCookie()[0], /Secure; HttpOnly; SameSite=Lax/);
  const cookie = verified.headers.getSetCookie()[0].split(';')[0];
  const end = await handleGlaudEmail(makeRequest({}, cookie), 'logout', deps);
  assert.equal(end.headers.getSetCookie().length, 4);
  const failed = await handleGlaudEmail(makeRequest({ email: 'other@example.test' }), 'start', { ...deps, send: async () => { throw new Error('offline'); } });
  assert.equal(failed.status, 503);
});
test('proxy strips forged identity proofs and makes the browser independent of Telegram scripts', async () => {
  let seen: Request | undefined;
  const core = new GlaudAuthCore(new Memory()), auth = rpc(core);
  const issued = (await core.issue(address))!, token = (await core.verify(address, issued.challenge, issued.code))!;
  const response = await handleGlaud(new Request('https://kuschonink.com/glaud/app/api/me', { headers: {
    Cookie: '__Secure-glaud_email=' + token, 'X-Glaud-Email-Proof': 'forged',
  } }), { email: { auth, send: async () => {} }, fetch: async request => { seen = request; return Response.json({ allowed: true }); } });
  assert.equal(response.status, 200); assert.equal(seen!.headers.get('X-Glaud-Browser'), '1');
  assert.notEqual(seen!.headers.get('X-Glaud-Email-Proof'), 'forged');
  assert.equal(seen!.headers.get('Cookie'), null);
  const expired = await handleGlaud(new Request('https://kuschonink.com/glaud/app/api/me', { headers: { Cookie: '__Secure-glaud_email=' + 'f'.repeat(64) } }),
    { email: { auth, send: async () => {} }, fetch: async () => { throw new Error('must not reach origin'); } });
  assert.equal(expired.status, 401); assert.match(expired.headers.get('Set-Cookie')!, /Max-Age=0/);
});
test('expired authentication state is swept while the public signing key is retained', async () => {
  let now = 1000000; const store = new Memory(), auth = new GlaudAuthCore(store, () => now);
  const key = await auth.publicKey(); await auth.issue(address); now += 3600001;
  assert.ok(await auth.sweep());
  assert.equal((await store.list({ prefix: 'glaud:code:' })).size, 0);
  assert.equal(await auth.publicKey(), key);
});
