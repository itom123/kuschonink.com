// Starting up, logging on and off, shutting down, restarting, standing by.
// Loaded only when needed (the first page of a session, or from the Start menu).
import { biosLines, WHOAMI_PATH, type NetFacts } from '../../lib/netcheck';
import { msgbox, openDialog } from './dialogs';
import { navigate } from './router';
import { session } from './session';
import { settings } from './settings';
import { play, unlockAudio } from './sound';
import { tipFor } from './tooltips';
import { coarseQuery, emit, h, html, reducedMotion, tr, type Text } from './util';
import { W } from './words';
import * as wm from './wm';

const box = () => document.getElementById('k98-boot')!;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const BIOS = [
  'Main Processor   : 333 MHz',
  'Memory Testing   : 65536K OK',
  '',
  'Detecting IDE Primary Master   ... XIANGYIN ARCHIVE',
  'Detecting IDE Primary Slave    ... THE HOUSE, 37 ROOMS',
  'Detecting IDE Secondary Master ... CD-ROM',
];
const NET = 'Detecting Network Connection   ... ';
const LAST = 'Starting Xiangyin 98...';

/**
 * The visitor's IP address and network, as cleanip.io shows them: Cloudflare's
 * view of this request and IPQualityScore's verdict on the address, from the
 * Worker (worker/whoami.ts). null when it can't say (no Worker, offline, too slow).
 */
function netFacts(): Promise<NetFacts | null> {
  const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(4000) : undefined;
  return fetch(WHOAMI_PATH, { credentials: 'omit', cache: 'no-store', signal })
    .then((r) => (r.ok ? (r.json() as Promise<NetFacts>) : null))
    .then((f) => (f && typeof f.ip === 'string' ? f : null))
    .catch(() => null);
}

function browserZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** Everything behind the start-up screens is out of reach meanwhile. */
function shield(on: boolean) {
  for (const id of ['k98-desktop', 'k98-windows', 'k98-taskbar']) document.getElementById(id)?.toggleAttribute('inert', on);
}

function anyKeyOrClick(): Promise<void> {
  return new Promise((resolve) => {
    const go = (e: Event) => {
      if (e instanceof KeyboardEvent && ['Shift', 'Control', 'Alt', 'Meta', 'Tab'].includes(e.key)) return;
      e.preventDefault();
      removeEventListener('keydown', go, true);
      removeEventListener('pointerdown', go, true);
      resolve();
    };
    addEventListener('keydown', go, true);
    addEventListener('pointerdown', go, true);
  });
}

/**
 * BIOS text, with the visitor's IP address and network flashing past, the sky
 * splash, then the log-on box. Any key or click skips ahead.
 */
export async function startUp() {
  html.dataset.boot = 'boot';
  shield(true);
  const net = netFacts();
  const b = box();
  const bios = b.querySelector<HTMLElement>('.boot-bios')!;
  const pre = b.querySelector<HTMLElement>('.bios-text')!;
  const msg = b.querySelector<HTMLElement>('[data-splash-msg]')!;
  msg.textContent = '';
  let skipped = false;
  const skip = anyKeyOrClick().then(() => (skipped = true));
  const wait = (ms: number) => Promise.race([sleep(ms), skip]);
  // The network check waits at most 2 seconds more once its line is reached
  // (the Worker gives IPQualityScore 1.2 seconds, then answers without it).
  const facts = () => Promise.race([net, sleep(2000).then(() => null), skip.then(() => null)]);
  // Lines that outgrow the screen scroll up, as on a console.
  const put = (t: string) => {
    pre.textContent += t;
    bios.scrollTop = bios.scrollHeight;
  };
  const reduce = reducedMotion.matches;
  b.dataset.step = 'bios';
  pre.textContent = '';
  bios.scrollTop = 0;
  if (!reduce) {
    for (const line of BIOS) {
      if (skipped) break;
      put(`${line}\n`);
      await wait(95);
    }
    if (!skipped) {
      put(NET);
      const f = await facts();
      if (!skipped) put(f ? 'OK\n\n' : 'NONE\n');
      if (f) {
        for (const line of biosLines(f, browserZone())) {
          if (skipped) break;
          put(`${line}\n`);
          await wait(110);
        }
      }
      if (!skipped) {
        put(`\n${LAST}\n`);
        await wait(f ? 1200 : 300);
      }
    }
  } else {
    // Reduce motion: no typing. The whole screen at once, if the check answers.
    const f = await facts();
    if (f && !skipped) {
      put([...BIOS, `${NET}OK`, '', ...biosLines(f, browserZone()), '', LAST, ''].join('\n'));
      await wait(2500);
    }
  }
  b.dataset.step = 'splash';
  await wait(reduce || skipped ? 450 : 1900);
  await logOn();
}

