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

const catalogueSeparator = /(?<=\s)--+(?=\s)/u;
const metadataOnly = /^(?:isbn(?:[\s-]?(?:10|13))?[\s:=#-]*[\dXx][\dXx -]{8,}|(?:md5|sha(?:1|256))?\s*[:=]?\s*(?:[\da-f]{32}|[\da-f]{40}|[\da-f]{64})|anna['’]?s\s+arc(?:hive)?(?:\.[a-z]+)?|(?:https?:\/\/|www\.)\S+|[\w.-]+\.(?:com|org|net|mobi|edu)(?:\/\S*)?)$/iu;
const ebookExtension = /\.(?:pdf|epub|mobi|azw3?|djvu|fb2)(?:\.zip)?$/iu;
const sourceEditions = /^(?:sources?\s*[:：]|sources\s+(?=.*[\d０-９]{4})|source editions?\s*[:：]|原始版本|(?:来源|來源)(?:版本|\s|[:：])|底本|(?:出处|出處)\s*[:：])/iu;

function cleanedFields(input: string): string[] {
  return input.split(catalogueSeparator).map((field, index) => {
    const lines: string[] = [];
    for (const line of field.split(/\r?\n/u)) {
      const text = whitespace(line);
      if ((index > 0 || lines.length > 0) && sourceEditions.test(text)) break;
      if (metadataOnly.test(text)) continue;
      const clean = text.replace(ebookExtension, '');
      if (clean && !metadataOnly.test(clean)) lines.push(clean);
    }
    return lines.join('\n');
  });
}

/** Keep bibliographic context for the model, leaving ISBN lookup to the caller on the original paste. */
export function compactReference(input: string): string {
  return cleanedFields(input).filter(Boolean).join(' -- ');
}

type AuthorCredit = Pick<ReferenceFields, 'family' | 'given'>;
const chineseCompounds = '欧阳 歐陽 司马 司馬 上官 诸葛 諸葛 司徒 司空 令狐 皇甫 慕容 尉迟 尉遲 夏侯'.split(' ');
const chineseFamilies = '王李张張刘劉陈陳杨楊黄黃赵趙吴吳周徐孙孫马馬朱胡郭何林高罗羅郑鄭梁谢謝宋唐许許韩韓冯馮邓鄧曹彭曾肖田董袁潘于余叶葉蒋蔣杜苏蘇魏程吕呂丁沈任姚卢盧傅钟鍾姜崔谭譚廖范汪陆陸金石戴贾賈韦韋夏邱方侯邹鄒熊孟秦白江阎閻薛尹段雷黎史龙龍陶贺賀顾顧毛郝龚龔邵万萬钱錢严嚴覃武戚康关關邢阮汲艾梅荀';
const koreanCompounds = '남궁 제갈 독고 선우 사공 서문 동방'.split(' ');
const koreanFamilies = '김이박최정강조윤장임한오서신권황안송전홍유고문양손배백허남심노하곽성차주우구민진지엄채원천방공현함변염여추도소';
const japaneseFamilies = '佐藤 鈴木 高橋 田中 伊藤 渡辺 山本 中村 小林 加藤 吉田 山田 山口 松本 井上 木村 林 清水 山崎 森 阿部 池田 橋本 山下 石川 中島 石井 長谷川 小川 小森'.split(' ');

/** Resolve printed boundaries first; use common surname patterns only within the appropriate script. */
export function splitNativeCredit(credit: string, context: string): AuthorCredit | null {
  const name = whitespace(credit);
  if (clearOrganisation.test(name)) return { family: name, given: '' };
  const divided = /^([\p{L}\p{M}・·-]+)(?:\s*,\s*|，\s+|\s+)([\p{L}\p{M}・·-]+)$/u.exec(name)
    ?? /^([\p{Script=Han}\p{Script=Hangul}])，([\p{L}\p{M}・·-]+)$/u.exec(name);
  if (divided) return { family: divided[1], given: divided[2] };
  let family: string | undefined;
  if (/^\p{Script=Hangul}{2,4}$/u.test(name)) {
    family = koreanCompounds.find(s => name.startsWith(s));
    if (!family && name.length <= 3 && koreanFamilies.includes(name[0])) family = name[0];
  } else if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,8}$/u.test(name)) {
    if (nativeScript(context) === 'kana' || /書房|株式会社|東京都/u.test(context)) {
      family = japaneseFamilies.find(s => name.startsWith(s));
    } else if (/^\p{Script=Han}{2,4}$/u.test(name) && nativeScript(context) !== 'hangul') {
      family = chineseCompounds.find(s => name.startsWith(s));
      if (!family && name.length <= 3 && chineseFamilies.includes(name[0])) family = name[0];
    }
  }
  return family && name.length > family.length ? { family, given: name.slice(family.length) } : null;
}

