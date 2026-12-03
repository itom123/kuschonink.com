import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractNaming } from './naming-ag.ts';

const origin = 'https://kuschonink.com';
const citation = 'Rowan, Alex. An Example: Studies in Ink. 2001.';
const parts = { family: 'Rowan', given: 'Alex', title: 'An Example: Studies in Ink', year: '2001' };
const request = (data: unknown, init: RequestInit = {}) => new Request(origin + '/extract', {
  method: 'POST', body: JSON.stringify(data), ...init,
  headers: { Origin: origin, 'Content-Type': 'application/json', ...init.headers },
});
const reply = (value: unknown, reason = 'stop') => Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: reason }] });
const deps = () => ({ siteKey: 'test-site-credential', allow: async () => true, fetch: async () => reply(parts) });

test('only an explicit, validated citation reaches AG and no site request metadata is forwarded', async () => {
  let calls = 0;
  const response = await extractNaming(request({ citation, key: 'ignored-test-key' }, { headers: { Cookie: 'admin=session', 'X-Forwarded-For': 'local' } }), {
    ...deps(), fetch: async (url, init) => {
      ++calls;
      assert.equal(url, 'https://api.getag.org/v1/chat/completions');
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal);
      assert.equal(init.method, 'POST');
      const headers = new Headers(init.headers);
      assert.deepEqual([...headers.keys()].sort(), ['authorization', 'content-type']);
      assert.equal(headers.get('Authorization'), 'Bearer test-site-credential');
      const body = JSON.parse(String(init.body));
      assert.equal(body.model, 'gpt-5.6-terra');
      assert.equal(body.max_completion_tokens, 250);
      assert.equal(body.messages.length, 2);
      assert.deepEqual(body.messages[1], { role: 'user', content: citation });
      assert.doesNotMatch(String(init.body), /test-site-credential|ignored-test-key|admin=session/);
      return reply(parts);
    },
  });
  assert.equal(calls, 1);
  assert.match(response.headers.get('Cache-Control')!, /no-store/);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), parts);
});

test('input, same-origin and configuration errors consume no rate-limit or provider calls', async () => {
  let checks = 0;
  let calls = 0;
  const disabled = { allow: async () => { checks++; return true; }, fetch: async () => { calls++; return reply(parts); } };
  const cases: [Request, number, string][] = [
    [new Request(origin + '/extract'), 405, 'method-not-allowed'],
    [request({ citation }, { headers: { Origin: 'https://example.org' } }), 403, 'invalid-origin'],
    [request({ citation }, { headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403, 'invalid-origin'],
    [request({ citation }, { headers: { 'Content-Type': 'text/plain' } }), 415, 'invalid-content-type'],
    [request({ citation }, { body: '{' }), 400, 'invalid-input'],
    [request({ citation: 'a'.repeat(1500) }), 413, 'citation-too-long'],
    [request({ citation: 'a'.repeat(12000) }), 413, 'body-too-large'],
    [request({ citation: '   ' }), 400, 'invalid-input'],
    [request({ citation, model: 'caller-choice' }), 400, 'invalid-input'],
    [request({ citation, key: {} }), 400, 'invalid-input'],
    [request({ citation, key: 'bad\nheader' }), 400, 'invalid-key'],
    [request({ citation }), 503, 'key-required'],
  ];
  for (const [req, status, error] of cases) {
    const res = await extractNaming(req, disabled);
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), { error });
    assert.match(res.headers.get('Cache-Control')!, /no-store/);
  }
  assert.equal(checks, 0);
  assert.equal(calls, 0);
});

test('a per-request AG key can extract partial metadata without retaining it', async () => {
  const partial = { family: '', given: '', title: '山水', year: '' };
  const res = await extractNaming(request({ citation: '《山水》', key: 'test-browser-key' }), {
    allow: async () => true, model: 'configured-model', fetch: async (_, init) => {
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-browser-key');
      assert.equal(JSON.parse(String(init?.body)).model, 'configured-model');
      return reply(partial);
    },
  });
  assert.deepEqual(await res.json(), partial);
  const next = await extractNaming(request({ citation }), { ...deps(), siteKey: '' });
  assert.equal(next.status, 503);
});

test('a limited call stops before AG and an upstream failure is never retried or echoed', async () => {
  let calls = 0;
  const upstream = async () => { calls++; return new Response('private provider diagnostic', { status: 401 }); };
  let res = await extractNaming(request({ citation }), { ...deps(), allow: async () => false, fetch: upstream });
  assert.deepEqual(await res.json(), { error: 'rate-limited' });
  assert.equal(calls, 0);
  res = await extractNaming(request({ citation }), { ...deps(), fetch: upstream });
  assert.deepEqual(await res.json(), { error: 'key-rejected' });
  assert.equal(calls, 1);
  res = await extractNaming(request({ citation }), { ...deps(), fetch: async () => { throw Error('untrusted diagnostic'); } });
  assert.deepEqual(await res.json(), { error: 'provider-unavailable' });
});

test('incomplete, malformed or invented output never becomes bibliographic metadata', async () => {
  for (const upstream of [
    reply(parts, 'length'), reply({ ...parts, title: 'Invented' }), reply({ ...parts, year: '01' }),
    reply({ ...parts, extra: 'out of schema' }), reply({ family: '', given: '', title: '', year: '' }),
    reply({ ...parts, title: ['a list'] }), new Response('x'.repeat(20000)), new Response('plain text'),
    Response.json({ choices: [] }), Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'not JSON' } }] }),
  ]) {
    const res = await extractNaming(request({ citation }), { ...deps(), fetch: async () => upstream });
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { error: 'unreadable-citation' });
  }
});