let loginPending: Promise<string> | null = null;
/** The shared desktop log-on. Only the server can grant Administrator. */
export function logOn(initial = 'Guest', switching = false): Promise<string> {
  if (loginPending) return loginPending;
  html.dataset.boot = 'login';
  shield(true);
  const b = box();
  const form = b.querySelector<HTMLFormElement>('[data-login-form]')!;
  const name = b.querySelector<HTMLInputElement>('#login-name')!;
  const pass = b.querySelector<HTMLInputElement>('#login-pass')!;
  const code = b.querySelector<HTMLInputElement>('#login-code')!;
  const row = b.querySelector<HTMLElement>('#login-code-row')!;
  const error = b.querySelector<HTMLElement>('#login-error')!;
  const hint = b.querySelector<HTMLElement>('#login-hint')!;
  const ok = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  name.value = initial;
  name.readOnly = false;
  pass.value = '';
  code.value = '';
  let busy = false;
  const isAdmin = () => /^(admin|administrator)$/i.test(name.value.trim());
  const say = (text = '') => { error.textContent = text; error.hidden = !text; };
  const update = () => {
    const admin = isAdmin(); row.hidden = !admin; pass.disabled = code.disabled = !admin;
    hint.textContent = tr(admin ? { en: 'Use your administrator password and six-digit authenticator code.', zh: '请输入管理员密码和 6 位身份验证器验证码。' } : { en: 'Guest needs no password. Press OK to browse.', zh: 'Guest 不需要密码，按确定即可浏览。' });
    pass.value = ''; code.value = ''; say();
  };
  name.oninput = update;
  update();
  requestAnimationFrame(() => {
    if (coarseQuery.matches) form.querySelector<HTMLButtonElement>('button[type="submit"]')!.focus();
    else {
      name.focus();
      name.select();
    }
  });
  loginPending = new Promise((resolve) => {
    const done = () => {
      form.onsubmit = null;
      name.oninput = null;
      pass.value = ''; code.value = ''; ok.disabled = false;
      removeEventListener('keydown', esc, true);
      loginPending = null;
      resolve(finish());
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!busy) done();
      }
    };
    addEventListener('keydown', esc, true);
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (busy) return;
      if (!isAdmin() && name.value.trim().toLowerCase() !== 'guest') {
        say(tr({ en: 'Enter Guest or Administrator.', zh: '请输入 Guest 或 Administrator。' })); name.focus(); return;
      }
      if (!isAdmin()) {
        if (switching || session.user() !== 'Guest') {
          const auth = await import('../admin/api');
          const result = await auth.api('/logout', {});
          if (!result.ok && result.status !== 401) { say(tr({ en: 'Could not end admin mode. Try again.', zh: '无法退出管理模式，请重试。' })); return; }
          auth.adminOff(); auth.forget();
        }
        done(); return;
      }
      const value = code.value.replace(/\s/g, '');
      if (!pass.value || !/^\d{6}$/.test(value)) { say(tr({ en: 'Enter your password and six-digit authenticator code.', zh: '请输入密码和 6 位验证码。' })); return; }
      busy = true; ok.disabled = true;
      try {
        const { kus } = await import('../admin/ui');
        const consent = kus()?.consent;
        if (consent && !consent.allows('cookie')) {
          // Consent is a desktop modal. Let it receive focus and pointer
          // input above the log-on, then restore the shield before auth.
          delete html.dataset.boot;
          shield(false);
          let allowed = false;
          try { allowed = await consent.ask('admin'); }
          finally { html.dataset.boot = 'login'; shield(true); }
          if (!allowed) return;
        }
        const auth = await import('../admin/api');
        const result = await auth.api('/login', { password: pass.value, code: value });
        code.value = '';
        if (!result.ok) {
          const problem = result.data.error;
          say(tr(problem === 'not_configured' ? { en: 'Administrator sign-in is not set up yet.', zh: '管理员登录尚未设置。' }
            : problem === 'wait' || result.status === 429 ? { en: 'Too many attempts. Try again later.', zh: '尝试次数过多，请稍后重试。' }
            : { en: 'Sign-in failed. Check the password and a fresh authenticator code.', zh: '登录失败，请检查密码并使用新的验证码。' }));
          pass.focus(); pass.select(); return;
        }
        auth.forget();
        if (!(await auth.whoAmI(true)).admin) { say(tr({ en: 'Your session could not be verified. Try again.', zh: '无法确认登录会话，请重试。' })); return; }
        auth.adminOn(); done();
      } finally { busy = false; ok.disabled = false; }
    };
    b.querySelectorAll<HTMLElement>('[data-login="cancel"]').forEach((btn) => {
      btn.onclick = (e) => {
        e.preventDefault();
        if (!busy) done();
      };
    });
    const help = b.querySelector<HTMLElement>('[data-login-help]');
    if (help) help.onclick = () => tipFor(help, tr({ en: 'Guest browses without a password. Administrator uses a password and authenticator code.', zh: 'Guest 无需密码即可浏览。Administrator 需要密码和身份验证器验证码。' }), 6000);
  });
  return loginPending;
}

