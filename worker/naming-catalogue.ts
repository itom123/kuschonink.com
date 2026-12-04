import { catalogueTitle, firstCredit, type ReferenceFields } from '../src/lib/naming.ts';

type Entry = ReferenceFields & { source: string; sourceUrl: string };
type Row = Record<string, unknown>;
const record = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const string = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const norm = (v: string) => v.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const mainTitle = (v: string) => norm(v.split(/[:：]/u)[0]);
const year = (v: unknown) => String(v ?? '').match(/\b(?:1\d{3}|20\d{2})\b/u)?.[0] ?? '';
const ol = 'https://openlibrary.org';
const cr = 'https://api.crossref.org/works';

function canonicalIsbn(value: string): string | null {
  const digits = value.toUpperCase().replace(/[\s\p{Pd}]/gu, '');
  let body = digits.slice(0, 12);
  if (/^\d{9}[\dX]$/u.test(digits)) {
    if ([...digits].reduce((sum, c, i) => sum + (10 - i) * (c === 'X' ? 10 : +c), 0) % 11) return null;
    body = '978' + digits.slice(0, 9);
  } else if (!/^97[89]\d{10}$/u.test(digits)) return null;
  const last = (10 - [...body].reduce((sum, c, i) => sum + +c * (i % 2 ? 3 : 1), 0) % 10) % 10;
  return digits.length === 10 || +digits[12] === last ? body + last : null;
}

