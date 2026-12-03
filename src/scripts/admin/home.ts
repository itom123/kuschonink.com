// /admin: the hidden log-on, and once logged on, the folder of admin
// programs. Page content in a window: idempotent, keeps to its window, and
// asks the desktop through window.kus98 when it is there (docs/DESKTOP.md).
import { AW } from '../../lib/admin-words';
import { attr } from '../../lib/i18n';
import { adminOff, adminOn, api, forget, whoAmI } from './api';
import { newProject, uploadPicture } from './site';
import { el, kus, pick, setText } from './ui';

export function initAdminHome() {
  for (const root of document.querySelectorAll<HTMLElement>('[data-adm]:not([data-ready])')) {
    root.dataset.ready = '1';
    const status = root.querySelector<HTMLElement>('[data-adm-status]')!;
    const tools = root.querySelector<HTMLUListElement>('.adm-icons')!;
    const purpose = { en: 'Create a filename from the author, title and year.', zh: '根据作者、标题和年份生成文件名。' };
    const namingLink = el('a', { class: 'icon', href: '/n/reference-naming', ...attr('title', purpose) },
      el('span', { class: 'ico ico-documents', 'aria-hidden': 'true' }),
      el('span', { class: 'icon-label' }, { en: 'Reference filenames', zh: '文献文件命名' }));
    const shortcut = el('li', {}, namingLink);
    let revision = 0;
    const show = async (fresh = false) => {
      const current = ++revision;
      const me = await whoAmI(fresh);
      if (current !== revision) return;
      root.dataset.admState = me.admin ? 'admin' : 'logon';
      if (!me.admin) {
        shortcut.remove();
        if (document.documentElement.hasAttribute('data-admin')) adminOff();
        return;
      }
      if (!shortcut.isConnected) {
        namingLink.title = pick(purpose);
        tools.prepend(shortcut);
      }
      if (!document.documentElement.hasAttribute('data-admin')) adminOn();
      const missing = [
        !me.notion && 'Notion (NOTION_TOKEN)',
        !me.mail && 'email (MAIL_OUT)',
        !me.routine && 'the routine (ROUTINE_FIRE_URL, ROUTINE_TOKEN)',
        !me.github && 'publishing (GITHUB_TOKEN)',
      ].filter(Boolean) as string[];
      const until = me.exp ? new Date(me.exp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
      setText(status, {
        en: `${AW.loggedOn.en}${until ? `, ${AW.until(until).en}` : ''}.${missing.length ? ` ${AW.notSetUp(missing.join(', ')).en}` : ''}`,
        zh: `${AW.loggedOn.zh}${until ? `，${AW.until(until).zh}` : ''}。${missing.length ? AW.notSetUp(missing.join('、')).zh : ''}`,
      });
    };

    root.querySelector('[data-adm-shared-login]')?.addEventListener('click', async () => {
      const { switchUser } = await import('../desktop/boot');
      await switchUser('Administrator');
      await show(true);
    });
    document.addEventListener('admin:change', event => {
      if (!root.isConnected) return;
      if ((event as CustomEvent<{ admin: boolean }>).detail.admin) {
        void show();
      } else {
        ++revision;
        shortcut.remove();
        root.dataset.admState = 'logon';
      }
    });

    root.addEventListener('click', async (e) => {
      const btn = (e.target as Element).closest<HTMLElement>('[data-adm-cmd]');
      if (!btn) return;
      const cmd = btn.dataset.admCmd;
      const win = root.closest('[data-window]');
      if (cmd === 'picture') {
        const l = await api<{ folders: string[] }>('/files');
        if (l.ok) await uploadPicture(win, l.data.folders);
        else await kus()?.alert({ title: AW.uploadPicture, text: l.data.error === 'not_configured' ? AW.notSetUp('GitHub (GITHUB_TOKEN)') : AW.failed2(l.data.error ?? String(l.status)), icon: 'warning', owner: win });
        return;
      }
      if (cmd === 'project') {
        const file = await newProject(win);
        if (file) await kus()?.open(`/admin/edit?path=${encodeURIComponent(file)}`);
        return;
      }
      if (cmd === 'logoff-all') {
        const k = kus();
        const sure = k ? await k.alert({ title: AW.logOffAll, text: { en: 'End admin mode in every browser where you are logged on?', zh: '在所有已登录的浏览器里结束管理模式吗？' }, icon: 'question', buttons: ['Yes', 'No'] }) : (window.confirm(pick(AW.logOffAll)) ? 'Yes' : 'No');
        if (sure !== 'Yes') return;
      }
      await api(cmd === 'logoff-all' ? '/logout-all' : '/logout', {});
      forget();
      adminOff();
      await show(true);
    });

    void show(true);
  }
}