const unavailableCredit = /^(?:(?:author|editor|name)\s+)?(?:unknown|anonymous|unnamed|various(?: authors)?|multiple authors|no author|not (?:given|listed|known))(?:\s+author)?$|^(?:作者不[详詳]|佚名|不[详詳]|著者不明|저자 미상)$/iu;
const publisherCredit = /\b(?:press|publishers?|publishing|editions|verlag)\b|出版社|書房|출판사/iu;
export function firstCredit(byline: string, context: string): AuthorCredit | null {
  const first = byline.split(/[;；、]|\s+(?:and|&)\s+/iu)[0].trim();
  const name = first
    .replace(authorLabel, '').replace(/^(?:edited by|written by|by)\s+/iu, '')
    .replace(/\s*[(（](?:eds?\.?|editors?|authors?|編|编|著)[)）]$/iu, '').trim();
  if (unavailableCredit.test(name)) return null;
  // A publisher and place often follow a missing credit in downloaded records.
  if (name === first && publisherCredit.test(name)) return null;
  if (nativeScript(name)) return splitNativeCredit(name.replace(/(?:[（(](?:著|編著|编著)[）)]|[编編]著|著)$/u, ''), context);
  if (!name || name.length > 130) return null;
  if (/\b(?:museum|institute|university|association|council|committee|foundation|press|society|collective)\b/iu.test(name)) return { family: name, given: '' };
  const inverted = name.split(/,\s*/u);
  if (inverted.length === 2 && inverted.every(s => !!s && nameWord.test(s))) return { family: inverted[0], given: inverted[1] };
  if (!nameWord.test(name)) return null;
  const words = name.split(/\s+/u);
  if (words.length < 2 || words.length > 7) return null;
  let start = words.length - 1;
  while (start > 1 && /^(?:da|de|del|della|der|di|du|la|le|van|von)$/iu.test(words[start - 1])) start--;
  return { family: words.slice(start).join(' '), given: words.slice(0, start).join(' ') };
}

function catalogueYear(fields: string[]): string {
  const years = new Set(fields.flatMap(s => yearDigits(s).match(bookYear) ?? []));
  return years.size === 1 ? [...years][0] : '';
}

export function catalogueTitle(value: string): string {
  // Book catalogues sometimes append both "(Volume N)" and "(Series name (N))".
  // A single genuine volume number remains part of the title.
  const title = value.replace(/\s*\(vol(?:ume)?\.?\s+(\d+)\)\s*\([^()]+\(\s*\1\s*\)\s*\)\s*$/iu, '')
    .replace(/\s+_\s+/gu, ': ').trim();
  const english = /\b(?:the|and|with|from|towards?|between|through|without|among|into|under|over)\b/iu;
  return canUseEnglishCase(title) && english.test(title) ? englishTitleCase(title) : title;
}

const titleLabel = /^(?:title|book title|书名|書名|标题|標題|タイトル|서명|제목)\s*[:：]\s*/iu;
const authorLabel = /^(?:authors?|editors?|作者|编者|編者|著者|저자|편자)\s*[:：]\s*/iu;
const yearLabel = /^(?:year|date|published|publication (?:year|date)|年份|出版[年日期]+|출판[연년]도|출판일)\s*[:：]\s*/iu;

