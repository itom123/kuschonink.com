// Only fixed interface strings go here. The private note itself comes from Notes.
const words = (en: string, zh: string) =>
  `<span data-l="en">${en}</span><span data-l="zh" lang="zh-Hans">${zh}</span>`;

export const NAMING_FORM = `
<section class="naming" data-naming-tool data-site-key="__KUS_NAMING_SITE_KEY__">
  <noscript>${words('Turn on JavaScript to format a filename in this tab.', '请启用 JavaScript，在本页生成文件名。')}</noscript>
  <fieldset>
    <legend>${words('Publication details', '出版信息')}</legend>
    <p data-script hidden></p>
    <div class="naming-review" data-credit-review hidden>
      <label>${words('Author as printed', '原文作者署名')}<input name="credit" type="text" readonly></label>
      <p>${words('Enter the family name and full given name below, or keep this credit together.', '请在下方分别填写姓和完整的名，也可以保留整段署名。')}</p>
      <button type="button" data-keep-credit>${words('Use whole credit', '使用完整署名')}</button>
    </div>
    <div class="naming-fields">
      <label>${words('Family name or organisation', '姓氏或机构名称')}<input name="family" type="text" autocomplete="off"></label>
      <label>${words('Given name(s), if applicable', '名（如有，请填全名）')}<input name="given" type="text" autocomplete="off"></label>
      <div class="naming-wide"><label>${words('Title and subtitle', '正标题和副标题')}<input name="title" type="text" autocomplete="off"></label>
      <button type="button" data-title-case>${words('Apply English title case', '应用英文标题大小写')}</button></div>
      <label>${words('Publication year', '出版年份')}<input name="year" type="text" inputmode="numeric" maxlength="12" autocomplete="off"></label>
    </div>
  </fieldset>
  <div class="naming-result">
    <label>${words('Filename', '文件名')}<textarea name="filename" rows="2" readonly spellcheck="false"></textarea></label>
    <div class="naming-actions"><button type="button" data-copy disabled>${words('Copy filename', '复制文件名')}</button>
    <span role="status" data-format-status></span></div>
    <small>${words('Local formatting and copying use 0 API tokens.', '本地命名和复制使用 0 个 API token。')} <span data-ag-usage role="status"></span></small>
  </div>
  <details>
    <summary>${words('Fill from a citation', '从引文填写')}</summary>
    <label>${words('Paste one citation (up to 1,400 characters)', '粘贴一条引文（最多 1,400 个字符）')}<textarea name="citation" rows="3" maxlength="1400" autocomplete="off"></textarea></label>
    <label class="naming-key" hidden>${words('Personal AG API key for this tab', '本标签页使用的个人 AG API 密钥')}<input name="ag-key" type="password" autocomplete="off" spellcheck="false"></label>
    <div class="naming-actions"><button type="button" data-read>${words('Read locally', '在本地提取')}</button>
    <button type="button" data-ag>${words('Send citation to AG', '发送引文到 AG')}</button></div>
    <p role="status" data-read-status></p>
  </details>
</section>`;
