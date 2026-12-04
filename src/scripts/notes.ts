// Notes (/n/<slug>, docs/NOTES.md): what WordPad does in the reader's browser.
// - its own menus, Print, text size, reading mode and an aligned ruler;
// - Obsidian's foldable callouts ([!tip]- folded, [!tip]+ open), with the
//   tree-view +/- box of Windows 98;
// - Mermaid diagrams, drawn as a Word 97 drawing would be (black lines on
//   white, Arial, the 16-colour palette for charts);
// - colours in code with a language, as Visual Basic 6's editor showed them.
// Mermaid and highlight.js are loaded only for a note that has a diagram or
// coloured code. Without JavaScript the note still reads: callouts open,
// diagrams and code as plain code.
// Page content script: it may run more than once and only talks to the shell
// through window.kus98 (docs/DESKTOP.md, "Rules for page content scripts").
import type { MenuSpec } from './desktop/menu';
import { initNaming } from './naming';

interface Shell {
  menus?: (el: Element, provider: (name: string) => MenuSpec[] | null) => void;
}

/** What WordPad has under Insert and Format, all greyed out: a published note is read, not edited. */
const OWN: Record<string, MenuSpec[]> = {
  insert: [
    { label: '&Date and Time...', zh: '日期和时间(&D)...', disabled: true },
    { label: '&Object...', zh: '对象(&O)...', disabled: true },
  ],
  format: [
    { label: '&Font...', zh: '字体(&F)...', disabled: true },
    { label: 'Bullet &Style', zh: '项目符号样式(&S)', disabled: true },
    { label: '&Paragraph...', zh: '段落(&P)...', disabled: true },
    { label: '&Tabs...', zh: '制表位(&T)...', disabled: true },
  ],
};

const ZOOM = [90, 100, 110, 125, 150];
const readers = new WeakMap<HTMLElement, () => void>();