export const switchUser = (initial = 'Guest') => logOn(initial, true);

function finish() {
  unlockAudio();
  const n = session.logOn();
  delete html.dataset.boot;
  box().dataset.step = 'bios';
  shield(false);
  play('startup');
  emit(document, 'desktop:login', { user: n });
  // The home page follows "Show this screen each time Xiangyin 98 starts".
  const welcome = wm.find('welcome');
  if (welcome && !settings.get().showWelcome) wm.close(welcome);
  wm.getActive()?.el.querySelector<HTMLElement>('[data-window-body]')?.focus({ preventScroll: true });
  return n;
}

function closeAll() {
  for (let guard = 0; guard < 60 && wm.list().length; guard++) {
    const w = wm.list().find((x) => !x.modal) ?? wm.list()[0];
    wm.close(w);
  }
}

export async function logOff() {
  const r = await msgbox({
    title: { en: 'Log Off Xiangyin 98', zh: '注销 Xiangyin 98' },
    icon: 'question',
    text: { en: 'Are you sure you want to log off?', zh: '确实要注销吗？' },
    buttons: ['Yes', 'No'],
    sound: false,
  });
  if (r !== 'Yes') return;
  // Administrator logs off from admin mode too (the server ends the session).
  if (html.hasAttribute('data-admin')) {
    await fetch('/v1/admin/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', credentials: 'same-origin' }).catch(() => {});
    document.cookie = 'kus98_admin_ui=; path=/; max-age=0; SameSite=Lax';
    html.removeAttribute('data-admin');
  }
  play('logoff');
  closeAll();
  session.logOff();
  try { history.replaceState({ kus98: 1 }, '', '/'); } catch { /* ignore */ }
  await logOn();
  if (settings.get().showWelcome) navigate('/', { source: 'script' });
}

