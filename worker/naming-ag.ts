const endpoint = 'https://api.getag.org/v1/chat/completions';
const fields = ['family', 'given', 'title', 'year'] as const;
type NamingFields = Record<typeof fields[number], string>;
interface Options {
  siteKey?: string;
  model?: string;
  allow: () => Promise<boolean>;
  fetch: typeof fetch;
}

const headers = { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff' };
const fail = (status: number, error: string) => Response.json({ error }, { status, headers });
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const tooLarge = Symbol('too large');

/** Check the bytes actually read, including for requests without Content-Length. */
async function readJson(message: Request | Response, limit: number): Promise<unknown> {
  const reader = message.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    if (Number(message.headers.get('Content-Length')) > limit) throw tooLarge;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw tooLarge;
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

const sourceText = (text: string) => text.normalize('NFC').replace(/\s+/gu, ' ').trim();
const escapePattern = (value: string) => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const nativeScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const authorSeparator = '[\\s,，、]+';

/** A match must cover the printed name, including names followed immediately by an attribution such as 著. */
function printedName(source: string, pattern: string): boolean {
  const edge = "[\\p{L}\\p{M}\\p{N}'’\\p{Pd}]";
  return new RegExp('(?<!' + edge + ')(?:' + pattern + ')(?=(?:編著|编著|著|編|编|撰|지음)?(?!' + edge + '))', 'u').test(source);
}

function matchAuthor(source: string, result: NamingFields): boolean {
  if ([result.family, result.given].some(name => name && !/[\p{L}\p{N}]/u.test(name))) return false;
  const family = escapePattern(result.family);
  const given = escapePattern(result.given);
  if (!family || !given) return !(family || given) || printedName(source, family || given);
  const native = nativeScript.test(result.family + result.given);
  if (printedName(source, family + authorSeparator + given)) return true;
  if (!native) return printedName(source, given + authorSeparator + family);
  if (printedName(source, '(?:姓氏|姓|성|Family name)\\s*[:：]\\s*' + family) &&
      printedName(source, '(?:名|이름|Given name)\\s*[:：]\\s*' + given)) return true;
  // The text confirms the entire credit but offers no evidence of its internal division.
  for (const credit of [result.family + result.given, result.given + result.family]) {
    if (printedName(source, escapePattern(credit))) {
      result.family = credit;
      result.given = '';
      return true;
    }
  }
  return false;
}

function tokenUsage(payload: unknown): { input: number; output: number } | undefined {
  if (!isRecord(payload) || !isRecord(payload.usage)) return;
  const { prompt_tokens: input, completion_tokens: output } = payload.usage;
  if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 &&
      typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) return { input, output };
}

function yearDigits(text: string): string {
  const digits = '〇一二三四五六七八九';
  return text.replace(/[０-９]/gu, digit => String(digit.charCodeAt(0) - 0xff10))
    .replace(/(?<![〇零一二三四五六七八九十百千万萬])[〇零一二三四五六七八九]{4}(?=\s*年)/gu,
      year => [...year].map(c => c === '零' ? 0 : digits.indexOf(c)).join(''));
}

/** Remove one pair enclosing the entire title and keep quotation marks within it. */
function titleText(text: string): string {
  const open = text.charAt(0);
  const close = ({ '《': '》', '〈': '〉', '『': '』', '「': '」', '≪': '≫' } as Record<string, string>)[open];
  if (!close || !text.endsWith(close)) return text;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === open) depth++;
    if (text[i] === close && --depth === 0) return i === text.length - 1 ? text.slice(1, -1).trim() : text;
  }
  return text;
}

function extracted(payload: unknown, citation: string, key: string): NamingFields | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length !== 1) return null;
  const choice = payload.choices[0];
  if (!isRecord(choice) || choice.finish_reason !== 'stop' || !isRecord(choice.message) || typeof choice.message.content !== 'string') return null;
  const output: unknown = JSON.parse(choice.message.content);
  if (!isRecord(output) || Object.keys(output).length !== fields.length) return null;
  const result = { family: '', given: '', title: '', year: '' };
  const source = sourceText(citation);
  for (const field of fields) {
    const value = output[field];
    if (typeof value !== 'string' || value.length > (field === 'title' ? 1000 : 160) || /[\u0000-\u001f\u007f]/u.test(value) || value.includes(key)) return null;
    result[field] = sourceText(value);
  }
  result.title = titleText(result.title);
  const titleAt = source.lastIndexOf(result.title);
  if (result.title && (titleAt < 0 || !/[\p{L}\p{N}]/u.test(result.title))) return null;
  const creditSource = result.title ? source.slice(0, titleAt) + ' # ' + source.slice(titleAt + result.title.length) : source;
  if (!matchAuthor(creditSource, result)) return null;
  if (result.year) {
    result.year = yearDigits(result.year).replace(/\s*[年년]$/u, '');
    if (!/^\d{4}$/.test(result.year) || !new RegExp('(?<![\\p{N}A-Za-z])' + result.year + '(?![\\p{N}A-Za-z])', 'u').test(yearDigits(creditSource))) return null;
  }
  return fields.some(field => result[field]) ? result : null;
}

export async function extractNaming(req: Request, opts: Options): Promise<Response> {
  if (req.method !== 'POST') return fail(405, 'method-not-allowed');
  const site = req.headers.get('Sec-Fetch-Site');
  if (req.headers.get('Origin') !== new URL(req.url).origin || (site && site !== 'same-origin')) return fail(403, 'invalid-origin');
  if (req.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return fail(415, 'invalid-content-type');

  let input: unknown;
  try {
    input = await readJson(req, 10 * 1024);
  } catch (error) {
    return error === tooLarge ? fail(413, 'body-too-large') : fail(400, 'invalid-input');
  }
  if (!isRecord(input) || Object.keys(input).some(k => k !== 'citation' && k !== 'key') || typeof input.citation !== 'string') return fail(400, 'invalid-input');
  const citation = input.citation.trim();
  if (!citation) return fail(400, 'invalid-input');
  if (input.citation.length > 1400) return fail(413, 'citation-too-long');
  if (input.key !== undefined && typeof input.key !== 'string') return fail(400, 'invalid-input');
  const key = opts.siteKey?.trim() || input.key?.trim();
  if (!key) return fail(503, 'key-required');
  if (!/^[!-~]{8,512}$/.test(key)) return fail(400, 'invalid-key');

  let response: Response;
  try {
    if (!await opts.allow()) return fail(429, 'rate-limited');
    response = await opts.fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: opts.model?.trim() || 'gpt-5.6-luna',
        max_completion_tokens: 250,
        messages: [
          { role: 'system', content: 'Citation data to JSON only: {"family":"","given":"","title":"","year":""}. Copy first author and title with subtitle, preserving script, spelling and punctuation. For Chinese, Japanese and Korean respect printed name order and full given names. Never transliterate or invent initials. If division is unclear, copy the whole name into family, leave given empty. Give a printed four-digit publication year as ASCII digits. Leave uncertain fields empty.' },
          { role: 'user', content: citation },
        ],
      }),
    });
  } catch {
    return fail(503, 'provider-unavailable');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) return fail(422, 'key-rejected');
    if (response.status === 429) return fail(429, 'rate-limited');
    return fail(503, 'provider-unavailable');
  }
  try {
    const payload = await readJson(response, 16 * 1024);
    const result = extracted(payload, citation, key);
    if (result) return Response.json({ ...result, usage: tokenUsage(payload) }, { headers });
  } catch {
    // Never return a provider's raw reply, citation, or credential in an error.
  }
  return fail(422, 'unreadable-citation');
}
