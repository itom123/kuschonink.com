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
      assert.equal(body.model, 'gpt-5.6-luna');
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

test('native-script author divisions, complete given names, punctuation and dated editions survive extraction', async () => {
  const cases = [
    ['王，小明：《书名：画与字》，２０００年。', '王', '小明', '书名：画与字', '2000'],
    ['姓：歐陽，名：子涵。《墨與紙》。二零零五年。', '歐陽', '子涵', '墨與紙', '2005'],
    ['山田　さくら「庭の本：花と雨」二〇一六年。', '山田', 'さくら', '庭の本：花と雨', '2016'],
    ['김 민수 지음. 『글과 그림』, ２０２０년.', '김', '민수', '글과 그림', '2020'],
    ['佐藤ミナ著『冬の記録』２０２１年。', '佐藤ミナ', '', '冬の記録', '2021'],
  ];
  for (const [printed, family, given, title, year] of cases) {
    const expected = { family, given, title, year };
    const res = await extractNaming(request({ citation: printed }), { ...deps(), fetch: async () => reply(expected) });
    assert.equal(res.status, 200, printed);
    assert.deepEqual(await res.json(), expected);
  }
});

test('a continuous credit supplies no boundary for inventing given names', async () => {
  for (const [printed, family, given, title] of [
    ['歐陽子涵著《風聲》', '歐', '陽子涵', '風聲'],
    ['山田けい『紙の色』', '山田', 'けい', '紙の色'],
    ['남궁민서 지음. 『기록』', '남궁', '민서', '기록'],
  ]) {
    const res = await extractNaming(request({ citation: printed }), { ...deps(), fetch: async () => reply({ family, given, title, year: '' }) });
    assert.deepEqual(await res.json(), { family: family + given, given: '', title, year: '' });
  }
});

test('one outer set of title marks is removed while internal marks, subtitles and adjacent works survive', async () => {
  for (const [returned, expected] of [
    ['《书名》', '书名'], ['《読む「紙」：研究》', '読む「紙」：研究'], ['『봄의 『기록』』', '봄의 『기록』'],
    ['〈甲〉與〈乙〉', '〈甲〉與〈乙〉'], ['《風》：序章', '《風》：序章'],
  ]) {
    const data = { family: '王', given: '小明', title: returned, year: '2000' };
    const req = request({ citation: '王，小明。' + returned + '，2000年。' });
    const res = await extractNaming(req, { ...deps(), fetch: async () => reply(data) });
    assert.deepEqual(await res.json(), { ...data, title: expected });
  }
  const data = { family: '王', given: '小明', title: '《书名》', year: '2000' };
  const req = request({ citation: '王，小明。书名。2000年。' });
  const res = await extractNaming(req, { ...deps(), fetch: async () => reply(data) });
  assert.deepEqual(await res.json(), { ...data, title: '书名' });
});

test('neither a partial author, a transliteration, nor four digits within a longer number count as source evidence', async () => {
  for (const [printed, family, given, title, year] of [
    ['王，小明：《墨跡》，編號120056。', '王', '小明', '墨跡', '2005'],
    ['山田　さくら『冬』2000年', '田', 'さくら', '冬', '2000'],
    ['김 민수 지음 『기록』 2000년', '김', '민', '기록', '2000'],
    ['王，小明：《墨跡》，二〇〇五年。', 'Wang', 'Xiaoming', '墨跡', '2005'],
    ['陳小明著《春山》2006年。', '小明', '', '春山', '2006'],
    ['王，小明：《1999年的夏天》。', '王', '小明', '1999年的夏天', '1999'],
    ['山田　けい著『紙』令和五年', '山田', 'けい', '紙', '2023'],
    ['Rowan, Alex. Paper Birds. 2002.', 'Row', 'Alex', 'Paper Birds', '2002'],
  ]) {
    const res = await extractNaming(request({ citation: printed }), { ...deps(), fetch: async () => reply({ family, given, title, year }) });
    assert.equal(res.status, 422, printed);
  }
});

test('usage is optional and passes only validated provider counts through to the owner', async () => {
  const choices = [{ finish_reason: 'stop', message: { content: JSON.stringify(parts) } }];
  for (const usage of [undefined, { prompt_tokens: -1, completion_tokens: 9 }, { prompt_tokens: 0, completion_tokens: '5' }, { prompt_tokens: 0.5, completion_tokens: 2 }]) {
    const res = await extractNaming(request({ citation }), { ...deps(), fetch: async () => Response.json({ choices, usage }) });
    assert.deepEqual(await res.json(), parts);
  }
  const usage = { prompt_tokens: 104, completion_tokens: 0, raw: 'internal' };
  const res = await extractNaming(request({ citation }), { ...deps(), fetch: async () => Response.json({ choices, usage }) });
  assert.deepEqual(await res.json(), { ...parts, usage: { input: 104, output: 0 } });
});
