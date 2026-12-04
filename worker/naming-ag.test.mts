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
const deps = () => ({ siteKey: 'test-site-credential', allow: async () => true, fetch: async () => reply(parts), lookup: async () => null });

test('a validated paste reaches AG once without site request metadata', async () => {
  let calls = 0;
  const response = await extractNaming(request({ citation, key: 'ignored-test-key' }, { headers: { Cookie: 'admin=session', 'X-Forwarded-For': 'local' } }), {
    ...deps(), fetch: async (url, init) => {
      ++calls;
      assert.equal(url, 'https://api.getag.org/v1/chat/completions');
      assert.equal(init?.redirect, 'manual');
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
    [request({ citation: 'a'.repeat(1500) }), 503, 'key-required'],
    [request({ citation: 'a'.repeat(65_537) }), 413, 'citation-too-long'],
    [request({ citation: 'a'.repeat(270_000) }), 413, 'body-too-large'],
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
  const res = await extractNaming(request({ citation: '封面上写着《山水》。\n暂缺作者和年份。', key: 'test-browser-key' }), {
    allow: async () => true, model: 'configured-model', lookup: async () => null, fetch: async (_, init) => {
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-browser-key');
      assert.equal(JSON.parse(String(init?.body)).model, 'configured-model');
      return reply(partial);
    },
  });
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: 'missing-details', missing: ['family', 'year'], modelUsed: true });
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
    ['佐藤ミナ著『冬の記録』２０２１年。', '佐藤', 'ミナ', '冬の記録', '2021'],
  ];
  for (const [printed, family, given, title, year] of cases) {
    const expected = { family, given, title, year };
    const res = await extractNaming(request({ citation: printed }), { ...deps(), fetch: async () => reply(expected) });
    assert.equal(res.status, 200, printed);
    assert.deepEqual(await res.json(), expected);
  }
});

test('a continuous credit uses a recognised native boundary or stays whole', async () => {
  for (const [printed, family, given, title, expectedFamily, expectedGiven] of [
    ['歐陽子涵著《風聲》', '歐', '陽子涵', '風聲', '歐陽', '子涵'],
    ['山田けい『紙の色』', '山田', 'けい', '紙の色', '山田', 'けい'],
    ['남궁민서 지음. 『기록』', '남궁', '민서', '기록', '남궁', '민서'],
    ['甲乙ヶ岳『冬の色』', '甲', '乙ヶ岳', '冬の色', '甲乙ヶ岳', ''],
  ]) {
    const res = await extractNaming(request({ citation: printed + ' 2008年。' }), { ...deps(), fetch: async () => reply({ family, given, title, year: '2008' }) });
    assert.deepEqual(await res.json(), { family: expectedFamily, given: expectedGiven, title, year: '2008' });
  }
});

test('archive fields are stripped before the input budget, and subtitle punctuation and case may vary', async () => {
  const hash = 'b'.repeat(32);
  const text = 'East windows _ notes towards an atlas -- Credit: Camille Vale (editor) -- Paper Press, 2016' +
    (' -- isbn13 9780000000002 -- ' + hash + ' -- https://example.test/file?private=1').repeat(20);
  assert.ok(text.length > 1400);
  const result = { family: 'Vale', given: 'Camille', title: 'East Windows: Notes Towards an Atlas', year: '2016' };
  const res = await extractNaming(request({ citation: text }), { ...deps(), fetch: async (_, init) => {
    const sent = JSON.parse(String(init?.body)).messages[1].content;
    assert.equal(sent, 'East windows _ notes towards an atlas -- Credit: Camille Vale (editor) -- Paper Press, 2016');
    return reply(result);
  } });
  assert.deepEqual(await res.json(), result);
});

test('catalogue validation rejects secondary contributors, invented title words, and source-edition dates', async () => {
  const text = 'North windows (Volume 8) (Drawings (8)) -- Credits: Ada J Birch; Mary North -- Digital edition, 2016 -- sources an earlier printing 1998';
  const result = { family: 'Birch', given: 'Ada J', title: 'North Windows', year: '2016' };
  const call = (out: typeof result) => extractNaming(request({ citation: text }), { ...deps(), fetch: async (_, init) => {
    assert.doesNotMatch(JSON.parse(String(init?.body)).messages[1].content, /1998/);
    return reply(out);
  } });
  assert.deepEqual(await (await call(result)).json(), result);
  for (const invalid of [{ ...result, year: '1998' }, { ...result, family: 'North', given: 'Mary' }, { ...result, title: 'North Bright Windows' }]) {
    assert.equal((await call(invalid)).status, 422);
  }
});

