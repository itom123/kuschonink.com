import { formatFilename, parsePastedReference, type ReferenceFields } from '../lib/naming';
import { setText, type Bi } from './admin/ui';

const onLock = new WeakMap<HTMLElement, () => void>();
const localUsage = { en: '0 API tokens.', zh: '本地生成，0 个 API token。' };
const missing = { en: 'Add the title as printed to the pasted record.', zh: '请在原文中补上书上的完整书名。' };
const missingDetail: Record<string, Bi> = {
  title: missing,
  family: { en: 'Add the credited author or editor to the pasted record.', zh: '请在原文中补上署名作者或编者。' },
  year: { en: 'Add the publication year for this edition to the pasted record.', zh: '请在原文中补上这个版本的出版年份。' },
};
const shorter = { en: 'Paste just the book record, including its title, author or editor, and year.', zh: '请只粘贴这本书的书名、作者或编者及年份等书目信息。' };
const errors: Record<string, Bi> = {
  'key-required': { en: 'Enter your AG key to read this record.', zh: '请输入 AG 密钥以识别这条书目。' },
  'key-rejected': { en: 'AG rejected the key. Check its access and try again.', zh: 'AG 未接受此密钥，请检查权限后重试。' },
  'invalid-key': { en: 'Check the AG key and try again.', zh: '请检查 AG 密钥后重试。' },
  'rate-limited': { en: 'Too many requests. Try again in a minute.', zh: '请求过于频繁，请稍后再试。' },
  'catalogue-unavailable': { en: 'The catalogue is unavailable. Try again. 0 AG tokens used.', zh: '书目查询暂时不可用，请重试。已使用 0 个 AG token。' },
  'provider-unavailable': { en: 'AG is unavailable. Try again shortly.', zh: 'AG 暂时不可用，请稍后再试。' },
  'unreadable-citation': missing,
  'citation-too-long': shorter,
};