/** Reading preferences last for this window; nothing is written to storage. */
function reader(win: HTMLElement, article: HTMLElement): void {
  readers.get(win)?.();
  const body = article.closest<HTMLElement>('[data-window-body]')!;
  const ruler = win.querySelector<HTMLElement>('.wp-ruler');
  const band = ruler?.querySelector<HTMLElement>('.wp-ruler-text');
  const zoom = win.querySelector<HTMLSelectElement>('[data-wp-zoom]');
  const reading = win.querySelector<HTMLButtonElement>('[data-wp-reading]');
  const abort = new AbortController();
  const { signal } = abort;

  const align = () => {
    if (!ruler || !band || !ruler.getClientRects().length || !article.isConnected) return;
    const rect = article.getBoundingClientRect();
    const style = getComputedStyle(article);
    const left = parseFloat(style.paddingLeft);
    const width = rect.width - left - parseFloat(style.paddingRight);
    band.style.left = `${rect.left + left - ruler.getBoundingClientRect().left}px`;
    band.style.width = `${width}px`;
    band.style.setProperty('--wp-inch', `${width / 7}px`);
  };
  const sync = () => {
    const value = Number(win.dataset.wpZoom);
    const size = ZOOM.includes(value) ? value : 100;
    win.dataset.wpZoom = String(size);
    win.style.setProperty('--wp-zoom', String(size / 100));
    if (zoom) zoom.value = String(size);
    reading?.setAttribute('aria-pressed', String(win.dataset.wpReading === 'true'));
    for (const button of win.querySelectorAll<HTMLButtonElement>('[data-wp-step]')) {
      button.disabled = Number(button.dataset.wpStep) < 0 ? size === ZOOM[0] : size === ZOOM.at(-1);
    }
    align();
  };
  // Keep the current paragraph in place as the text reflows.
  const change = (update: () => void) => {
    const top = body.getBoundingClientRect().top + body.clientTop;
    const anchor = [...article.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, p, li, pre, table, figure')]
      .find((el) => el.getClientRects().length && el.getBoundingClientRect().bottom > top);
    const before = anchor?.getBoundingClientRect().top ?? 0;
    const scrolled = body.scrollTop > 0;
    update();
    sync();
    if (scrolled && anchor) body.scrollTop += anchor.getBoundingClientRect().top - before;
  };
  win.addEventListener('click', (e) => {
    const button = (e.target as Element).closest<HTMLButtonElement>('button');
    if (!button || button.disabled) return;
    if (button.dataset.cmd === 'notes-print') window.print();
    else if (button.hasAttribute('data-wp-reading')) {
      change(() => { win.dataset.wpReading = String(win.dataset.wpReading !== 'true'); });
    } else if (button.hasAttribute('data-wp-step')) {
      const index = ZOOM.indexOf(Number(win.dataset.wpZoom)) + Number(button.dataset.wpStep);
      if (ZOOM[index] != null) change(() => { win.dataset.wpZoom = String(ZOOM[index]); });
    }
  }, { signal });
  zoom?.addEventListener('change', () => change(() => { win.dataset.wpZoom = zoom.value; }), { signal });
  const observer = new ResizeObserver(align);
  observer.observe(body);
  observer.observe(article);
  win.addEventListener('desktop:resize', align, { signal });
  win.addEventListener('animationend', align, { signal });
  const cleanup = () => {
    abort.abort();
    observer.disconnect();
    readers.delete(win);
  };
  win.addEventListener('desktop:close', cleanup, { once: true, signal });
  win.addEventListener('desktop:content', () => { if (!article.isConnected) cleanup(); }, { signal });
  readers.set(win, cleanup);
  sync();
}

export function initNotes(): void {
  for (const article of document.querySelectorAll<HTMLElement>('article.wordpad:not([data-ready])')) {
    article.dataset.ready = '';
    const win = article.closest<HTMLElement>('[data-window]');
    if (win) {
      const shell = (window as unknown as { kus98?: Shell }).kus98;
      // The provider stays with the window until the next page sets its own,
      // so it answers only while this note is on screen.
      shell?.menus?.(win, (name) => (article.isConnected ? (OWN[name] ?? null) : null));
      reader(win, article);
    }
    const naming = article.querySelector<HTMLElement>('[data-naming-tool]');
    if (naming) initNaming(naming);
    folds(article);
    void diagrams(article);
    void colours(article);
  }
}

// ---------------------------------------------------------------- callouts

let foldCount = 0;

/** A +/- box before the title of each foldable callout, as a Windows 98 tree view has. */
function folds(root: HTMLElement): void {
  for (const box of root.querySelectorAll<HTMLElement>('.callout[data-fold]')) {
    const title = box.querySelector<HTMLElement>(':scope > .callout-title');
    if (!title || title.querySelector('.callout-fold')) continue;
    const id = box.id || (box.id = `note-callout-${++foldCount}`);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'callout-fold';
    button.setAttribute('aria-controls', id);
    const sync = () => {
      const open = box.dataset.fold !== 'closed';
      button.setAttribute('aria-expanded', String(open));
      button.setAttribute('aria-label', `${open ? 'Fold' : 'Unfold'}: ${title.textContent?.trim() ?? ''}`);
    };
    button.addEventListener('click', (e) => {
      e.preventDefault();
      box.dataset.fold = box.dataset.fold === 'closed' ? 'open' : 'closed';
      sync();
    });
    title.prepend(button);
    sync();
  }
}

// ---------------------------------------------------------------- Mermaid

/** Windows 98: black on white, Arial, silver and navy, the 16-colour VGA palette for charts. */
const VGA = ['#000080', '#008080', '#800000', '#808000', '#800080', '#008000', '#808080', '#0000ff', '#ff0000', '#00ffff', '#ffff00', '#c0c0c0'];
const MERMAID_THEME = {
  fontFamily: 'Arial, Helvetica, "SimHei", "Heiti SC", sans-serif',
  fontSize: '14px',
  background: '#ffffff',
  primaryColor: '#ffffff',
  primaryTextColor: '#000000',
  primaryBorderColor: '#000000',
  secondaryColor: '#c0c0c0',
  secondaryTextColor: '#000000',
  secondaryBorderColor: '#000000',
  tertiaryColor: '#ffffe1',
  tertiaryTextColor: '#000000',
  tertiaryBorderColor: '#000000',
  textColor: '#000000',
  lineColor: '#000000',
  mainBkg: '#ffffff',
  nodeBorder: '#000000',
  clusterBkg: '#ffffff',
  clusterBorder: '#808080',
  titleColor: '#000000',
  edgeLabelBackground: '#ffffff',
  noteBkgColor: '#ffffe1',
  noteBorderColor: '#000000',
  noteTextColor: '#000000',
  actorBkg: '#c0c0c0',
  actorBorder: '#000000',
  actorTextColor: '#000000',
  actorLineColor: '#808080',
  signalColor: '#000000',
  signalTextColor: '#000000',
  labelBoxBkgColor: '#c0c0c0',
  labelBoxBorderColor: '#000000',
  labelTextColor: '#000000',
  loopTextColor: '#000000',
  activationBkgColor: '#c0c0c0',
  activationBorderColor: '#000000',
  sequenceNumberColor: '#ffffff',
  sectionBkgColor: '#c0c0c0',
  altSectionBkgColor: '#ffffff',
  sectionBkgColor2: '#dfdfdf',
  taskBkgColor: '#000080',
  taskBorderColor: '#000000',
  taskTextColor: '#ffffff',
  taskTextOutsideColor: '#000000',
  taskTextLightColor: '#ffffff',
  activeTaskBkgColor: '#008080',
  activeTaskBorderColor: '#000000',
  doneTaskBkgColor: '#808080',
  doneTaskBorderColor: '#000000',
  critBkgColor: '#800000',
  critBorderColor: '#000000',
  gridColor: '#c0c0c0',
  todayLineColor: '#ff0000',
  pieStrokeColor: '#000000',
  pieOuterStrokeColor: '#000000',
  pieTitleTextColor: '#000000',
  pieSectionTextColor: '#ffffff',
  pieLegendTextColor: '#000000',
  pieOpacity: '1',
  pieTitleTextSize: '17px',
  pieSectionTextSize: '14px',
  pieLegendTextSize: '14px',
  pieStrokeWidth: '1px',
  pieOuterStrokeWidth: '1px',
  ...Object.fromEntries(VGA.map((c, i) => [`pie${i + 1}`, c])),
  ...Object.fromEntries(VGA.slice(0, 8).map((c, i) => [`git${i}`, c])),
  ...Object.fromEntries(VGA.slice(0, 8).map((c, i) => [`cScale${i}`, c])),
};

type Mermaid = typeof import('mermaid')['default'];
let mermaidReady: Promise<Mermaid> | null = null;
let diagramCount = 0;

function loadMermaid(): Promise<Mermaid> {
  mermaidReady ??= import('mermaid').then(({ default: m }) => {
    // strict: no HTML or scripts from a diagram's text, no click handlers.
    m.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: MERMAID_THEME,
      fontFamily: MERMAID_THEME.fontFamily,
      // Straight connectors, as Word 97's drawing tools drew them.
      flowchart: { curve: 'linear' },
    });
    return m;
  });
  return mermaidReady;
}

