import { canUseEnglishCase, englishTitleCase, formatFilename, nativeScript, parseCitation, type CitationResult, type NativeScript, type ReferenceFields } from '../lib/naming';
import { setText, type Bi } from './admin/ui';

const pending = new WeakMap<HTMLElement, AbortController>();
const fields = ['family', 'given', 'title', 'year'] as const;
const scripts: Record<NativeScript, Bi> = {
  han: { en: 'Han characters detected. Full native given names are kept.', zh: '已识别汉字。姓名保留原文全名。' },
  kana: { en: 'Japanese kana detected. Full native given names are kept.', zh: '已识别日文假名。姓名保留原文全名。' },
  hangul: { en: 'Korean Hangul detected. Full native given names are kept.', zh: '已识别韩文字母。姓名保留原文全名。' },
  mixed: { en: 'Kana and Hangul detected. Full native given names are kept.', zh: '已识别日文假名和韩文字母。姓名保留原文全名。' },
};
const errors: Record<string, Bi> = {
  'key-required': { en: 'Enter your AG API key to use AG.', zh: '请先输入个人 AG API 密钥。' },
  'key-rejected': { en: 'AG rejected the API key. Check the key and its access.', zh: 'AG 未接受此密钥，请检查密钥及其权限。' },
  'rate-limited': { en: 'Too many requests. Try again later.', zh: '请求过于频繁，请稍后重试。' },
  'provider-unavailable': { en: 'AG could not be reached. You can still enter the details above.', zh: '无法连接 AG，仍可在上方手动填写。' },
  'unreadable-citation': { en: 'AG could not read this citation. Enter the details above.', zh: 'AG 无法识别这条引文，请在上方填写。' },
  'citation-too-long': { en: 'Use up to 1,400 characters.', zh: '请将引文缩短至 1,400 个字符以内。' },
};