/** Ignore unrelated long numbers, bad check digits, and records containing different ISBNs. */
export function referenceIsbn(text: string): string | null {
  const pattern = /(?<![\p{L}\p{N}])(?:ISBN(?:[- ]?(?:13|10))?\s*[:：#]?\s*)?((?:97[89][\s\p{Pd}]*)?(?:\d[\s\p{Pd}]*){9}[\dxX])(?![\p{L}\p{N}])/giu;
  const ids = new Set([...text.matchAll(pattern)].map(m => canonicalIsbn(m[1])).filter(Boolean));
  return ids.size === 1 ? [...ids][0] : null;
}

export function referenceDoi(text: string): string | null {
  const ids = new Set([...text.matchAll(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+/giu)]
    .map(m => m[0].replace(/[.,;]+$/u, '').replace(/\)$/, s => m[0].includes('(') ? s : '').toLowerCase()));
  return ids.size === 1 ? [...ids][0] : null;
}

async function read(url: URL, fetcher: typeof fetch, timeoutMs = 5000): Promise<Row> {
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json', 'User-Agent': 'ReferenceFilenames/1.0 (https://kuschonink.com)' } });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404 || response.status === 410) return {};
    throw new Error('Catalogue unavailable');
  }
  return record(await response.json());
}

function withSubtitle(title: string, subtitle: string): string {
  return subtitle && !norm(title).endsWith(norm(subtitle)) ? title + ': ' + subtitle : title;
}

function compatibleTitle(a: string, b: string): boolean {
  if (!a || !b || norm(a) === norm(b)) return true;
  return mainTitle(a) === mainTitle(b) && (!/[:：]/u.test(a) || !/[:：]/u.test(b));
}

// A bibliographic search result must corroborate any subtitle in the query.
function searchTitle(requested: string, found: string): boolean {
  return !!found && (norm(requested) === norm(found) ||
    (!/[:：]/u.test(requested) && norm(requested) === mainTitle(found)));
}

function merge(part: ReferenceFields, candidate: Entry): Entry | null {
  if (!compatibleTitle(part.title, candidate.title)) return null;
  if (part.family && candidate.family && norm(part.family) !== norm(candidate.family)) return null;
  if (part.given && candidate.given && norm(part.given) !== norm(candidate.given)) {
    const initials = (n: string) => n.split(/[\s.-]+/u).filter(Boolean).map(s => norm(s)[0]).join('');
    if (initials(part.given) !== initials(candidate.given)) return null;
  }
  if (part.year && candidate.year && part.year !== candidate.year) return null;
  const result = { ...candidate, family: part.family || candidate.family, given: part.given || candidate.given,
    title: catalogueTitle(part.title && norm(part.title).length >= norm(candidate.title).length ? part.title : candidate.title || part.title),
    year: part.year || candidate.year };
  return result.family && result.title && result.year ? result : null;
}

async function exactBook(isbn: string, fetcher: typeof fetch): Promise<Entry | null> {
  const url = new URL('/api/books', ol);
  const id = 'ISBN:' + isbn;
  url.search = new URLSearchParams({ bibkeys: id, format: 'json', jscmd: 'data' }).toString();
  const row = record((await read(url, fetcher))[id]);
  const path = string(row.key);
  if (!/^\/books\/OL\d+M$/u.test(path)) return null;
  const title = withSubtitle(string(row.title), string(row.subtitle));
  const by = string(record(list(row.authors)[0]).name);
  const author = firstCredit(by, title) ?? { family: by, given: '' };
  return { ...author, title, year: year(row.publish_date), source: 'Open Library', sourceUrl: ol + path };
}

async function searchBooks(part: ReferenceFields, fetcher: typeof fetch): Promise<Entry | 'ambiguous' | null> {
  const url = new URL('/search.json', ol);
  const fields = 'key,title,subtitle,author_name,first_publish_year,publish_year,editions,editions.title,editions.subtitle';
  const query = new URLSearchParams({ fields, limit: '16' });
  // The title field frequently indexes only the main title. A literal phrase in the
  // general index searches subtitles too, without treating pasted text as Solr syntax.
  if (!part.family || /[:：]/u.test(part.title)) {
    const phrase = part.title.replace(/[‘’]/gu, "'").replace(/["\\]/gu, '\\$&');
    query.set('q', '"' + phrase + '"');
  } else query.set('title', part.title);
  if (part.family) query.set('author', part.family);
  url.search = query.toString();
  // Cold work-and-edition searches regularly take longer than identifier lookups.
  const page = await read(url, fetcher, 15_000), docs = list(page.docs);
  // With no author to corroborate a match, another work of the same name may
  // be hiding beyond the result window. Ask for more detail in that case.
  if (!part.family && (Number(page.numFound ?? page.num_found) > docs.length || page.numFoundExact === false)) return 'ambiguous';
  const matches: Entry[] = [];
  let matchingWorks = 0;
  for (const item of docs) {
    const row = record(item), path = string(row.key);
    if (!/^\/works\/OL\d+W$/u.test(path)) continue;
    const work = string(row.title), edition = record(list(record(row.editions).docs)[0]);
    const subtitle = string(row.subtitle) || (norm(work) === norm(string(edition.title)) ? string(edition.subtitle) : '');
    const title = withSubtitle(work, subtitle);
    if (!searchTitle(part.title, title)) continue;
    const dates = list(row.publish_year).map(year);
    if (part.year && !dates.includes(part.year) && year(row.first_publish_year) !== part.year) continue;
    if (!part.family && ++matchingWorks > 1) return 'ambiguous';
    const by = string(list(row.author_name)[0]);
    if (!by) continue;
    const author = firstCredit(by, title) ?? { family: by, given: '' };
    const hit = merge(part, { ...author, title, year: part.year || year(row.first_publish_year),
      source: part.year ? 'Open Library' : 'Open Library · first publication', sourceUrl: ol + path });
    if (hit) matches.push(hit);
  }
  return matches.length > 1 ? 'ambiguous' : matches[0] ?? null;
}

async function crossref(part: ReferenceFields, isbn: string | null, doi: string | null, fetcher: typeof fetch): Promise<Entry | null> {
  const url = new URL(doi ? cr + '/' + encodeURIComponent(doi) : cr);
  if (!doi) {
    const query = new URLSearchParams({ rows: '6', select: 'DOI,ISBN,type,title,subtitle,author,editor,published' });
    if (isbn) query.set('filter', 'isbn:' + isbn);
    else {
      query.set('query.bibliographic', [part.title, part.family].filter(Boolean).join(' '));
      query.set('filter', 'type:book');
    }
    url.search = query.toString();
  }
  const result = record((await read(url, fetcher)).message);
  const items = doi ? [result] : list(result.items);
  // Crossref reports a total for its fuzzy query, including unrelated books. An
  // exact full title with a substantial subtitle can still corroborate a result.
  const subtitle = part.title.split(/[:：]/u).slice(1).join(' ');
  const detailedTitle = norm(subtitle).length >= 12 || /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]{6}/u.test(subtitle);
  if (!doi && !isbn && !part.family && !detailedTitle && Number(result['total-results']) > items.length) return null;
  const matches: Entry[] = [];
  for (const item of items) {
    const row = record(item), id = string(row.DOI);
    if (!/^10\.\d{4,9}\/\S+$/iu.test(id) || (doi && id.toLowerCase() !== doi)) continue;
    if (isbn && (!list(row.ISBN).some(v => canonicalIsbn(string(v)) === isbn) ||
        !['book', 'edited-book', 'monograph', 'reference-book', 'book-set'].includes(string(row.type)))) continue;
    const title = withSubtitle(string(list(row.title)[0]), string(list(row.subtitle)[0]));
    if (!title || (!doi && !isbn && !searchTitle(part.title, title))) continue;
    const author = record(list(row.author)[0] ?? list(row.editor)[0]);
    const date = list(list(record(row.published)['date-parts'])[0])[0];
    const hit = merge(part, { family: string(author.family) || string(author.name), given: string(author.given),
      title, year: year(date), source: 'Crossref', sourceUrl: 'https://doi.org/' + id });
    if (hit) matches.push(hit);
  }
  return matches.length === 1 ? matches[0] : null;
}

/** Send only an identifier or extracted title and family name to bibliographic catalogues. */
export async function lookupReference(raw: string, part: ReferenceFields, fetcher: typeof fetch): Promise<Entry | null> {
  const isbn = referenceIsbn(raw), doi = referenceDoi(raw);
  const titleSize = norm(part.title).length;
  if (!isbn && !doi && (!titleSize || part.title.length > 320)) return null;
  // A work's first publication date cannot identify a particular reprint or compilation.
  if (!isbn && !doi && !part.year && /(?:\b(?:edition|reprint|revised|translation|compilation|paperback|hardcover)\b|第[二三四五六七八九十\d]+版|修订版|修訂版|増補版|改訂版|개정판)/iu.test(raw)) return null;
  if (doi) return crossref(part, isbn, doi, fetcher);
  let unavailable = false;
  try {
    if (isbn) {
      const book = await exactBook(isbn, fetcher);
      if (book) { const matched = merge(part, book); if (matched) return matched; }
    } else {
      const book = await searchBooks(part, fetcher);
      if (book === 'ambiguous') return null;
      if (book) return book;
    }
  } catch { unavailable = true; }
  const alternative = await crossref(part, isbn, null, fetcher);
  if (!alternative && unavailable) {
    // A later retry may identify the work. A timeout is not a definitive miss.
    throw new Error('Catalogue unavailable');
  }
  return alternative;
}
