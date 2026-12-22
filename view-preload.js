const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:' && location.pathname.endsWith('extensions-manager.html')) {
  contextBridge.exposeInMainWorld('leoExtensions', {
    getAll: () => ipcRenderer.invoke('get-extensions-data'),
    install: () => ipcRenderer.send('install-extension'),
    remove: (idOrPath) => ipcRenderer.send('remove-extension', idOrPath),
    toggle: (extPath, enabled) => ipcRenderer.send('toggle-extension', { path: extPath, enabled }),
    openUrl: (url) => ipcRenderer.send('open-external-tab', url),
    onUpdated: (cb) => ipcRenderer.on('extensions-manager-updated', (_e, data) => cb(data))
  });
}

let activeDropdown = null;
let lastCaptured = null;

function removeDropdown() {
  if (activeDropdown) {
    activeDropdown.remove();
    activeDropdown = null;
  }
}

function findUsernameInput(pwInput) {
  const scope = pwInput.form || pwInput.closest('form, .login-box, .login-box-body, .card, body') || document;
  const inputs = Array.from(scope.querySelectorAll('input'));
  const pwIdx = inputs.indexOf(pwInput);
  for (let i = pwIdx - 1; i >= 0; i--) {
    const el = inputs[i];
    const t = (el.type || 'text').toLowerCase();
    if ((t === 'text' || t === 'email' || t === 'tel') && el.offsetParent !== null) {
      return el;
    }
  }
  return null;
}

function setNativeValue(el, val) {
  if (!el) return;
  const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  if (proto && proto.set) {
    proto.set.call(el, val);
  } else {
    el.value = val;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function captureCredentials(pwInput) {
  if (!pwInput || !pwInput.value) return;
  const userInput = findUsernameInput(pwInput);
  const username = userInput ? userInput.value.trim() : '';
  const password = pwInput.value;
  if (!password) return;
  const key = `${location.origin}|${username}|${password}`;
  if (lastCaptured === key) return;
  lastCaptured = key;
  setTimeout(() => { lastCaptured = null; }, 2000);
  ipcRenderer.send('password-captured', {
    origin: location.origin,
    username,
    password
  });
}

async function showAutofill(targetInput) {
  removeDropdown();
  const list = await ipcRenderer.invoke('get-saved-passwords', location.origin);
  if (!list || list.length === 0) return;

  const rect = targetInput.getBoundingClientRect();
  const box = document.createElement('div');
  box.style.cssText = `
    position: fixed;
    left: ${Math.max(4, rect.left)}px;
    top: ${rect.bottom + 4}px;
    min-width: ${Math.max(220, rect.width)}px;
    max-width: 320px;
    background: #ffffff;
    border: 1px solid #dadce0;
    border-radius: 10px;
    box-shadow: 0 4px 14px rgba(0,0,0,0.18);
    z-index: 2147483647;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    overflow: hidden;
    padding: 6px 0;
  `;

  const hdr = document.createElement('div');
  hdr.textContent = 'Saved passwords';
  hdr.style.cssText = 'font-size: 11px; font-weight: 600; color: #5f6368; padding: 4px 14px 6px;';
  box.appendChild(hdr);

  list.forEach((cred) => {
    const row = document.createElement('div');
    row.style.cssText = 'padding: 7px 14px; cursor: pointer; font-size: 13px; color: #202124;';
    row.onmouseenter = () => { row.style.background = '#f1f3f4'; };
    row.onmouseleave = () => { row.style.background = 'transparent'; };

    const u = document.createElement('div');
    u.textContent = cred.username || '(no username)';
    u.style.fontWeight = '500';

    const p = document.createElement('div');
    p.textContent = '••••••••';
    p.style.cssText = 'font-size: 11px; color: #5f6368; letter-spacing: 1px;';

    row.appendChild(u);
    row.appendChild(p);

    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
      let pwEl = targetInput.type === 'password' ? targetInput : null;
      let userEl = targetInput.type !== 'password' ? targetInput : null;
      if (!pwEl) {
        const scope = targetInput.form || targetInput.closest('form, .login-box, .login-box-body, .card, body') || document;
        pwEl = scope.querySelector('input[type="password"]');
      }
      if (!userEl && pwEl) {
        userEl = findUsernameInput(pwEl);
      }
      if (userEl) setNativeValue(userEl, cred.username || '');
      if (pwEl) setNativeValue(pwEl, cred.password || '');
      removeDropdown();
    });

    box.appendChild(row);
  });

  document.body.appendChild(box);
  activeDropdown = box;
}

window.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || el.tagName !== 'INPUT') return;
    const t = (el.type || 'text').toLowerCase();
    if (t === 'password') {
      showAutofill(el);
    } else if (t === 'text' || t === 'email') {
      const scope = el.form || el.closest('form, .login-box, .login-box-body, .card, body') || document;
      if (scope.querySelector('input[type="password"]')) {
        showAutofill(el);
      }
    }
  }, true);

  document.addEventListener('focusout', () => {
    setTimeout(removeDropdown, 150);
  }, true);

  document.addEventListener('submit', (e) => {
    const pw = e.target && e.target.querySelector ? e.target.querySelector('input[type="password"]') : null;
    if (pw) captureCredentials(pw);
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') {
      const scope = e.target.form || e.target.closest('form, .login-box, .login-box-body, .card, body') || document;
      const pw = scope.querySelector('input[type="password"]');
      if (pw && pw.value) captureCredentials(pw);
    }
  }, true);

  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button, input[type="submit"], input[type="button"], a.btn') : null;
    if (!btn) return;
    const scope = btn.form || btn.closest('form, .login-box, .login-box-body, .card, body') || document;
    const pw = scope.querySelector('input[type="password"]');
    if (pw && pw.value) captureCredentials(pw);
  }, true);
});