function lock(root: HTMLElement) {
  pending.get(root)?.abort();
  for (const field of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')) field.value = '';
  const note = root.closest<HTMLElement>('article.wordpad') ?? root;
  setText(note, { en: 'This note is locked. Sign in and reopen it to continue.', zh: '本笔记已锁定。请登录后重新打开。' });
}

// One document listener covers every WordPad window without retaining closed windows.
document.addEventListener('admin:change', event => {
  if ((event as CustomEvent<{ admin: boolean }>).detail?.admin === false)
    document.querySelectorAll<HTMLElement>('[data-naming-tool]').forEach(lock);
});

// A tab restored from the browser's back/forward cache must check its session again.
window.addEventListener('pageshow', event => {
  if (event.persisted && document.querySelector('[data-naming-tool]')) location.reload();
});

export function initNaming(root: HTMLElement): void {
  if (root.dataset.namingReady) return;
  root.dataset.namingReady = '1';
  const input = (name: string) => root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const citation = root.querySelector<HTMLTextAreaElement>('[name="citation"]')!;
  const filename = root.querySelector<HTMLTextAreaElement>('[name="filename"]')!;
  const key = input('ag-key');
  const copy = root.querySelector<HTMLButtonElement>('[data-copy]')!;
  const read = root.querySelector<HTMLButtonElement>('[data-read]')!;
  const ag = root.querySelector<HTMLButtonElement>('[data-ag]')!;
  const formatStatus = root.querySelector<HTMLElement>('[data-format-status]')!;
  const readStatus = root.querySelector<HTMLElement>('[data-read-status]')!;
  const scriptStatus = root.querySelector<HTMLElement>('[data-script]')!;
  const creditReview = root.querySelector<HTMLElement>('[data-credit-review]')!;
  const titleCase = root.querySelector<HTMLButtonElement>('[data-title-case]')!;
  const agUsage = root.querySelector<HTMLElement>('[data-ag-usage]')!;
  const usePersonalKey = root.dataset.siteKey !== 'yes';
  key.closest('label')!.hidden = !usePersonalKey;
  let revision = 0;

  function detect() {
    const title = input('title').value;
    const script = nativeScript([title, input('family').value, input('given').value, input('credit').value, citation.value].join(' '));
    scriptStatus.hidden = !script;
    if (script) setText(scriptStatus, scripts[script]);
    titleCase.disabled = !canUseEnglishCase(title);
  }
  function render() {
    detect();
    const result = formatFilename({ family: input('family').value, given: input('given').value, title: input('title').value, year: input('year').value });
    filename.value = result.filename;
    copy.disabled = !result.filename;
    if (result.problem === 'year') setText(formatStatus, { en: 'Enter a four-digit year.', zh: '请输入四位数年份。' });
    else if (result.problem === 'length') setText(formatStatus, { en: 'Shorten the name or title to fit a filename.', zh: '请缩短姓名或标题，确保文件名长度合适。' });
    else if (result.problem === 'missing') setText(formatStatus, { en: 'Enter the family name or organisation, title and year.', zh: '请填写姓氏或机构名称、标题和年份。' });
    else formatStatus.replaceChildren();
  }
  function fill(result: CitationResult) {
    input('credit').value = result.unresolvedCredit ?? '';
    creditReview.hidden = !result.unresolvedCredit;
    for (const field of fields) input(field).value = result[field];
    ++revision;
    render();
  }
  root.addEventListener('input', event => {
    ++revision;
    readStatus.replaceChildren();
    if (fields.some(field => event.target === input(field))) render();
    else if (event.target === citation) detect();
  });
  root.querySelector('[data-keep-credit]')!.addEventListener('click', () => {
    input('family').value = input('credit').value;
    input('given').value = '';
    input('credit').value = '';
    creditReview.hidden = true;
    ++revision;
    render();
  });
  titleCase.addEventListener('click', () => {
    const title = input('title');
    title.value = englishTitleCase(title.value);
    ++revision;
    render();
    title.focus();
  });
  read.addEventListener('click', () => {
    const result = parseCitation(citation.value);
    if (result) {
      fill(result);
      setText(readStatus, { en: 'Read locally. Check the details above.', zh: '已在本地提取，请核对上方信息。' });
    } else {
      setText(readStatus, { en: 'Could not identify a single-author citation. Enter the details above or send the citation to AG.', zh: '无法识别为单作者引文。请在上方填写，或将引文发送到 AG。' });
    }
  });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(filename.value);
      setText(formatStatus, { en: 'Copied.', zh: '已复制。' });
    } catch {
      filename.focus();
      filename.select();
      setText(formatStatus, { en: 'Filename selected. Use Copy on your device.', zh: '已选中文件名，请使用设备上的“复制”。' });
    }
  });
  ag.addEventListener('click', async () => {
    const text = citation.value.trim();
    if (!text) {
      setText(readStatus, { en: 'Paste a citation first.', zh: '请先粘贴引文。' });
      citation.focus();
      return;
    }
    if (text.length > 1400) { setText(readStatus, errors['citation-too-long']); return; }
    if (usePersonalKey && !key.value.trim()) { setText(readStatus, errors['key-required']); key.focus(); return; }
    const version = revision;
    const controller = new AbortController();
    pending.set(root, controller);
    ag.disabled = true;
    agUsage.replaceChildren();
    setText(readStatus, { en: 'Reading with AG…', zh: 'AG 正在提取……' });
    try {
      const response = await fetch('/n/reference-naming/extract', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(usePersonalKey ? { citation: text, key: key.value.trim() } : { citation: text }),
      });
      const result = await response.json() as ReferenceFields & { error?: string; usage?: { input: number; output: number } };
      if (!root.isConnected || controller.signal.aborted) return;
      if (!response.ok && response.status === 401 && result.error !== 'key-rejected') { lock(root); return; }
      if (response.ok) {
        const usage = result?.usage;
        if (usage && Number.isSafeInteger(usage.input) && usage.input >= 0 && Number.isSafeInteger(usage.output) && usage.output >= 0) {
          setText(agUsage, { en: 'Last AG request used ' + usage.input + ' input and ' + usage.output + ' output tokens.', zh: '上次 AG 请求使用了 ' + usage.input + ' 个输入 token 和 ' + usage.output + ' 个输出 token。' });
        } else {
          setText(agUsage, { en: 'AG did not report token usage.', zh: 'AG 未返回本次 token 用量。' });
        }
      }
      if (revision !== version) return;
      if (!response.ok) {
        setText(readStatus, errors[result.error ?? ''] ?? errors['provider-unavailable']);
      } else if (!result || !fields.every(field => typeof result[field] === 'string')) {
        setText(readStatus, errors['unreadable-citation']);
      } else {
        const local = parseCitation(text);
        const unseparated = !local && !result.given && nativeScript(result.family);
        const unresolvedCredit = local?.unresolvedCredit || (unseparated ? result.family : '');
        if (unresolvedCredit) fill({ ...result, unresolvedCredit, family: '', given: '' });
        else fill(result);
        setText(readStatus, { en: 'Proposed by AG. Check each field against your source.', zh: '以上为 AG 提取的结果，请与原文逐项核对。' });
      }
    } catch {
      if (root.isConnected && !controller.signal.aborted && revision === version) setText(readStatus, errors['provider-unavailable']);
    } finally {
      ag.disabled = false;
      pending.delete(root);
    }
  });
  render();
}
