import test from 'node:test';
import assert from 'node:assert/strict';
import { GlaudAuthCore, type AuthStore, type EmailAuthRpc } from './glaud-auth.ts';
import { handleAccessRequest, manageAccess, serviceAccess } from './glaud-access.ts';
import { handleGlaud } from './glaud.ts';
class Store implements AuthStore {
  values = new Map<string, unknown>();
  async get<T>(key: string) { return structuredClone(this.values.get(key)) as T; }
  async put(key: string, value: unknown) { this.values.set(key, structuredClone(value)); }
  async delete(key: string) { return this.values.delete(key); }
  async list<T>({ prefix }: { prefix: string }) { return new Map([...this.values].filter(([key]) => key.startsWith(prefix))) as Map<string, T>; }
}
function fixture() {
  const core = new GlaudAuthCore(new Store()); let code = '', sent = 0;
  const auth: EmailAuthRpc = { glaudPublicKey: () => core.publicKey(), glaudProof: (email, purpose) => core.proof(email, purpose),
    glaudIssue: email => core.issue(email), glaudVerify: (email, id, code) => core.verify(email, id, code), glaudSession: token => core.session(token),
    glaudEnd: token => core.end(token), glaudSweep: () => core.sweep(), glaudAction: (...args) => core.action(...args),
    glaudRequestIssue: email => core.issue(email, 'request'), glaudRequestVerify: (email, id, code) => core.verify(email, id, code, 'request') };
  return { core, auth, send: async (_: string, value: string) => { code = value; sent++; }, code: () => code, sent: () => sent };
}
const email = 'requester@example.test';
const body = { email, name: 'Applicant', reason: 'Research' };
const request = (data: unknown, cookie = '') => new Request('https://kuschonink.com/glaud/app/api/access/request/start', {
  method: 'POST', headers: { Origin: 'https://kuschonink.com', 'X-Glaud-Request': '1', Cookie: cookie }, body: JSON.stringify(data) });
const decode = (proof: string) => JSON.parse(Buffer.from(proof.split('.')[0], 'base64url').toString());

test('request codes cannot sign in; request verification creates no member session', async () => {
  const f = fixture(), issued = (await f.core.issue(email, 'request'))!;
  assert.equal(await f.core.verify(email, issued.challenge, issued.code), null);
  const receipt = await f.core.verify(email, issued.challenge, issued.code, 'request'); assert.ok(receipt);
  assert.equal(await f.core.session(receipt), null);
  assert.equal(await f.core.verify(email, issued.challenge, issued.code, 'request'), null);
});
test('verified request uses its browser cookie and only the verified email, without a login cookie', async () => {
  const f = fixture(), calls: Request[] = [];
  const deps = { auth: f.auth, send: f.send, fetch: async (request: Request) => { calls.push(request); return Response.json({ status: 'pending' }); } };
  const start = await handleAccessRequest(request(body), 'start', deps);
  assert.equal(start.status, 200); assert.equal(f.sent(), 1);
  const cookie = start.headers.get('Set-Cookie')!.split(';')[0];
  assert.match(cookie, /^__Secure-glaud_request=/); assert.equal(start.headers.get('Set-Cookie')!.includes('glaud_email='), false);
  assert.equal((await handleAccessRequest(request({ ...body, code: f.code() }), 'verify', deps)).status, 401);
  const verified = await handleAccessRequest(request({ ...body, code: f.code() }, cookie), 'verify', deps);
  assert.equal(verified.status, 200); assert.deepEqual(await verified.json(), { status: 'pending' });
  const claims = decode(calls[0].headers.get('X-Glaud-Email-Proof')!);
  assert.equal(claims.purpose, 'request'); assert.equal(claims.email, email);
  assert.equal(claims.path, '/glaud/api/access/submit');
});
test('action signatures bind the exact request body, method and target', async () => {
  const f = fixture(); let upstream: Request | undefined;
  await serviceAccess({ auth: f.auth, fetch: async req => { upstream = req; return Response.json({}); } }, 'capacity', { limit: 4 });
  const claims = decode(upstream!.headers.get('X-Glaud-Email-Proof')!);
  assert.equal(claims.purpose, 'site-admin'); assert.equal(claims.method, 'POST'); assert.equal(claims.path, '/glaud/api/access/capacity');
  assert.equal(claims.digest, Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(await upstream!.text()))).toString('hex'));
});
test('the public proxy never exposes owner management routes, even with a forged header', async () => {
  const f = fixture(); let calls = 0;
  const result = await handleGlaud(new Request('https://kuschonink.com/glaud/app/api/access/overview', { headers: { 'X-Glaud-Email-Proof': 'forged' } }),
    { fetch: async () => { calls++; return Response.json({}); }, email: { auth: f.auth, send: f.send } });
  assert.equal(result.status, 404); assert.equal(calls, 0);
});
test('approval sends only to the server registry address; rejection sends nothing', async () => {
  const f = fixture(); const actions: string[] = [], recipients: string[] = [];
  const deps = { auth: f.auth, approveEmail: async (email: string) => { recipients.push(email); }, fetch: async (req: Request) => {
    const action = new URL(req.url).pathname.split('/').pop()!; actions.push(action);
    return Response.json(action === 'delivery-claim' ? { send: true, email, claim: 'a'.repeat(32) } : { status: 'approved' });
  } };
  const approved = await manageAccess('decision', { id: 'r1', decision: 'approve', email: 'attacker@example.test' }, deps);
  assert.equal((await approved.json() as any).notification, 'sent'); assert.deepEqual(recipients, [email]);
  actions.length = 0; recipients.length = 0;
  await manageAccess('decision', { id: 'r2', decision: 'reject' }, deps);
  assert.deepEqual(actions, ['decision']); assert.deepEqual(recipients, []);
});
test('mail failure keeps access granted; sent or leased notifications are not sent twice', async () => {
  const f = fixture(); let ack: any;
  const deps = { auth: f.auth, approveEmail: async () => { throw new Error('mail-down'); }, fetch: async (req: Request) => {
    const action = new URL(req.url).pathname.split('/').pop();
    if (action === 'delivery-claim') return Response.json({ send: true, email, claim: 'c'.repeat(32) });
    if (action === 'delivery-result') ack = await req.json();
    return Response.json({ status: 'approved' });
  } };
  const result = await manageAccess('decision', { id: 'r1', decision: 'approve' }, deps);
  assert.deepEqual(await result.json(), { status: 'approved', notification: 'failed' }); assert.equal(ack.ok, false);
  const sent = await manageAccess('retry', { id: 'r1' }, { ...deps, fetch: async () => Response.json({ send: false, notification: 'sent' }) });
  assert.deepEqual(await sent.json(), { status: 'approved', notification: 'sent' });
});