test('unstructured multiline copy retains line breaks and verifiable title words across lines', async () => {
  const text = 'Édition 2014\nSigné par Luc Bertin\nLes murs de la\nville\nisbn13 9780000000002';
  const result = { family: 'Bertin', given: 'Luc', title: 'Les murs de la ville', year: '2014' };
  const res = await extractNaming(request({ citation: text }), { ...deps(), fetch: async (_, init) => {
    const sent = JSON.parse(String(init?.body)).messages[1].content;
    assert.match(sent, /Les murs de la\nville/);
    assert.doesNotMatch(sent, /9780000000002| -- /);
    return reply(result);
  } });
  assert.deepEqual(await res.json(), result);
});

test('long free text sends bounded context with buried author, title, year and useful edges', async () => {
  const filler = 'General catalogue information and descriptive notes. '.repeat(35);
  const text = ['Cover scan begins', filler, 'irrelevant scan watermark', filler,
    'Printed title reads An Example: Studies in Ink.', filler,
    'The credited author is Alex Rowan.', filler,
    'First published in 2001.', filler, 'End of colophon'].join('\n');
  let calls = 0;
  const res = await extractNaming(request({ citation: text }), { ...deps(), fetch: async (_, init) => {
    calls++;
    const sent = JSON.parse(String(init?.body)).messages[1].content;
    assert.ok(sent.length <= 1400);
    for (const clue of ['Cover scan begins', parts.title, 'Alex Rowan', '2001', 'End of colophon']) assert.ok(sent.includes(clue));
    assert.doesNotMatch(sent, /irrelevant scan watermark/);
    assert.ok(sent.indexOf(parts.title) < sent.indexOf('Alex Rowan'));
    return reply(parts);
  } });
  assert.equal(calls, 1);
  assert.deepEqual(await res.json(), parts);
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

const libraryHit = { ...parts, source: 'Open Library', sourceUrl: 'https://openlibrary.org/books/OL123M' };

test('bare titles use catalogue search without a model, including an unsuccessful search with a configured key', async () => {
  for (const [paste, title] of [
    [parts.title, parts.title], ['Book title: “Distant Rivers”', 'Distant Rivers'], ['Quiet tides', 'Quiet tides'],
    ['THE LAST FIELD', 'THE LAST FIELD'], ['Belvedere', 'Belvedere'], ['《谷雨》', '谷雨'],
    ['Mrs. Hill', 'Mrs. Hill'], ['Art / Life', 'Art / Life'], ['The J. Q. Papers', 'The J. Q. Papers'],
    ['『雪の音』', '雪の音'], ['하얀 숲', '하얀 숲'], ['기록：\r\n서쪽의 강', '기록： 서쪽의 강'],
  ]) {
    for (const matched of [true, false]) {
      let searches = 0, models = 0;
      const res = await extractNaming(request({ citation: paste }), {
        ...deps(), siteKey: matched ? undefined : 'test-site-credential',
        lookup: async (_, hints) => {
          searches++;
          assert.deepEqual(hints, { family: '', given: '', title, year: '' });
          return matched ? { ...libraryHit, title } : null;
        }, fetch: async () => { models++; return reply(parts); },
      });
      assert.equal(res.status, matched ? 200 : 422);
      assert.deepEqual(await res.json(), matched ? { ...libraryHit, title } : { error: 'unmatched-title', modelUsed: false });
      assert.deepEqual([searches, models], [1, 0]);
    }
  }
});

test('adding a labelled credit below a raw title refines the free lookup', async () => {
  for (const matched of [true, false]) {
    let models = 0, searches = 0;
    const res = await extractNaming(request({ citation: parts.title + '\r\nAuthor: Alex Rowan' }), {
      ...deps(), lookup: async (_, hints) => {
        searches++;
        assert.deepEqual(hints, { ...parts, year: '' });
        return matched ? libraryHit : null;
      }, fetch: async () => { models++; return reply(parts); },
    });
    assert.deepEqual(await res.json(), matched ? libraryHit : { error: 'missing-details', missing: ['year'], modelUsed: false });
    assert.deepEqual([searches, models], [1, 0]);
  }
});

test('a temporary catalogue failure lets the owner retry a title without using AG', async () => {
  let models = 0;
  const res = await extractNaming(request({ citation: parts.title }), {
    ...deps(), lookup: async () => { throw Error('Temporary failure'); },
    fetch: async () => { models++; return reply(parts); },
  });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'catalogue-unavailable', modelUsed: false });
  assert.equal(models, 0);
});

