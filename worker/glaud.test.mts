import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleGlaud, isGlaudPath, type GlaudDeps } from './glaud.ts';

const base = 'https://kuschonink.com/glaud/app/';
const request = (path = '', init: RequestInit = {}) => new Request(base + path, init);
const mutation = { 'Origin': 'https://kuschonink.com', 'X-Glaud-Request': '1' };
const deps: GlaudDeps = { fetch: async () => new Response('ok') };

test('Glaud routes are bounded', () => {
  assert.ok(isGlaudPath('/glaud/app/'));
  assert.ok(!isGlaudPath('/glaud/application'));
  assert.ok(!isGlaudPath('/glaud'));
});
test('browser entry redirects to a stable relative asset base', async () => {
  const r = await handleGlaud(new Request(base.slice(0, -1)), deps);
  assert.equal(r.status, 308);
  assert.equal(r.headers.get('Location'), base);
});
test('cross-site mutations and preview origins are refused', async () => {
  assert.equal((await handleGlaud(request('api/auth/start', { method: 'POST' }), deps)).status, 403);
  assert.equal((await handleGlaud(new Request('https://evil.test/glaud/app/'), deps)).status, 403);
  assert.equal((await handleGlaud(request('api/auth/start', { method: 'POST', headers: { ...mutation, Origin: 'https://evil.test' } }), deps)).status, 403);
});
test('only the fixed origin and Glaud cookies are forwarded', async () => {
  const token = 'a'.repeat(64);
  let seen: Request | undefined;
  const r = await handleGlaud(request('api/jobs', { headers: {
    Cookie: `other=private; __Secure-glaud_session=${token}`,
    Authorization: 'Bearer secret', 'X-Glaud-Web-Cookie': 'forged', 'X-Forwarded-For': 'forged',
  } }), { fetch: async req => { seen = req; return Response.json({ jobs: [] }); } });
  assert.equal(r.status, 200);
  assert.equal(seen!.url, 'https://sg-api.route.getag.org/glaud/api/jobs');
  assert.equal(seen!.headers.get('X-Glaud-Web-Cookie'), `__Secure-glaud_session=${token}`);
  for (const key of ['Cookie', 'Authorization', 'X-Forwarded-For']) assert.equal(seen!.headers.get(key), null);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.match(r.headers.get('Content-Security-Policy')!, /'self'/);
});
test('sign-in cookie and download filenames are passed back', async () => {
  const r = await handleGlaud(request('api/auth/start', { method: 'POST', headers: mutation, body: '{}' }), {
    fetch: async () => new Response('{}', { headers: {
      'Set-Cookie': '__Secure-glaud_pending=' + 'b'.repeat(64) + '; Secure; HttpOnly; Path=/glaud/',
      'Content-Disposition': 'attachment; filename="test.txt"',
    } }),
  });
  assert.match(r.headers.get('Set-Cookie')!, /^__Secure-glaud_pending=/);
  assert.match(r.headers.get('Content-Disposition')!, /test.txt/);
});
test('login throttling, body bounds and narrow paths are enforced', async () => {
  assert.equal((await handleGlaud(request('api/auth/start', { method: 'POST', headers: mutation }), { ...deps, allow: async () => false })).status, 429);
  assert.equal((await handleGlaud(request('api/auth/start', { method: 'POST', headers: { ...mutation, 'Content-Length': '70000' } }), deps)).status, 413);
  assert.equal((await handleGlaud(request('static/private.env'), deps)).status, 404);
  assert.equal((await handleGlaud(request('api/jobs', { method: 'OPTIONS' }), deps)).status, 405);
});
test('uploads stream bytes to the fixed endpoint', async () => {
  const bytes = 'x'.repeat(100000);
  const r = await handleGlaud(request('api/uploads/' + 'a'.repeat(32), {
    method: 'PUT', body: bytes, headers: { ...mutation, 'X-Upload-Offset': '0' },
  }), { fetch: async req => {
    assert.equal(await req.text(), bytes);
    assert.equal(req.headers.get('X-Upload-Offset'), '0');
    return Response.json({ offset: bytes.length });
  } });
  assert.equal(r.status, 200);
});
test('timestamped job IDs, edits and exports reach the origin unchanged', async () => {
  const job = '20261203T004801Z-e518f3';
  const seen: string[] = [];
  const proxy: GlaudDeps = { fetch: async req => { seen.push(req.url); return Response.json({ ok: true }); } };
  for (const path of [`api/jobs/${job}`, `api/jobs/${job}/export?format=md`]) {
    assert.equal((await handleGlaud(request(path), proxy)).status, 200);
  }
  assert.equal((await handleGlaud(request(`api/jobs/${job}/speakers`, { method: 'POST', headers: mutation, body: '{}' }), proxy)).status, 200);
  assert.deepEqual(seen, [
    `https://sg-api.route.getag.org/glaud/api/jobs/${job}`,
    `https://sg-api.route.getag.org/glaud/api/jobs/${job}/export?format=md`,
    `https://sg-api.route.getag.org/glaud/api/jobs/${job}/speakers`,
  ]);
});
test('origin failure gives an actionable service error', async () => {
  const r = await handleGlaud(request('api/me'), { fetch: async () => { throw new Error('offline'); } });
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: 'service-unavailable' });
  const tls = await handleGlaud(request('api/me'), { fetch: async () => new Response('error code: 525', { status: 525 }) });
  assert.equal(tls.status, 503);
  assert.deepEqual(await tls.json(), { error: 'service-unavailable' });
});
