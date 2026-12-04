import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupReference, referenceDoi, referenceIsbn } from './naming-catalogue.ts';

const empty = { family: '', given: '', title: '', year: '' };
const isbn = '9781234567897';
const edition = { key: '/books/OL123M', title: 'Ink at Night', authors: [{ name: 'Mira Lane' }], publish_date: 'July 2014' };
const work = { key: '/works/OL321W', title: 'Ink at Night', author_name: ['Mira Lane'], first_publish_year: 2009, publish_year: [2009, 2014] };
const expectNoFetch = async () => { throw new Error('Unexpected request'); };

test('ISBNs require valid checksums, recognise both formats and reject competing editions', () => {
  assert.equal(referenceIsbn('ISBN-10: 1-234-56789-X'), isbn);
  assert.equal(referenceIsbn('ISBN13 978-1-234-56789-7'), isbn);
  assert.equal(referenceIsbn('ISBN 9781234567890'), null);
  assert.equal(referenceIsbn('9781234567897 / 9780123456786'), null);
  assert.equal(referenceIsbn('abc12345678901234567890xyz'), null);
  assert.equal(referenceDoi('https://doi.org/10.1234/EXAMPLE.'), '10.1234/example');
});

test('an ISBN retrieves just the matching edition without forwarding private text or keys', async () => {
  let calls = 0;
  const result = await lookupReference('private local annotations -- ISBN ' + isbn, empty, async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://openlibrary.org');
    assert.equal(init?.redirect, 'manual');
    assert.equal(url.searchParams.get('bibkeys'), 'ISBN:' + isbn);
    assert.ok(!url.search.includes('private'));
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return Response.json({ ['ISBN:' + isbn]: edition });
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { ...empty, family: 'Lane', given: 'Mira', title: 'Ink at Night', year: '2014', source: 'Open Library', sourceUrl: 'https://openlibrary.org/books/OL123M' });
});

test('title and author can recover a missing year and distinguish first publication from a specified edition', async () => {
  const partial = { ...empty, family: 'Lane', given: 'Mira', title: 'Ink at Night' };
  const get: typeof fetch = async (input) => {
    const u = new URL(String(input));
    assert.equal(u.searchParams.get('title'), partial.title);
    assert.equal(u.searchParams.get('author'), partial.family);
    return Response.json({ docs: [work] });
  };
  assert.equal((await lookupReference('Ink at Night / Mira Lane', partial, get))?.year, '2009');
  assert.equal((await lookupReference('Ink at Night', partial, get))?.source, 'Open Library · first publication');
  assert.equal((await lookupReference('Ink at Night — 2014', { ...partial, year: '2014' }, get))?.year, '2014');
  let requests = 0;
  assert.equal(await lookupReference('Ink at Night, second edition', partial, async () => { requests++; return expectNoFetch(); }), null);
  assert.equal(requests, 0);
});

test('two different matching works require disambiguation and a failed catalogue never invents a result', async () => {
  let calls = 0;
  const part = { ...empty, title: 'The Midnight Atlas' };
  const works = [work, { ...work, key: '/works/OL322W', author_name: ['Alma Stone'] }].map(w => ({ ...w, title: part.title }));
  assert.equal(await lookupReference(part.title, part, async () => { calls++; return Response.json({ docs: works }); }), null);
  assert.equal(calls, 1);
  assert.equal(await lookupReference('unknown', empty, expectNoFetch), null);
  await assert.rejects(lookupReference(isbn, empty, async () => new Response(null, { status: 503 })), /Catalogue unavailable/);
});

test('an unavailable primary catalogue can recover through an alternative or report a retryable failure', async () => {
  const part = { ...empty, title: 'Ink and Time' };
  const titleRecord = { DOI: '10.1234/test', title: [part.title], author: [{ family: 'Lane', given: 'Mira' }], published: { 'date-parts': [[2011]] } };
  for (const upstreamStatus of [429, 503]) {
    const lookup = (items: unknown[]) => lookupReference(part.title, part, async input => {
      if (new URL(String(input)).origin === 'https://openlibrary.org') return new Response(null, { status: upstreamStatus });
      return Response.json({ message: { 'total-results': items.length, items } });
    });
    assert.equal((await lookup([titleRecord]))?.source, 'Crossref');
    await assert.rejects(lookup([]), /Catalogue unavailable/);
  }
  const extended = 'Fieldnotes from a Harbour';
  const full = { ...part, title: part.title + ': ' + extended };
  const fuzzy = async (input: RequestInfo | URL) => new URL(String(input)).origin === 'https://openlibrary.org'
    ? new Response(null, { status: 503 })
    : Response.json({ message: { 'total-results': 5000, items: [{ ...titleRecord, subtitle: [extended] }] } });
  assert.equal((await lookupReference(full.title, full, fuzzy))?.source, 'Crossref');
  await assert.rejects(lookupReference(part.title, part, fuzzy), /Catalogue unavailable/);
});

test('a full title finds a subtitle indexed on an edition and rejects unrelated results sharing its main title', async () => {
  const title = 'Glass Streets: An Editor’s Life';
  const part = { ...empty, title };
  const exact = { ...work, title: 'Glass Streets', editions: { docs: [{ title: 'Glass Streets', subtitle: "An Editor's Life" }] } };
  const partial = { ...work, key: '/works/OL999W', title: 'Glass Streets', author_name: ['Ana Sun'] };
  let calls = 0;
  const entry = await lookupReference(title, part, async input => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://openlibrary.org');
    assert.equal(url.searchParams.get('q'), '"Glass Streets: An Editor\'s Life"');
    assert.equal(url.searchParams.has('title'), false);
    return Response.json({ numFound: 2, docs: [partial, exact] });
  });
  assert.equal(calls, 1);
  assert.equal(entry?.family, 'Lane');
  assert.equal(entry?.year, '2009');
  const wrongSubtitle = { ...work, title: 'Glass Streets', subtitle: 'A Different Life' };
  assert.equal(await lookupReference(title, part, async () => Response.json({ docs: [wrongSubtitle, partial] })), null);
});

test('short titles can identify a work; an incomplete search page or a second work without a byline prevents attribution', async () => {
  for (const title of ['Flint', '灯影']) {
    const part = { ...empty, title };
    const book = { ...work, title };
    const lookup = (page: object) => lookupReference(title, part, async () => Response.json(page));
    assert.equal((await lookup({ numFound: 1, docs: [book] }))?.family, 'Lane');
    assert.equal(await lookup({ numFound: 48, docs: [book] }), null);
    assert.equal(await lookup({ numFoundExact: false, docs: [book] }), null);
    assert.equal(await lookup({ docs: [book, { ...book, key: '/works/OL444W', author_name: [] }] }), null);
  }
});

test('verified DOI can fill missing data with original-script author fields', async () => {
  const doi = '10.1234/ink';
  const data = { message: { DOI: doi, title: ['山の記録'], author: [{ family: '小森', given: 'はるか' }], published: { 'date-parts': [[2003, 2, 3]] } } };
  const fetcher: typeof fetch = async input => {
    assert.equal(new URL(String(input)).origin, 'https://api.crossref.org');
    return Response.json(data);
  };
  const entry = await lookupReference('DOI: ' + doi, empty, fetcher);
  assert.deepEqual(entry, { title: '山の記録', family: '小森', given: 'はるか', year: '2003', source: 'Crossref', sourceUrl: 'https://doi.org/' + doi });
  assert.equal(await lookupReference('DOI: ' + doi, { ...empty, title: 'Another work altogether' }, fetcher), null);
});