function standBy() {
  html.dataset.boot = 'standby';
  const wake = () => {
    delete html.dataset.boot;
    removeEventListener('pointermove', wake, true);
    removeEventListener('pointerdown', wake, true);
    removeEventListener('keydown', wake, true);
  };
  setTimeout(() => {
    addEventListener('pointermove', wake, true);
    addEventListener('pointerdown', wake, true);
    addEventListener('keydown', wake, true);
  }, 700);
}

async function goDown(how: 'shutdown' | 'restart') {
  play('shutdown');
  const b = box();
  html.dataset.boot = 'shutting';
  b.dataset.step = 'splash';
  shield(true);
  b.querySelector<HTMLElement>('[data-splash-msg]')!.textContent =
    how === 'restart'
      ? tr({ en: 'Xiangyin 98 is restarting…', zh: 'Xiangyin 98 正在重新启动……' })
      : tr({ en: 'Please wait while your computer shuts down.', zh: '请稍候，计算机正在关闭。' });
  await sleep(reducedMotion.matches ? 600 : 2600);
  session.logOff();
  if (how === 'restart') {
    location.assign('/');
    return;
  }
  html.dataset.boot = 'safe';
  await anyKeyOrClick();
  location.assign('/');
}

/** Start ▸ Shut Down: the screen dims and asks what to do. */
export function shutDownDialog() {
  if (document.querySelector('.shutdown-box')) return;
  // The whole screen dims (taskbar too); the dialog stays bright above it.
  const layer = document.getElementById('k98-windows')!;
  const dim = h('div', { class: 'shutdown-dim', 'aria-hidden': 'true' });
  layer.classList.add('over-taskbar');
  layer.appendChild(dim);
  const choices: [string, Text][] = [
    ['standby', { en: 'Stand by', zh: '待机' }],
    ['shutdown', { en: 'Shut down', zh: '关闭计算机' }],
    ['restart', { en: 'Restart', zh: '重新启动' }],
  ];
  const ok = h('button', { type: 'button', class: 'default', 'data-btn': 'OK' }, W.ok);
  const cancel = h('button', { type: 'button', 'data-btn': 'Cancel' }, W.cancel);
  const help = h('button', { type: 'button', 'data-btn': 'Help' }, W.help);
  const body = h('div', { class: 'msgbox shutdown-box' }, [
    h('div', { class: 'msg-row' }, [
      h('span', { class: 'ico ico-shutdown', 'aria-hidden': 'true' }),
      h('div', { class: 'shutdown-choices' }, [
        h('p', { class: 'msg-text' }, { en: 'What do you want the computer to do?', zh: '你希望计算机做什么？' }),
        ...choices.map(([v, l]) =>
          h('div', { class: 'field-row' }, [
            h('input', { type: 'radio', name: 'k98-shutdown', id: `k98-sd-${v}`, value: v, checked: v === 'shutdown' ? '' : undefined }),
            h('label', { for: `k98-sd-${v}` }, l),
          ]),
        ),
      ]),
    ]),
    h('div', { class: 'msg-buttons' }, [ok, cancel, help]),
  ]);
  const win = openDialog({
    title: { en: 'Shut Down Xiangyin 98', zh: '关闭 Xiangyin 98' },
    icon: 'shutdown',
    body,
    modal: true,
    onClose: () => {
      dim.remove();
      layer.classList.remove('over-taskbar');
    },
  });
  win.el.style.zIndex = '900000';
  ok.addEventListener('click', () => {
    const v = body.querySelector<HTMLInputElement>('input:checked')?.value ?? 'shutdown';
    wm.close(win);
    if (v === 'standby') standBy();
    else goDown(v as 'shutdown' | 'restart');
  });
  cancel.addEventListener('click', () => wm.close(win));
  help.addEventListener('click', () => {
    wm.close(win);
    navigate('/help#startup');
  });
  body.querySelector<HTMLInputElement>('input:checked')?.focus();
}
