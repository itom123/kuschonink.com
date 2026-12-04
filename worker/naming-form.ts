// Only fixed interface strings go here. The private note itself comes from Notes.
const words = (en: string, zh: string) =>
  `<span data-l="en">${en}</span><span data-l="zh" lang="zh-Hans">${zh}</span>`;

export const NAMING_FORM = `
<section class="naming" data-naming-tool data-site-key="__KUS_NAMING_SITE_KEY__">
  <noscript>${words('Turn on JavaScript to generate a filename.', '请启用 JavaScript 以生成文件名。')}</noscript>
  <label>${words('Paste book details', '粘贴图书信息')}
    <textarea name="citation" rows="4" autocomplete="off" spellcheck="false"></textarea>
  </label>
  <small>${words('A title alone uses a free catalogue search. AG can help with mixed book details.', '只粘贴书名会免费查询书目。格式混杂的图书信息可由 AG 协助识别。')}</small>
  <details data-key-details hidden>
    <summary>${words('AG key for this tab', '本标签页的 AG 密钥')}</summary>
    <label>${words('Personal AG key', '个人 AG 密钥')}<input name="ag-key" type="password" autocomplete="off" spellcheck="false"></label>
  </details>
  <div class="naming-result" hidden>
    <label>${words('Filename', '文件名')}<output data-filename tabindex="0" dir="auto"></output></label>
    <button type="button" data-copy>${words('Copy filename', '复制文件名')}</button>
  </div>
  <div class="naming-status"><span role="status" data-status></span> <button type="button" data-generate hidden>${words('Generate filename', '生成文件名')}</button></div>
</section>`;