/** Words that could each be either a book title or a personal name need another source of evidence. */
function bylineWeight(value: string, context: string): number {
  const credit = firstCredit(value, context);
  if (!credit) return 0;
  if (authorLabel.test(value) || /^(?:edited by|written by)\s|\((?:eds?\.?|editors?|authors?)\)|[（(]著[）)]|著$/iu.test(value)) return 2;
  const people = value.split(/[;；]|\s+(?:and|&)\s+/iu);
  if (people.length > 1) return people.slice(0, 2).every(person => bylineWeight(person.trim(), context) > 0) ? 2 : 0;
  if (nativeScript(value)) {
    if (/^\p{Script=Hangul}+$/u.test(credit.family) && credit.family.length > 1 && !koreanCompounds.includes(credit.family) && !clearOrganisation.test(credit.family)) return 0;
    return 1;
  }
  if (/['’]s\b|\b(?:the|and|of|with|from|towards?|between|through|without)\b/iu.test(value)) return 0;
  if (/^by\s+/iu.test(value)) return 2;
  if (value.split(/\s+/u).some(s => /^\p{Ll}/u.test(s) && !/^(?:da|de|del|della|der|di|du|la|le|van|von)$/iu.test(s))) return 0;
  return /,|(?:^|\s)\p{Lu}\.?(?=\s|$)/u.test(value) ? 2 : 1;
}

/** Even without an edition year, a title and byline can identify a book for catalogue lookup. */
export function parseCatalogueFields(input: string): ReferenceFields | null {
  if (input.length > 64 * 1024) return null;
  const fields = cleanedFields(input);
  // Treat newlines as fields only when the labels identify the whole block.
  if (fields.length === 1) {
    const lines = fields[0].split('\n');
    if (!lines.some(line => titleLabel.test(line)) || !lines.some(line => authorLabel.test(line))) return null;
    fields.splice(0, 1, ...lines);
  }
  const years = fields.filter(s => yearLabel.test(s));
  const body = fields.filter(s => !yearLabel.test(s));
  const context = body.join(' ');
  const titles = body.filter(s => titleLabel.test(s));
  const authors = body.filter(s => authorLabel.test(s));
  if (titles.length > 1 || authors.length > 1) return null;
  let [titleField, byline] = body;
  if (!titleField || !byline) return null;
  if (titles.length || authors.length) {
    titleField = titles[0] ?? body.find(s => s !== authors[0]) ?? '';
    byline = authors[0] ?? body.find(s => s !== titles[0]) ?? '';
  } else {
    const first = bylineWeight(titleField, context), second = bylineWeight(byline, context);
    if (first === second) return null;
    if (first > second) {
      if (unavailableCredit.test(byline) || publisherCredit.test(byline)) return null;
      [titleField, byline] = [byline, titleField];
    }
  }
  const title = catalogueTitle(titleField.replace(titleLabel, ''));
  const author = firstCredit(byline, context);
  const edition = years.length ? years : body.filter(s => s !== titleField && s !== byline);
  return title && author ? { ...author, title, year: catalogueYear(edition) } : null;
}

/** Resolve one pasted catalogue record or citation with enough evidence for an immediately copyable name. */
export function parsePastedReference(input: string): ReferenceFields | null {
  if (!input.trim() || input.length > 64 * 1024) return null;
  if (catalogueSeparator.test(input) || input.split(/\r?\n/u).some(line => titleLabel.test(line.trim()))) {
    const fields = parseCatalogueFields(input);
    return fields && formatFilename(fields).filename ? fields : null;
  }
  const text = compactReference(input);
  const parsed = parseCitation(text);
  if (!parsed) return null;
  const author = parsed.unresolvedCredit ? firstCredit(parsed.unresolvedCredit, text) : parsed;
  if (!author) return null;
  const fields = { family: author.family, given: author.given, title: catalogueTitle(parsed.title), year: parsed.year };
  return formatFilename(fields).filename ? fields : null;
}
