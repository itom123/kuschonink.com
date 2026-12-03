export interface ReferenceFields {
  family: string;
  given: string;
  title: string;
  year: string;
}

export type CitationResult = ReferenceFields & { unresolvedCredit?: string };
export type NativeScript = 'han' | 'kana' | 'hangul' | 'mixed';
export function nativeScript(text: string): NativeScript | null {
  const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
  const hangul = /\p{Script=Hangul}/u.test(text);
  if (kana && hangul) return 'mixed';
  if (kana) return 'kana';
  if (hangul) return 'hangul';
  return /\p{Script=Han}/u.test(text) ? 'han' : null;
}

export const canUseEnglishCase = (title: string) => /\p{Script=Latin}/u.test(title) && !nativeScript(title);
const asciiDigits = (s: string) => s.replace(/[０-９]/gu, d => String(d.charCodeAt(0) - 0xff10));
const yearDigits = (s: string) => asciiDigits(s).replace(/[〇零一二三四五六七八九]{4}(?=\s*年|$)/gu,
  year => [...year].map(d => '〇一二三四五六七八九'.indexOf(d === '零' ? '〇' : d)).join(''));
const whitespace = (s: string) => s.replace(/\s+/gu, ' ').trim();
const nameWord = /^[\p{L}\p{M}.'’\p{Pd}\s]+$/u;
const minorWords = new Set('a an the and but or nor for so yet as at by down from in into of off on onto out over per to up upon via with'.split(' '));

/** An optional starting point for editing an English title supplied in sentence case. */
export function englishTitleCase(title: string): string {
  return title.split(/([:：]|\s+[—–]\s+)/u).map(section => {
    const pattern = /(?:\p{L}\.){2,}|\p{Lu}\.(?=\s|$)|[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
    const words = [...section.matchAll(pattern)];
    const first = words[0]?.index;
    const last = words.at(-1)?.index;
    return section.replace(pattern, (word, index: number) => {
      // Keep acronyms, dotted initials and names such as iPhone or McGrew.
      if (word.includes('.') || /\p{Lu}/u.test([...word].slice(1).join(''))) return word;
      const lower = word.toLowerCase();
      if (index !== first && index !== last && minorWords.has(lower)) return lower;
      return word.replace(/^\p{L}/u, letter => letter.toUpperCase());
    });
  }).join('');
}

function filenamePart(value: string, isName = false): string {
  let text = value.normalize('NFC').replace(/[‐‑]/gu, '-');
  if (!isName) text = text.replace(/['’‘ʼ]/gu, '');
  if (nativeScript(text)) {
    // Quotation marks and native stops do not introduce word boundaries.
    // Keep the Japanese middle dot and the native name separator.
    text = text.replace(/[《》〈〉「」『』【】〔〕“”‘’、，。？！]/gu, '');
    const nativeAllowed = isName ? /[^\p{L}\p{M}\p{N}&+・·'’ʼ-]+/gu : /[^\p{L}\p{M}\p{N}&+・·-]+/gu;
    return whitespace(text.replace(nativeAllowed, ' '));
  }
  const allowed = isName ? /[^\p{L}\p{M}\p{N}&+'’ʼ-]+/gu : /[^\p{L}\p{M}\p{N}&+-]+/gu;
  return whitespace(text.replace(allowed, ' '));
}

function givenInitials(given: string): string {
  return given.normalize('NFC').split(/[\s.]+/u).map(word =>
    word.split(/[-‐‑]/u).map(part => part.match(/\p{L}\p{M}*/u)?.[0].toUpperCase() ?? '')
      .filter(Boolean).join('-')
  ).join('');
}

export function formatFilename(fields: ReferenceFields): { filename: string; problem?: 'missing' | 'year' | 'length' } {
  const family = filenamePart(fields.family, true);
  const title = filenamePart(fields.title);
  const year = yearDigits(fields.year.trim()).replace(/\s*(?:年|년)$/u, '');
  if (!family || !title || !year) return { filename: '', problem: 'missing' };
  if (!/^\d{4}$/u.test(year)) return { filename: '', problem: 'year' };
  const given = nativeScript(fields.given) ? filenamePart(fields.given, true) : givenInitials(fields.given);
  const author = given ? family + ', ' + given : family;
  const filename = [author, title, year].join('_');
  if (new TextEncoder().encode(filename).byteLength > 255) return { filename: '', problem: 'length' };
  return { filename };
}

// Read an unambiguous book title followed by at most one publisher statement,
// or the quoted title of an article/chapter. Leave ambiguous cases for review.
function citationTitle(remainder: string): string | null {
  const quoted = /^[“"]([^”"]+)[”"]/u.exec(remainder);
  if (quoted) return quoted[1].replace(/\.$/u, '').trim() || null;
  const parts = remainder.replace(/[.,\s]+$/u, '').split(/\.\s+/u);
  if (parts.length > 2) return null;
  return parts[0].replace(/^\*+|\*+$/gu, '').trim() || null;
}

const titleBrackets: Record<string, string> = { '《': '》', '〈': '〉', '「': '」', '『': '』', '“': '”' };
const bookYear = /(?<![\p{N}A-Za-z])\d{4}(?![\p{N}A-Za-z])/gu;
const clearOrganisation = /(?:出版社|出版局|研究院|研究所|研究中心|博物[馆館]|档案馆|檔案館|美術館|美术馆|圖書館|图书馆|大学|大學|委員[会會]|委员会|대학교|도서관|박물관|연구소|연구원|위원회|출판사)$/u;

function nativeCitation(text: string): CitationResult | null {
  const start = text.search(/[《〈「『“]/u);
  let by: string, title: string, publication: string;
  if (start >= 0) {
    const close = text.indexOf(titleBrackets[text[start]], start + 1);
    if (close < 0) return null;
    by = text.slice(0, start);
    title = text.slice(start + 1, close);
    publication = text.slice(close + 1);
  } else {
    // A full stop sets off the author; a second one or a GB/T type marker
    // ends the title. Without these boundaries, leave the citation editable.
    const parts = /^(.+?)(?:[。．]\s*|\.\s+)(.+)$/u.exec(text);
    if (!parts) return null;
    by = parts[1];
    const dated = /^[（(]?(?:[０-９\d]{4}|[〇零一二三四五六七八九]{4}(?=\s*年))\s*(?:年|년)?[）)]?[.。．,，]\s*/u.exec(parts[2]);
    const body = parts[2].slice(dated?.[0].length ?? 0);
    const stop = /\[[MDJCR]\]|［[MDJCR]］|[。．]|\.\s+/iu.exec(body);
    if (!stop) return null;
    title = body.slice(0, stop.index);
    publication = (dated?.[0] ?? '') + ' ' + body.slice(stop.index);
  }
  if (!title.trim()) return null;
  // Search outside the title: its own dates are often part of its name.
  const yearCandidates = [...new Set(yearDigits(by + ' ' + publication).match(bookYear) ?? [])];
  const year = yearCandidates.length === 1 ? yearCandidates[0] : '';
  const credit = by.replace(/[\s,，.。．、:：;；]*[（(]?(?:[０-９\d]{4}|[〇零一二三四五六七八九]{4}(?=\s*年))\s*(?:年|년)?[）)]?[\s,，.。．、:：;；]*$/u, '')
    .replace(/[\s,，.。．、:：;；]+$/u, '').replace(/\s+(?:編著|编著|主編|主编|著|編|编|지음|엮음)$/u, '').trim();
  if (!credit || !nativeScript(credit)) return null;
  const result = { family: '', given: '', title: title.trim(), year };
  if (clearOrganisation.test(credit)) return { ...result, family: credit };
  // Native spaced names and an explicit comma provide a family/given boundary.
  // Unspaced names remain intact until the reader supplies that boundary.
  const divided = /^([\p{L}\p{M}・·-]+)(?:\s*,\s*|，\s+|\s+)([\p{L}\p{M}・·-]+)$/u.exec(credit)
    ?? /^([\p{Script=Han}\p{Script=Hangul}])，([\p{L}\p{M}・·-]+)$/u.exec(credit);
  if (divided) return { ...result, family: divided[1], given: divided[2] };
  return { ...result, unresolvedCredit: credit };
}

export function parseCitation(input: string): CitationResult | null {
  if (input.length > 1400) return null;
  const text = whitespace(input);
  if (nativeScript(text)) {
    const native = nativeCitation(text);
    if (native) return native;
  }
  const author = /^([^,]+),\s*(.+)$/u.exec(text);
  if (!author || !nameWord.test(author[1])) return null;
  const [, family, rest] = author;
  // Author–date, including an explicitly parenthesised year.
  const dated = /^(.+?)\s+(?:\((\d{4})\)\.?|(\d{4})\.)\s+(.+)$/u.exec(rest);
  let given: string, year: string, remainder: string;
  if (dated) {
    given = dated[1].replace(/\.$/u, '');
    year = dated[2] ?? dated[3];
    remainder = dated[4];
  } else {
    // The period after an initial may be followed by another initial.
    const lastYear = /(?:,\s*|\s+|\s*\()(\d{4})\)?\.?$/u.exec(rest);
    if (!lastYear) return null;
    const before = rest.slice(0, lastYear.index);
    const book = /^(.+?)\.\s+(?!\p{L}\.\s)(.+)$/u.exec(before);
    if (!book) return null;
    given = book[1];
    year = lastYear[1];
    remainder = book[2];
  }
  if (!nameWord.test(given) || /\b(?:and|et al|ed|eds)\b/iu.test(given) || /\p{L}{2}\./u.test(given)) return null;
  const title = citationTitle(remainder);
  if (!title) return null;
  return { family, given, title, year };
}
