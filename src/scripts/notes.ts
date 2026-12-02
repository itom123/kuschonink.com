// Notes (/n/<slug>, docs/NOTES.md): WordPad's own menus and its Print button.
// Page content script: it may run more than once and only talks to the shell
// through window.kus98 (docs/DESKTOP.md, "Rules for page content scripts").
import type { MenuSpec } from './desktop/menu';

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

export function initNotes(): void {
  for (const article of document.querySelectorAll<HTMLElement>('article.wordpad:not([data-ready])')) {
    article.dataset.ready = '';
    const win = article.closest<HTMLElement>('[data-window]');
    if (!win) continue;
    const shell = (window as unknown as { kus98?: Shell }).kus98;
    // The provider stays with the window until the next page sets its own,
    // so it answers only while this note is on screen.
    shell?.menus?.(win, (name) => (article.isConnected ? (OWN[name] ?? null) : null));
    if (win.dataset.notesPrint == null) {
      win.dataset.notesPrint = '';
      win.addEventListener('click', (e) => {
        const b = (e.target as Element).closest('[data-cmd="notes-print"]');
        if (b && win.querySelector('article.wordpad')) window.print();
      });
    }
  }
}