test('a private link, email, or paragraph does not become a guessed title for a public catalogue', async () => {
  for (const text of ['Notes https://example.test/shelf?private=1', 'Contact owner@example.test for a copy',
    'C:\\Documents\\Private\\reading.pdf', 'My notes about this book. The cover says it concerns ink.',
    'These are private annotations about the appearance of the cover '.repeat(5)]) {
    let searches = 0;
    await extractNaming(request({ citation: text }), { ...deps(), lookup: async () => { searches++; return null; },
      fetch: async () => reply({ family: '', given: '', title: '', year: '' }) });
    assert.equal(searches, 0);
  }
});

test('identifier-only and labelled partial book records can resolve without an AG key or call', async () => {
  for (const text of ['ISBN-13: 9780000000002', 'https://doi.org/10.1234/sample.record', 'Book title: An Example: Studies in Ink\nEditor: Alex Rowan', 'An Example: Studies in Ink -- Alex Rowan', 'Title: An Example: Studies in Ink\nYear: 2001']) {
    let limits = 0, lookups = 0, completions = 0;
    const res = await extractNaming(request({ citation: text }), {
      allow: async () => { limits++; return true; },
      lookup: async (raw, partial) => {
        lookups++;
        assert.equal(raw, text);
        if (text.includes('Rowan')) assert.deepEqual(partial, { ...parts, year: '' });
        if (text.includes('Year:')) assert.deepEqual(partial, { ...parts, given: '', family: '' });
        return libraryHit;
      },
      fetch: async () => { completions++; return reply(parts); },
    });
    assert.deepEqual(await res.json(), libraryHit);
    assert.deepEqual([limits, lookups, completions], [1, 1, 0]);
  }
});

test('a missing bare identifier never pays for a completion; a complete catalogue record needs no lookup', async () => {
  for (const text of ['9780000000002', 'ISBN 0-306-40615-2', 'DOI: 10.1234/sample.record']) {
    let calls = 0;
    const res = await extractNaming(request({ citation: text }), { ...deps(), fetch: async () => { calls++; return reply(parts); } });
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { error: 'missing-details', missing: ['family', 'title', 'year'] });
    assert.equal(calls, 0);
  }
  const res = await extractNaming(request({ citation: 'An Example: Studies in Ink -- Alex Rowan -- Paper Press, 2001 -- isbn13 9780000000002' }),
    { ...deps(), allow: async () => false, lookup: async () => { throw Error('unexpected lookup'); } });
  assert.deepEqual(await res.json(), { ...parts, modelUsed: false });
});

test('one source-grounded model extraction can complete from a catalogue and report both provenance and model usage', async () => {
  let completions = 0, lookups = 0;
  const text = 'I have a cover that says Alex Rowan, and the main title reads An Example: Studies in Ink. Which book is this?';
  const partial = { ...parts, year: '' };
  const res = await extractNaming(request({ citation: text }), { ...deps(),
    fetch: async () => {
      completions++;
      const body = await reply(partial).json();
      return Response.json({ ...body, usage: { prompt_tokens: 120, completion_tokens: 28 } });
    },
    lookup: async (_, fields) => { lookups++; assert.deepEqual(fields, partial); return libraryHit; },
  });
  assert.deepEqual(await res.json(), { ...libraryHit, modelUsed: true, usage: { input: 120, output: 28 } });
  assert.deepEqual([completions, lookups], [1, 1]);
});

test('catalogue misses or timeouts preserve a precise missing field and avoid repeated lookup of the same work', async () => {
  let lookups = 0, completions = 0;
  const res = await extractNaming(request({ citation: 'An Example: Studies in Ink -- Alex Rowan' }), {
    ...deps(), lookup: async () => { lookups++; throw Error('catalogue unavailable'); },
    fetch: async () => { completions++; return reply({ ...parts, year: '' }); },
  });
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: 'missing-details', missing: ['year'], modelUsed: true });
  assert.deepEqual([lookups, completions], [1, 1]);
});

test('unsupported model facts are discarded before a catalogue can corroborate the remaining hints', async () => {
  const text = 'The jacket credits Alex Rowan and reads An Example: Studies in Ink. No date is printed.';
  for (const [proposed, expected] of [
    [{ ...parts, year: '1888' }, { ...parts, year: '' }],
    [{ ...parts, family: 'Imagined', given: 'Ada', year: '' }, { family: '', given: '', title: parts.title, year: '' }],
  ]) {
    let calls = 0;
    const result = await extractNaming(request({ citation: text }), { ...deps(),
      fetch: async () => { calls++; return reply(proposed); },
      lookup: async (_, hints) => { assert.deepEqual(hints, expected); return libraryHit; },
    });
    assert.deepEqual(await result.json(), { ...libraryHit, modelUsed: true });
    assert.equal(calls, 1);
    const unresolved = await extractNaming(request({ citation: text }), { ...deps(), fetch: async () => reply(proposed) });
    assert.deepEqual(await unresolved.json(), { error: 'unreadable-citation' });
  }
});
