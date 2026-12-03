import { adminOn, api, isAdminPage, whoAmI } from './api';
import { ask, el, form, type Bi } from './ui';

type RequestRow = { id: string; email: string; name: string; reason: string; status: string; created_at: string; notification: string };
type Member = { uid: string; email: string | null; name: string; active: boolean; admin: boolean; telegram_linked: boolean };
type Overview = { limit: number; members: Member[]; requests: RequestRow[] };
const word = (en: string, zh: string): Bi => ({ en, zh });
const statusWord = (value: string) => ({ pending: word('Pending', '待审核'), approved: word('Approved', '已通过'), rejected: word('Rejected', '未通过'),
  sent: word('Email sent', '邮件已发送'), sending: word('Email delivery in progress', '邮件发送中'), failed: word('Email not delivered', '邮件未发送'),
  unknown: word('Email delivery unconfirmed', '邮件送达状态未确认'), none: word('No email', '无邮件') }[value] || word(value, value));
const errors: Record<string, Bi> = {
  'member-limit': word('The group is full. Revoke an account or increase the member limit first.', '成员已满，请先停用账号或提高人数上限。'),
  'email-immutable': word('An established email cannot be reassigned. Add a new account instead.', '已设置的邮箱不可转交给他人，请添加新账号。'),
  'already-invited': word('This email already belongs to an account.', '此邮箱已绑定账号。'),
  'bad-limit': word('Choose a limit from 1 to 50.', '人数上限须为 1 至 50。'),
  'access-revoked': word('This account was revoked. Restore its access before sending an approval email.', '此账号已停用，请先恢复访问权限，再发送通过邮件。'),
};
export function initGlaudAdmin() {
  document.querySelectorAll<HTMLElement>('[data-glaud-admin]:not([data-ready])').forEach(root => {
    root.dataset.ready = '1'; let data: Overview | null = null, view = 'pending', busy = false, generation = 0;
    let message: Bi | null = null;
    const button = (label: Bi, action: () => void, disabled = busy) => { const node = el('button', { type: 'button', disabled }, label); node.onclick = action; return node; };
    const locked = () => {
      data = null; generation++;
      root.replaceChildren(el('p', {}, word('Sign in as Administrator to review requests.', '请以 Administrator 身份登录，审核使用申请。')),
        button(word('Sign in as Administrator', '以管理员身份登录'), () => void import('../desktop/boot').then(m => m.switchUser('Administrator')).then(load), false));
    };
    const run = async (action: string, body: unknown) => {
      if (busy) return; busy = true; message = null; render();
      const result = await api<Record<string, unknown>>('/glaud/' + action, body);
      busy = false;
      if (!result.ok) message = errors[result.data.error || ''] || word('The change could not be saved. Refresh and try again.', '无法保存更改，请刷新后重试。');
      else message = result.data.notification === 'failed' || result.data.notification === 'unknown'
        ? word('Access granted; approval email was not confirmed. You can retry the email.', '访问权限已授予，但邮件尚未确认发送。可重试发送。') : word('Saved.', '已保存。');
      await load();
    };
    const load = async () => {
      if (!root.isConnected) return;
      const serial = ++generation;
      const me = await whoAmI(true);
      if (serial !== generation) return;
      if (!me.admin) { locked(); return; }
      if (!isAdminPage()) adminOn();
      const result = await api<Overview>('/glaud/overview');
      if (serial !== generation || !isAdminPage()) return;
      if (!result.ok) { root.replaceChildren(el('p', { role: 'alert' }, word('Glaud administration is unavailable. Try again shortly.', 'Glaud 管理暂时无法使用，请稍后重试。')), button(word('Refresh', '刷新'), () => void load(), false)); return; }
      data = result.data; render();
    };
    const render = () => {
      if (!data || !isAdminPage()) return;
      const active = data.members.filter(m => m.active).length;
      const capacity = el('input', { type: 'number', min: String(active || 1), max: '50', value: String(data.limit), 'aria-label': 'Member limit', disabled: busy });
      const toolbar = el('div', { class: 'glaud-admin-toolbar' }, el('strong', {}, word(`Active members: ${active} / ${data.limit}`, `已启用成员：${active} / ${data.limit}`)),
        el('label', {}, word('Member limit ', '人数上限 '), capacity), button(word('Save limit', '保存上限'), () => void run('capacity', { limit: Number(capacity.value) })),
        button(word('Refresh', '刷新'), () => void load()));
      const folders = el('nav', { class: 'glaud-admin-folders', 'aria-label': 'Request folders' });
      for (const status of ['pending', 'approved', 'rejected']) {
        const count = data.requests.filter(r => r.status === status).length;
        const tab = button(word(`${statusWord(status).en} (${count})`, `${statusWord(status).zh} (${count})`), () => { view = status; render(); });
        tab.setAttribute('aria-pressed', String(view === status)); folders.append(tab);
      }
      const list = el('div', { class: 'glaud-admin-requests' });
      const rows = data.requests.filter(r => r.status === view).sort((a, b) => b.created_at.localeCompare(a.created_at));
      if (!rows.length) list.append(el('p', {}, word('No requests in this folder.', '此文件夹暂无申请。')));
      rows.forEach(row => {
        const card = el('article', { class: 'glaud-admin-request' }, el('h3', {}, row.name), el('p', {}, row.email),
          el('p', {}, new Date(row.created_at).toLocaleString()), el('p', { class: 'glaud-request-reason' }, row.reason));
        if (row.status !== 'approved') card.append(button(word('Approve', '通过'), () => void run('decision', { id: row.id, decision: 'approve' }), busy || (active >= data!.limit && !data!.members.some(m => m.active && m.email === row.email))));
        if (row.status === 'pending') card.append(button(word('Reject', '拒绝'), () => void run('decision', { id: row.id, decision: 'reject' })));
        if (row.status === 'approved') {
          card.append(el('p', {}, statusWord(row.notification)));
          const admitted = data!.members.some(m => m.active && m.email === row.email);
          if (!admitted) card.append(el('p', {}, word('Membership is currently revoked.', '此成员当前已停用。')));
          if (row.notification !== 'sent') card.append(button(word('Retry approval email', '重试发送通过邮件'), () => void run('retry', { id: row.id }), busy || !admitted));
        }
        list.append(card);
      });
      const memberList = el('section', {}, el('h2', {}, word('Members', '成员')),
        el('p', {}, word('Approval grants Glaud access only. Rejection sends no email.', '通过申请仅授予 Glaud 使用权限；拒绝申请不会发送邮件。')));
      data.members.forEach(member => {
        const card = el('div', { class: 'glaud-admin-member' }, el('strong', {}, member.name || member.email || 'Member'),
          el('p', {}, member.email || (member.telegram_linked ? 'Telegram' : '—')), el('span', {}, member.active ? word('Active', '已启用') : word('Revoked', '已停用')));
        if (!member.email) card.append(button(word('Link email', '绑定邮箱'), async () => {
          const values = await form(root, word('Link member email', '绑定成员邮箱'), word('Use this person’s own email. Existing recordings stay with this account.', '请填写此成员本人的邮箱，原有录音仍属于此账号。'),
            [{ name: 'email', label: word('Email', '邮箱'), value: '' }], word('Save', '保存'), word('Cancel', '取消'));
          if (values) await run('member', { uid: member.uid, email: values.email, active: member.active });
        }));
        if (!member.admin) card.append(button(member.active ? word('Revoke access', '停用访问') : word('Restore access', '恢复访问'), async () => {
          if (await ask(word('Glaud membership', 'Glaud 成员'), word(member.active ? 'Revoke this account’s access?' : 'Restore this account’s access?', member.active ? '停用此账号的访问权限？' : '恢复此账号的访问权限？'), root))
            await run('member', { uid: member.uid, active: !member.active });
        }, busy || (!member.active && active >= data!.limit)));
        memberList.append(card);
      });
      root.replaceChildren(toolbar, ...(message ? [el('p', { role: 'status' }, message)] : []),
        ...(active >= data.limit ? [el('p', {}, word('The group is full. Requests can wait until you free a place or raise the limit.', '成员已满。请先腾出名额或提高上限，再通过申请。'))] : []),
        el('div', { class: 'glaud-admin-layout' }, folders, list), memberList);
    };
    document.addEventListener('admin:change', () => { if (!root.isConnected) return; if (!isAdminPage()) locked(); });
    void load();
  });
}