function lock(root: HTMLElement) {
  onLock.get(root)?.();
  for (const field of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')) field.value = '';
  setText(root.closest('article.wordpad') ?? root, { en: 'This note is locked. Sign in and reopen it to continue.', zh: '本笔记已锁定。请登录后重新打开。' });
}

document.addEventListener('admin:change', event => {
  if ((event as CustomEvent<{ admin: boolean }>).detail?.admin === false)
    document.querySelectorAll<HTMLElement>('[data-naming-tool]').forEach(lock);
});
window.addEventListener('pageshow', event => {
  if (event.persisted && document.querySelector('[data-naming-tool]')) location.reload();
});

type Source = { label: string; url: string };
type ParsedRecord = ReferenceFields & { error?: string; missing?: string[]; usage?: { input: number; output: number }; source?: string; sourceUrl?: string; modelUsed?: boolean };
type Result = { filename: string; message: Bi; retry?: boolean; source?: Source };

function usageText({ usage, source, modelUsed }: ParsedRecord): Bi {
  if (usage && Number.isSafeInteger(usage.input) && usage.input >= 0 && Number.isSafeInteger(usage.output) && usage.output >= 0) {
    return { en: 'AG · ' + usage.input + ' input and ' + usage.output + ' output tokens.', zh: 'AG · 输入 ' + usage.input + '、输出 ' + usage.output + ' 个 token。' };
  }
  if (source && !modelUsed) return { en: 'Catalogue match · 0 API tokens.', zh: '目录匹配，0 个 API token。' };
  if (modelUsed === false) return { en: '0 API tokens.', zh: '0 个 API token。' };
  return { en: 'Read by AG. Token count unavailable.', zh: '已通过 AG 识别，未返回 token 用量。' };
}

function catalogueSource(record: ParsedRecord): Source | undefined {
  if (!record.source || !record.sourceUrl) return;
  try {
    const url = new URL(record.sourceUrl);
    if (url.protocol === 'https:' && !url.username && !url.password) return { label: record.source, url: url.href };
  } catch { /* No link for an invalid catalogue address. */ }
}

function missingText(record: ParsedRecord): Bi {
  const field = record.missing?.find(name => Object.hasOwn(missingDetail, name))
    ?? ['title', 'family', 'year'].find(name => !record[name as keyof ReferenceFields]);
  const hint = record.error === 'unmatched-title'
    ? { en: 'No clear catalogue match. Add an ISBN or the author’s name to the same box.', zh: '未找到明确匹配的书目。请在同一文本框补上 ISBN 或作者姓名。' }
    : field ? missingDetail[field] : missing;
  if (!record.usage && !record.source && record.modelUsed === undefined) return hint;
  const usage = usageText(record);
  return { en: hint.en + ' ' + usage.en, zh: hint.zh + usage.zh };
}

export function initNaming(root: HTMLElement): void {
  if (root.dataset.namingReady) return;
  root.dataset.namingReady = '1';
  const source = root.querySelector<HTMLTextAreaElement>('[name="citation"]')!;
  const output = root.querySelector<HTMLOutputElement>('[data-filename]')!;
  const result = root.querySelector<HTMLElement>('.naming-result')!;
  const copy = root.querySelector<HTMLButtonElement>('[data-copy]')!;
  const status = root.querySelector<HTMLElement>('[data-status]')!;
  const generate = root.querySelector<HTMLButtonElement>('[data-generate]')!;
  const key = root.querySelector<HTMLInputElement>('[name="ag-key"]')!;
  const keyDetails = root.querySelector<HTMLDetailsElement>('[data-key-details]')!;
  const needsKey = root.dataset.siteKey !== 'yes';

  // Retain a few completed extractions only while this private window is open.
  const recent = new Map<string, Result>();
  let timer: number | undefined;
  let request: AbortController | undefined;
  let observed = '';
  let pasteOrDrop = false;

  function stop() {
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    root.removeAttribute('aria-busy');
  }
  onLock.set(root, () => { stop(); recent.clear(); observed = ''; });

  function show(value: Result) {
    output.value = value.filename;
    result.hidden = !value.filename;
    generate.hidden = !value.retry;
    setText(status, value.message);
    if (value.source) {
      const link = document.createElement('a');
      link.textContent = value.source.label;
      link.href = value.source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      status.append(' ', link);
    }
  }

  function remember(citation: string, value: Result) {
    if (recent.size >= 8 && !recent.has(citation)) recent.delete(recent.keys().next().value!);
    recent.set(citation, value);
    show(value);
  }

  async function generateFilename(text: string, allowAG: boolean, retry: boolean) {
    if (!root.isConnected || !text || text !== observed || request) return;
    const local = parsePastedReference(text);
    if (local) {
      const name = formatFilename(local);
      if (name.filename) { show({ filename: name.filename, message: localUsage }); return; }
    }
    const cached = recent.get(text);
    if (cached && !(retry && cached.retry)) { show(cached); return; }
    if (!allowAG) {
      generate.hidden = false;
      setText(status, { en: 'Ready to look up this record.', zh: '可以开始查找这条书目。' });
      return;
    }
    generate.hidden = true;
    const controller = new AbortController();
    request = controller;
    root.setAttribute('aria-busy', 'true');
    setText(status, { en: 'Looking up book details…', zh: '正在查找图书信息……' });
    try {
      const response = await fetch('/n/reference-naming/extract', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ citation: text, ...(needsKey && key.value.trim() ? { key: key.value.trim() } : {}) }),
      });
      if (!root.isConnected || controller.signal.aborted) return;
      if (response.status === 401) { lock(root); return; }
      const parsed: ParsedRecord = await response.json();
      if (!root.isConnected || controller.signal.aborted) return;
      if (!response.ok) {
        const error = parsed?.error ?? '';
        if (needsKey && ['key-required', 'key-rejected', 'invalid-key'].includes(error)) { keyDetails.hidden = false; keyDetails.open = true; }
        const unresolved = error === 'missing-details' || error === 'unreadable-citation' || error === 'unmatched-title';
        remember(text, { filename: '', message: unresolved ? missingText(parsed) : errors[error] ?? errors['provider-unavailable'],
          source: catalogueSource(parsed), retry: !unresolved && error !== 'citation-too-long' });
        return;
      }
      const valid = parsed && [parsed.family, parsed.given, parsed.title, parsed.year].every(v => typeof v === 'string');
      const filename = valid ? formatFilename(parsed).filename : '';
      remember(text, { filename, message: filename ? usageText(parsed) : missingText(parsed), source: catalogueSource(parsed) });
    } catch {
      if (root.isConnected && !controller.signal.aborted) {
        remember(text, { filename: '', message: errors['provider-unavailable'], retry: true });
      }
    } finally {
      if (request === controller) { request = undefined; root.removeAttribute('aria-busy'); }
    }
  }

  function schedule(allowAG: boolean, retry = false) {
    const text = source.value.trim();
    if (text === observed && (request || !result.hidden)) return;
    stop();
    observed = text;
    output.value = '';
    result.hidden = true;
    generate.hidden = true;
    setText(copy, { en: 'Copy filename', zh: '复制文件名' });
    status.replaceChildren();
    if (!text) return;
    if (text.length > 65536) { setText(status, shorter); return; }
    timer = window.setTimeout(() => void generateFilename(text, allowAG, retry), 180);
  }

  // The clipboard event covers browsers that omit inputType on the subsequent input.
  for (const type of ['paste', 'drop']) source.addEventListener(type, () => {
    pasteOrDrop = true;
    window.setTimeout(() => { pasteOrDrop = false; }, 0);
  });
  source.addEventListener('input', event => {
    const type = (event as InputEvent).inputType;
    schedule(pasteOrDrop || type === 'insertFromPaste' || type === 'insertFromDrop');
  });
  generate.addEventListener('click', () => schedule(true, true));
  source.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); schedule(true, true); }
  });
  copy.addEventListener('click', async () => {
    const filename = output.value;
    if (!filename) return;
    try {
      await navigator.clipboard.writeText(filename);
      if (output.value === filename) setText(copy, { en: 'Copied', zh: '已复制' });
    } catch {
      if (output.value !== filename) return;
      output.focus();
      const range = document.createRange();
      range.selectNodeContents(output);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setText(status, { en: 'Filename selected. Use Copy on your device.', zh: '已选中文件名，请使用设备上的复制功能。' });
    }
  });
}
