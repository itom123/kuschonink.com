export interface ReferenceFields {
  family: string;
  given: string;
  title: string;
  year: string;
}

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
  const year = fields.year.trim();
  if (!family || !title || !year) return { filename: '', problem: 'missing' };
  if (!/^\d{4}$/u.test(year)) return { filename: '', problem: 'year' };
  const initials = givenInitials(fields.given);
  const author = initials ? family + ', ' + initials : family;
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

export function parseCitation(input: string): ReferenceFields | null {
  if (input.length > 1400) return null;
  const text = whitespace(input);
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