async function diagrams(root: HTMLElement): Promise<void> {
  const blocks = [...root.querySelectorAll<HTMLElement>('pre > code.language-mermaid')];
  if (!blocks.length) return;
  let mermaid: Mermaid;
  try {
    mermaid = await loadMermaid();
  } catch {
    return; // stays as code
  }
  for (const code of blocks) {
    const pre = code.parentElement!;
    try {
      const { svg } = await mermaid.render(`note-diagram-${++diagramCount}`, code.textContent ?? '');
      const fig = document.createElement('figure');
      fig.className = 'note-diagram';
      fig.setAttribute('role', 'img');
      fig.setAttribute('aria-label', 'Diagram');
      fig.innerHTML = svg;
      pre.replaceWith(fig);
    } catch {
      pre.classList.add('note-diagram-error');
      pre.dataset.error = "This diagram couldn't be drawn. Its text is shown instead.";
    }
  }
}

// ---------------------------------------------------------------- code

type Hljs = typeof import('highlight.js/lib/common')['default'];
let hljsReady: Promise<Hljs> | null = null;

/** Colours in code that names its language (```js), as Visual Basic 6's editor showed them. */
async function colours(root: HTMLElement): Promise<void> {
  const blocks = [...root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]:not(.language-mermaid):not(.language-math)')];
  if (!blocks.length) return;
  let hljs: Hljs;
  try {
    hljs = await (hljsReady ??= import('highlight.js/lib/common').then((m) => m.default));
  } catch {
    return;
  }
  for (const code of blocks) {
    const lang = /language-([\w+#-]+)/.exec(code.className)?.[1];
    if (!lang || !hljs.getLanguage(lang)) continue;
    // highlight.js escapes the code itself; it never reads HTML from it.
    code.innerHTML = hljs.highlight(code.textContent ?? '', { language: lang, ignoreIllegals: true }).value;
    code.classList.add('hljs');
  }
}
