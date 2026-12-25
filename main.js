const { app, BrowserWindow, BrowserView, ipcMain, Menu, clipboard, session, dialog, safeStorage, screen } = require('electron');
const path = require('path');
const fs = require('fs');

// Allow local HTTP / self-signed certs / private network requests / popups for ERP reports
app.commandLine.appendSwitch('ignore-certificate-errors');
app.commandLine.appendSwitch('disable-features', 'BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights');
app.commandLine.appendSwitch('allow-running-insecure-content');
app.commandLine.appendSwitch('disable-popup-blocking');

const defaultUA = app.userAgentFallback;
const cleanUA = defaultUA
  .replace(/\s*Electron\/[^\s]+/g, '')
  .replace(/\s*erp-browser\/[^\s]+/g, '')
  .replace(/\s*Leo\/[^\s]+/g, '');
app.userAgentFallback = cleanUA;

const configuredWhatsAppSessions = new WeakSet();
function configureWhatsAppSession(ses) {
  if (!ses || configuredWhatsAppSessions.has(ses)) return;
  configuredWhatsAppSessions.add(ses);
  ses.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.whatsapp.com/*', '*://*.whatsapp.net/*', 'wss://*.whatsapp.com/*', 'wss://*.whatsapp.net/*'] },
    (details, callback) => {
      details.requestHeaders['User-Agent'] = cleanUA;
      callback({ requestHeaders: details.requestHeaders });
    }
  );
}

const winStates = new Map();
let activeState = null;

let zoomAutoHideTimer = null;
let zoomHovered = false;

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0];

function clearZoomAutoHide() {
  if (zoomAutoHideTimer) {
    clearTimeout(zoomAutoHideTimer);
    zoomAutoHideTimer = null;
  }
}

function scheduleZoomAutoHide(zoomWin) {
  clearZoomAutoHide();
  if (zoomHovered) return;
  zoomAutoHideTimer = setTimeout(() => {
    zoomAutoHideTimer = null;
    if (zoomWin && !zoomWin.isDestroyed() && zoomWin.isVisible() && !zoomHovered && !zoomWin.isFocused()) {
      zoomWin.hide();
    }
  }, 2200);
}

const popupOwners = new Map();

function getStateFromPopupEvent(event) {
  const pw = BrowserWindow.fromWebContents(event.sender);
  const ownerWinId = pw && !pw.isDestroyed() ? popupOwners.get(pw.id) : null;
  return (ownerWinId && winStates.get(ownerWinId)) || activeState;
}

function positionPopupWindow(popupWin, parentWin, { x, y, width, height }) {
  if (!popupWin || popupWin.isDestroyed() || !parentWin || parentWin.isDestroyed()) return null;
  const area = screen.getDisplayMatching(parentWin.getBounds()).workArea;
  const w = Math.min(Math.round(width), area.width);
  const h = Math.min(Math.round(height), area.height);
  const clampedX = Math.max(area.x, Math.min(Math.round(x), area.x + area.width - w));
  const clampedY = Math.max(area.y, Math.min(Math.round(y), area.y + area.height - h));
  const bounds = { x: clampedX, y: clampedY, width: w, height: h };
  // Apply bounds twice to avoid Windows mixed-DPI scaling offsets across monitors.
  popupWin.setBounds(bounds);
  popupWin.setBounds(bounds);
  return bounds;
}

function positionZoomWindow(state, rect = null) {
  const zoomWin = state && state.popups ? state.popups.zoom : null;
  if (!zoomWin || zoomWin.isDestroyed() || !state.win || state.win.isDestroyed()) return;
  const contentBounds = state.win.getContentBounds();
  const width = 252;
  const height = 66;
  const rawX = rect
    ? Math.round(contentBounds.x + rect.right - width + 10)
    : Math.round(contentBounds.x + contentBounds.width - width - 78);
  const rawY = rect
    ? Math.round(contentBounds.y + rect.bottom + 4)
    : Math.round(contentBounds.y + 80);
  positionPopupWindow(zoomWin, state.win, { x: rawX, y: rawY, width, height });
}

function applyZoom(state, action, { showPopup = true, interactive = false, rect = null } = {}) {
  if (!state || !state.win || state.win.isDestroyed()) return;
  const view = state.views.get(state.activeTabId);
  if (!view || view.webContents.isDestroyed()) return;
  const wc = view.webContents;
  const current = typeof view._leoZoomFactor === 'number' ? view._leoZoomFactor : wc.getZoomFactor();
  let next = current;

  if (action === 'reset') {
    next = 1.0;
  } else if (action === 'in') {
    const found = ZOOM_STEPS.find((s) => s > current + 0.01);
    next = found !== undefined ? found : ZOOM_STEPS[ZOOM_STEPS.length - 1];
  } else if (action === 'out') {
    const reversed = [...ZOOM_STEPS].reverse();
    const found = reversed.find((s) => s < current - 0.01);
    next = found !== undefined ? found : ZOOM_STEPS[0];
  }

  view._leoZoomFactor = next;
  wc.setZoomFactor(next);
  const percent = Math.round(next * 100);
  state.win.webContents.send('zoom-updated', { tabId: state.activeTabId, percent, factor: next });

  if (!showPopup) return;
  hideAllPopups(state, 'zoom');
  const zoomWin = ensurePopup(state, 'zoom');
  if (!zoomWin || zoomWin.isDestroyed()) return;
  positionZoomWindow(state, rect);
  zoomWin.webContents.send('render-zoom', {
    percent,
    canZoomOut: next > ZOOM_STEPS[0] + 0.005,
    canZoomIn: next < ZOOM_STEPS[ZOOM_STEPS.length - 1] - 0.005
  });
  if (interactive) {
    clearZoomAutoHide();
    if (!zoomWin.isVisible()) zoomWin.show();
    else zoomWin.focus();
  } else {
    if (!zoomWin.isVisible()) zoomWin.showInactive();
    scheduleZoomAutoHide(zoomWin);
  }
}

function getZoomShortcutAction(input) {
  if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return null;
  const key = (input.key || '').toLowerCase();
  const code = input.code || '';
  if (key === '+' || key === '=' || code === 'Equal' || code === 'NumpadAdd') return 'in';
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') return 'out';
  if (key === '0' || code === 'Digit0' || code === 'Numpad0') return 'reset';
  return null;
}

function getStateFromEvent(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win ? winStates.get(win.id) : null;
}

function getStateForWebContents(wc) {
  for (const state of winStates.values()) {
    for (const view of state.views.values()) {
      if (view.webContents === wc) return state;
    }
  }
  return activeState;
}

function sendTabUpdate(state, tabId) {
  if (!state || !state.win || state.win.isDestroyed()) return;
  const view = state.views.get(tabId);
  if (!view) return;
  const wc = view.webContents;
  state.win.webContents.send('tab-updated', {
    tabId,
    url: wc.getURL(),
    canGoBack: wc.canGoBack(),
    canGoForward: wc.canGoForward(),
    isLoading: wc.isLoading()
  });
}

function attachWebContentsHandlers(wc, viewObj) {
  const getTargetState = () => getStateForWebContents(wc);

  wc.setWindowOpenHandler(({ url }) => {
    const state = getTargetState();
    if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
      if (state && !state.win.isDestroyed()) {
        state.win.webContents.send('open-url-in-new-tab', url);
      }
      return { action: 'deny' };
    }

    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 1100,
        height: 750,
        show: false,
        autoHideMenuBar: true,
        icon: path.join(__dirname, 'assets', 'icon.png'),
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          plugins: true
        }
      }
    };
  });

  wc.on('did-create-window', (childWindow, details) => {
    const state = getTargetState();
    if (details.url && (details.url.startsWith('blob:') || details.url.startsWith('data:'))) {
      childWindow.show();
      return;
    }

    let handled = false;
    const fallbackTimer = setTimeout(() => {
      if (!handled && !childWindow.isDestroyed()) {
        handled = true;
        childWindow.show();
      }
    }, 1500);

    childWindow.webContents.once('did-finish-load', async () => {
      if (handled || childWindow.isDestroyed()) return;
      try {
        const result = await childWindow.webContents.executeJavaScript(`
          (function() {
            var iframe = document.querySelector('iframe[src]');
            if (iframe && iframe.src && !iframe.src.startsWith('about:') && !iframe.src.startsWith('blob:')) {
              return { type: 'url', value: iframe.src };
            }
            if (document.body && document.body.children.length > 0) {
              return { type: 'html', value: document.documentElement.outerHTML };
            }
            return null;
          })()
        `);

        if (result && state && !state.win.isDestroyed()) {
          handled = true;
          clearTimeout(fallbackTimer);
          const targetUrl = result.type === 'url'
            ? result.value
            : 'data:text/html;charset=utf-8,' + encodeURIComponent(result.value);
          state.win.webContents.send('open-url-in-new-tab', targetUrl);
          childWindow.destroy();
          return;
        }
      } catch {
        // Fallback to showing the popup window
      }
      if (!handled && !childWindow.isDestroyed()) {
        handled = true;
        clearTimeout(fallbackTimer);
        childWindow.show();
      }
    });
  });

  wc.on('context-menu', (_e, params) => {
    const state = getTargetState();
    const template = [];

    if (params.linkURL) {
      template.push(
        {
          label: 'Open link in new tab',
          click: () => {
            if (state && !state.win.isDestroyed()) {
              state.win.webContents.send('open-url-in-new-tab', params.linkURL);
            }
          }
        },
        {
          label: 'Copy link address',
          click: () => clipboard.writeText(params.linkURL)
        },
        { type: 'separator' }
      );
    }

    template.push(
      { label: 'Back', enabled: wc.canGoBack(), click: () => wc.goBack() },
      { label: 'Forward', enabled: wc.canGoForward(), click: () => wc.goForward() },
      { label: 'Reload', click: () => wc.reload() },
      { type: 'separator' }
    );

    if (params.isEditable) {
      template.push(
        { label: 'Cut', role: 'cut', enabled: params.editFlags.canCut },
        { label: 'Copy', role: 'copy', enabled: params.editFlags.canCopy },
        { label: 'Paste', role: 'paste', enabled: params.editFlags.canPaste },
        { label: 'Select All', role: 'selectAll', enabled: params.editFlags.canSelectAll },
        { type: 'separator' }
      );
    } else if (params.selectionText) {
      template.push(
        { label: 'Copy', role: 'copy' },
        { type: 'separator' }
      );
    }

    template.push(
      { label: 'Print...', click: () => wc.print() },
      { type: 'separator' },
      {
        label: 'Inspect',
        click: () => {
          wc.inspectElement(params.x, params.y);
          if (wc.isDevToolsOpened()) wc.devToolsWebContents?.focus();
        }
      }
    );

    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: state ? state.win : undefined });
  });

  wc.on('before-input-event', (e, input) => {
    const state = getTargetState();
    if (input.type === 'keyDown') {
      if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
        e.preventDefault();
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools();
      } else if (input.control && input.key.toLowerCase() === 't') {
        e.preventDefault();
        if (state && !state.win.isDestroyed()) state.win.webContents.send('shortcut', 'new-tab');
      } else if (input.control && input.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (state && !state.win.isDestroyed()) state.win.webContents.send('shortcut', 'close-tab');
      } else if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
        e.preventDefault();
        if (input.shift || (input.control && input.key === 'F5')) {
          wc.reloadIgnoringCache();
        } else {
          wc.reload();
        }
      } else if (input.control && input.key.toLowerCase() === 'l') {
        e.preventDefault();
        if (state && !state.win.isDestroyed()) state.win.webContents.send('shortcut', 'focus-url');
      } else {
        const zoomAct = getZoomShortcutAction(input);
        if (zoomAct) {
          e.preventDefault();
          applyZoom(state, zoomAct, { showPopup: true, interactive: false });
        }
      }
    }
  });

  if (viewObj !== null) {
    wc.on('did-start-navigation', (_e, navUrl, _isInPlace, isMainFrame) => {
      if (isMainFrame && navUrl) {
        wc.setUserAgent(navUrl.includes('whatsapp.com') ? cleanUA : defaultUA);
      }
    });

    wc.on('page-title-updated', (_e, title) => {
      const state = getTargetState();
      if (state && !state.win.isDestroyed()) {
        state.win.webContents.send('tab-title-updated', { tabId: viewObj._leoTabId, title });
      }
    });

    wc.on('page-favicon-updated', (_e, favicons) => {
      const state = getTargetState();
      if (state && !state.win.isDestroyed() && favicons && favicons.length > 0) {
        viewObj._leoFavicon = favicons[0];
        state.win.webContents.send('tab-favicon-updated', { tabId: viewObj._leoTabId, favicon: favicons[0] });
      }
    });

    wc.on('did-start-loading', () => sendTabUpdate(getTargetState(), viewObj._leoTabId));
    wc.on('did-stop-loading', () => sendTabUpdate(getTargetState(), viewObj._leoTabId));
    wc.on('did-navigate', () => {
      if (!wc.isDestroyed()) wc.setZoomFactor(typeof viewObj._leoZoomFactor === 'number' ? viewObj._leoZoomFactor : 1.0);
      sendTabUpdate(getTargetState(), viewObj._leoTabId);
    });
    wc.on('dom-ready', () => {
      if (!wc.isDestroyed()) wc.setZoomFactor(typeof viewObj._leoZoomFactor === 'number' ? viewObj._leoZoomFactor : 1.0);
    });
    wc.on('did-navigate-in-page', () => sendTabUpdate(getTargetState(), viewObj._leoTabId));
    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame && errorCode !== -3 && errorCode !== 0 && validatedURL && !validatedURL.startsWith('file://')) {
        wc.loadFile('offline.html', {
          query: {
            url: validatedURL,
            err: errorDescription || 'ERR_INTERNET_DISCONNECTED'
          }
        });
      }
    });

    wc.on('enter-html-full-screen', () => {
      const state = getTargetState();
      if (!state || !state.win || state.win.isDestroyed()) return;
      state.isHtmlFullscreen = true;
      hideAllPopups(state);
      if (!state.win.isFullScreen()) state.win.setFullScreen(true);
      const cb = state.win.getContentBounds();
      viewObj.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
    });

    wc.on('leave-html-full-screen', () => {
      const state = getTargetState();
      if (!state || !state.win || state.win.isDestroyed()) return;
      state.isHtmlFullscreen = false;
      if (state.win.isFullScreen()) state.win.setFullScreen(false);
      viewObj.setBounds(state.viewBounds);
      state.win.setTitleBarOverlay({ color: '#dee1e6', symbolColor: '#202124', height: 40 });
    });

    wc.on('did-finish-load', async () => {
      const state = getTargetState();
      const currentUrl = wc.getURL();
      if (currentUrl.includes('.google.com')) {
        const tryExtractProfile = async () => {
          if (wc.isDestroyed()) return null;
          return wc.executeJavaScript(`
            (function() {
              var link = document.querySelector('[aria-label*="Google Account"]');
              if (link) {
                var label = link.getAttribute('aria-label') || '';
                var emailMatch = label.match(/[\\w.+-]+@[\\w.-]+\\.[a-zA-Z]{2,}/);
                if (emailMatch) {
                  var email = emailMatch[0];
                  var lines = label.replace('Google Account:', '').trim().split(/\\r?\\n/);
                  var name = (lines[0] || '').replace(email, '').replace(/[()]/g, '').trim();
                  var img = link.querySelector('img') || document.querySelector('img[src*="googleusercontent.com/ogw"]');
                  var avatarUrl = img ? img.src : '';
                  var initial = (name || email).charAt(0).toUpperCase();
                  return { name, email, avatarUrl, initial };
                }
              }
              if (location.hostname === 'myaccount.google.com') {
                var bodyText = document.body ? document.body.innerText : '';
                var m = bodyText.match(/[\\w.+-]+@gmail\\.com|[\\w.+-]+@[\\w.-]+\\.[a-zA-Z]{2,}/);
                if (m) {
                  var em = m[0];
                  var h = document.querySelector('h1, h2');
                  var nm = h ? (h.textContent || '').trim() : '';
                  if (!nm || nm.toLowerCase().includes('google account')) nm = em.split('@')[0];
                  var av = document.querySelector('img[src*="googleusercontent.com"]');
                  return { name: nm, email: em, avatarUrl: av ? av.src : '', initial: (nm || em).charAt(0).toUpperCase() };
                }
              }
              return null;
            })()
          `);
        };
        try {
          let profile = await tryExtractProfile();
          if (!profile) {
            await new Promise((r) => setTimeout(r, 1200));
            profile = await tryExtractProfile();
          }
          if (profile && state && !state.win.isDestroyed()) {
            state.win.webContents.send('profile-updated', profile);
          }
        } catch {
          // Ignore if Google page has no account element
        }
      }
    });
  }
}

function hideSuggestionsPopup(targetState = null) {
  const states = targetState ? [targetState] : Array.from(winStates.values());
  for (const s of states) {
    const sw = s && s.popups ? s.popups.suggest : null;
    if (sw && !sw.isDestroyed() && sw.isVisible()) sw.hide();
  }
}

function closePopup(state, type) {
  if (!state || !state.popups) return;
  const pw = state.popups[type];
  if (!pw) return;
  delete state.popups[type];
  if (!pw.isDestroyed()) {
    popupOwners.delete(pw.id);
    if (type === 'suggest' || type === 'zoom') {
      if (pw.isVisible()) pw.hide();
      state.popups[type] = pw;
      popupOwners.set(pw.id, state.win.id);
    } else {
      pw.destroy();
    }
  }
}

function hideAllPopups(targetState = null, exceptType = null) {
  clearZoomAutoHide();
  const states = targetState ? [targetState] : Array.from(winStates.values());
  for (const s of states) {
    if (!s || !s.popups) continue;
    Object.keys(s.popups).forEach((type) => {
      if (type === exceptType) return;
      const pw = s.popups[type];
      if (pw && !pw.isDestroyed() && pw.isVisible()) {
        closePopup(s, type);
      }
    });
  }
}

function isAnyPopupWindow(win) {
  return popupOwners.has(win.id);
}

function ensurePopup(state, type) {
  if (!state || !state.win || state.win.isDestroyed()) return null;
  if (!state.popups) state.popups = {};
  const existing = state.popups[type];
  if (existing && !existing.isDestroyed()) return existing;

  const webPreferences = { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true };
  let pw = null;

  if (type === 'suggest') {
    pw = new BrowserWindow({
      frame: false, show: false, focusable: false, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, hasShadow: true, webPreferences
    });
    pw.setAlwaysOnTop(true, 'pop-up-menu');
    pw.loadFile('suggestions.html');
  } else if (type === 'ext') {
    pw = new BrowserWindow({
      frame: false, backgroundColor: '#ffffff', show: false, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, hasShadow: true, width: 320, height: 162, webPreferences
    });
    pw.setAlwaysOnTop(true, 'pop-up-menu');
    pw.loadFile('extensions.html');
    pw.on('blur', () => closePopup(state, 'ext'));
  } else if (type === 'profile') {
    pw = new BrowserWindow({
      frame: false, backgroundColor: '#ffffff', show: false, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, hasShadow: true, width: 290, height: 268, webPreferences
    });
    pw.setAlwaysOnTop(true, 'pop-up-menu');
    pw.loadFile('profile.html');
    pw.on('blur', () => closePopup(state, 'profile'));
  } else if (type === 'bookmark') {
    pw = new BrowserWindow({
      frame: false, backgroundColor: '#ffffff', show: false, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, hasShadow: true, width: 328, height: 180, webPreferences
    });
    pw.setAlwaysOnTop(true, 'pop-up-menu');
    pw.loadFile('bookmark.html');
    pw.on('blur', () => closePopup(state, 'bookmark'));
  } else if (type === 'password') {
    pw = new BrowserWindow({
      frame: false, transparent: true, show: false, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, hasShadow: false, width: 320, height: 285, webPreferences
    });
    pw.setAlwaysOnTop(true, 'pop-up-menu');
    pw.loadFile('password-save.html');
  } else if (type === 'zoom') {
    pw = new BrowserWindow({
      frame: false, transparent: true, show: false, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, hasShadow: false, width: 252, height: 66, webPreferences
    });
    pw.setAlwaysOnTop(true, 'pop-up-menu');
    pw.loadFile('zoom.html');
    pw.on('blur', () => {
      clearZoomAutoHide();
      if (!pw.isDestroyed() && pw.isVisible()) pw.hide();
    });
  }

  if (pw) {
    state.popups[type] = pw;
    popupOwners.set(pw.id, state.win.id);
    pw.on('closed', () => {
      popupOwners.delete(pw.id);
      if (state.popups && state.popups[type] === pw) {
        delete state.popups[type];
      }
    });
  }
  return pw;
}

function showPopupWithData(state, type, bounds, channel, payload) {
  const pw = ensurePopup(state, type);
  if (!pw || pw.isDestroyed()) return;
  positionPopupWindow(pw, state.win, bounds);
  const sendAndShow = () => {
    if (pw.isDestroyed()) return;
    pw.webContents.send(channel, payload);
    if (!pw.isVisible()) pw.show();
  };
  if (pw.webContents.isLoading()) {
    pw.webContents.once('did-finish-load', sendAndShow);
  } else {
    sendAndShow();
  }
}

const pendingAdoptViews = new Map();
let adoptSeq = 0;

function queueAdoptView(view, targetWin, replaceFirst = false) {
  const adoptKey = 'adopt_' + (++adoptSeq);
  pendingAdoptViews.set(adoptKey, view);
  targetWin.webContents.send('adopt-tab', {
    adoptKey,
    url: view.webContents.getURL() || 'newtab',
    title: view.webContents.getTitle() || 'New Tab',
    favicon: view._leoFavicon || '',
    replaceFirst
  });
}

function createBrowserWindow(initialUrl = null, pos = null, profileId = 'default', showInactive = false, adoptView = null) {
  const opts = {
    width: 1366,
    height: 840,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Leo',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#dee1e6',
      symbolColor: '#202124',
      height: 40
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      plugins: true
    }
  };
  if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
    opts.x = Math.round(pos.x);
    opts.y = Math.round(pos.y);
  }

  const win = new BrowserWindow(opts);
  const state = {
    win,
    views: new Map(),
    popups: {},
    activeTabId: null,
    viewBounds: { x: 0, y: 115, width: 1366, height: 725 },
    activeProfileId: profileId || 'default'
  };
  winStates.set(win.id, state);
  activeState = state;

  Menu.setApplicationMenu(null);
  let shellLoaded = false;
  win.webContents.on('did-finish-load', () => { shellLoaded = true; });
  win.webContents.on('will-navigate', (e) => {
    if (shellLoaded) e.preventDefault();
  });
  win.loadFile('index.html', adoptView ? { query: { adopt: '1' } } : undefined);
  if (adoptView) {
    win.setBrowserView(adoptView);
    adoptView.setBounds(state.viewBounds);
  }
  if (showInactive) {
    if (adoptView) {
      setTimeout(() => {
        if (!win.isDestroyed() && !win.isVisible()) win.showInactive();
      }, 800);
    } else {
      win.showInactive();
    }
  } else {
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });
  }

  if (adoptView) {
    win.webContents.once('did-finish-load', () => {
      queueAdoptView(adoptView, win, true);
    });
  } else if (initialUrl) {
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('load-initial-url', { url: initialUrl, profileId: state.activeProfileId });
    });
  }

  win.on('focus', () => {
    if (activeState !== state) {
      hideAllPopups();
    }
    activeState = state;
  });

  win.on('blur', () => {
    setImmediate(() => {
      if (win.isDestroyed()) return;
      const focused = BrowserWindow.getFocusedWindow();
      const ownPopups = state.popups ? [state.popups.ext, state.popups.profile, state.popups.bookmark, state.popups.password, state.popups.zoom] : [];
      const isPopupFocused = ownPopups.some((pw) => pw && !pw.isDestroyed() && pw === focused);
      if (!isPopupFocused) {
        hideAllPopups(state);
      } else {
        hideSuggestionsPopup(state);
      }
    });
  });

  win.on('move', () => {
    if (dragWin !== state.win) hideAllPopups(state);
  });
  win.on('resize', () => hideAllPopups(state));
  win.on('minimize', () => hideAllPopups(state));
  win.on('hide', () => hideAllPopups(state));
  win.on('maximize', () => hideAllPopups(state));
  win.on('unmaximize', () => hideAllPopups(state));
  win.on('enter-full-screen', () => {
    if (state.isHtmlFullscreen) {
      const activeView = state.views.get(state.activeTabId);
      const cb = win.getContentBounds();
      if (activeView) activeView.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
    }
  });
  win.on('leave-full-screen', () => {
    state.isHtmlFullscreen = false;
    hideAllPopups(state);
    const activeView = state.views.get(state.activeTabId);
    if (activeView) activeView.setBounds(state.viewBounds);
    if (!win.isDestroyed()) {
      win.setTitleBarOverlay({ color: '#dee1e6', symbolColor: '#202124', height: 40 });
    }
  });

  win.on('close', () => {
    hideAllPopups(state);
  });

  win.on('closed', () => {
    if (state.popups) {
      Object.values(state.popups).forEach((pw) => {
        if (pw && !pw.isDestroyed()) pw.destroy();
      });
      state.popups = {};
    }
    for (const view of state.views.values()) {
      if (!view.webContents.isDestroyed()) view.webContents.destroy();
    }
    state.views.clear();
    winStates.delete(win.id);
    if (activeState === state) {
      activeState = winStates.values().next().value || null;
    }
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') {
      if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
        event.preventDefault();
        win.webContents.send('shortcut', 'toggle-devtools');
      } else if (input.control && input.key.toLowerCase() === 't') {
        event.preventDefault();
        win.webContents.send('shortcut', 'new-tab');
      } else if (input.control && input.key.toLowerCase() === 'w') {
        event.preventDefault();
        win.webContents.send('shortcut', 'close-tab');
      } else if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
        event.preventDefault();
        const hard = input.shift || (input.control && input.key === 'F5');
        win.webContents.send('shortcut', hard ? 'reload-hard' : 'reload');
      } else if (input.control && input.key.toLowerCase() === 'l') {
        event.preventDefault();
        win.webContents.send('shortcut', 'focus-url');
      } else {
        const zoomAct = getZoomShortcutAction(input);
        if (zoomAct) {
          event.preventDefault();
          applyZoom(state, zoomAct, { showPopup: true, interactive: false });
        }
      }
    }
  });

  return win;
}

app.on('browser-window-created', (_e, win) => {
  const isBrowser = Array.from(winStates.values()).some((s) => s.win === win);
  const isPopup = isAnyPopupWindow(win);
  if (!isBrowser && !isPopup) {
    attachWebContentsHandlers(win.webContents, null, activeState);
  }
});

ipcMain.on('set-view-bounds', (e, bounds) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  state.viewBounds = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(100, Math.round(bounds.width)),
    height: Math.max(100, Math.round(bounds.height))
  };
  const activeView = state.views.get(state.activeTabId);
  if (activeView) {
    if (state.isHtmlFullscreen) {
      const cb = state.win.getContentBounds();
      activeView.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
    } else {
      activeView.setBounds(state.viewBounds);
    }
  }
});

ipcMain.on('create-tab', (e, { tabId, url, profileId }) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  if (profileId) state.activeProfileId = profileId;
  const webPreferences = {
    preload: path.join(__dirname, 'view-preload.js'),
    nodeIntegration: false,
    contextIsolation: true,
    plugins: true
  };
  if (state.activeProfileId !== 'default') {
    webPreferences.partition = 'persist:leo_' + state.activeProfileId;
  }
  const view = new BrowserView({ webPreferences });
  view._leoTabId = tabId;
  view._leoZoomFactor = 1.0;
  configureWhatsAppSession(view.webContents.session);
  state.views.set(tabId, view);
  attachWebContentsHandlers(view.webContents, view);

  if (url === 'newtab') {
    view.webContents.loadFile('newtab.html');
  } else if (url === 'leo://extensions' || url === 'chrome://extensions') {
    view.webContents.loadFile('extensions-manager.html');
  } else if (url.includes('whatsapp.com')) {
    view.webContents.loadURL(url, { userAgent: cleanUA });
  } else {
    view.webContents.loadURL(url);
  }

  state.activeTabId = tabId;
  state.win.setBrowserView(view);
  view.setBounds(state.viewBounds);
});

ipcMain.on('claim-adopted-view', (e, { tabId, adoptKey }) => {
  const state = getStateFromEvent(e);
  const view = pendingAdoptViews.get(adoptKey);
  pendingAdoptViews.delete(adoptKey);
  if (!state || !view) return;
  view._leoTabId = tabId;
  state.views.set(tabId, view);
  state.activeTabId = tabId;
  state.win.setBrowserView(view);
  view.setBounds(state.viewBounds);
  if (!state.win.isVisible()) {
    state.win.showInactive();
  }
  sendTabUpdate(state, tabId);
  if (!view.webContents.isDestroyed()) {
    const factor = typeof view._leoZoomFactor === 'number' ? view._leoZoomFactor : 1.0;
    view.webContents.setZoomFactor(factor);
    state.win.webContents.send('zoom-updated', { tabId, percent: Math.round(factor * 100), factor });
  }
});

ipcMain.on('switch-tab', (e, tabId) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  const view = state.views.get(tabId);
  if (!view || !state.win) return;
  state.activeTabId = tabId;
  state.win.setBrowserView(view);
  view.setBounds(state.viewBounds);
  if (!state.win.isVisible()) {
    state.win.showInactive();
  }
  sendTabUpdate(state, tabId);
  if (!view.webContents.isDestroyed()) {
    const factor = typeof view._leoZoomFactor === 'number' ? view._leoZoomFactor : 1.0;
    view.webContents.setZoomFactor(factor);
    state.win.webContents.send('zoom-updated', { tabId, percent: Math.round(factor * 100), factor });
  }
});

ipcMain.on('close-tab', (e, tabId) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  const view = state.views.get(tabId);
  if (!view) return;
  if (state.activeTabId === tabId && state.win) {
    state.win.setBrowserView(null);
  }
  state.views.delete(tabId);
  view.webContents.destroy();
});

let dragTimer = null;
let dragWin = null;
let dragWinW = 1150;
let dragWinH = 760;
let dragOffsetX = 100;
let dragOffsetY = 20;
let dragTabUrl = 'newtab';
let dragStartTime = 0;

function findTargetWindowForMerge(pt, excludeWin) {
  for (const state of winStates.values()) {
    if (!state.win || state.win.isDestroyed() || state.win === excludeWin) continue;
    const b = state.win.getBounds();
    if (pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + 70) {
      return state;
    }
  }
  return null;
}

function mergeIntoTarget(target) {
  const dragState = dragWin && !dragWin.isDestroyed() ? winStates.get(dragWin.id) : null;
  const view = dragState ? dragState.views.get(dragState.activeTabId) : null;
  if (dragState && view) {
    dragState.win.setBrowserView(null);
    dragState.views.delete(dragState.activeTabId);
    queueAdoptView(view, target.win, false);
  } else {
    target.win.webContents.send('open-url-in-new-tab', dragTabUrl || 'newtab');
  }
  target.win.focus();
  if (dragWin && !dragWin.isDestroyed()) dragWin.close();
  dragWin = null;
}

function stopTabDrag() {
  if (dragTimer) {
    clearInterval(dragTimer);
    dragTimer = null;
  }
  if (dragWin && !dragWin.isDestroyed()) {
    const pt = screen.getCursorScreenPoint();
    const target = findTargetWindowForMerge(pt, dragWin);
    if (target) {
      mergeIntoTarget(target);
      return;
    }
    dragWin.focus();
  }
  dragWin = null;
}

ipcMain.on('move-single-tab-window', (e, { url }) => {
  const state = getStateFromEvent(e);
  if (!state || !state.win || state.win.isDestroyed()) return;
  stopTabDrag();
  dragWin = state.win;
  const b = dragWin.getBounds();
  const startCur = screen.getCursorScreenPoint();
  dragWinW = b.width;
  dragWinH = b.height;
  dragOffsetX = Math.max(20, startCur.x - b.x);
  dragOffsetY = Math.max(8, startCur.y - b.y);
  dragTabUrl = url || 'newtab';
  dragStartTime = Date.now();
  dragTimer = setInterval(() => {
    if (!dragWin || dragWin.isDestroyed()) {
      stopTabDrag();
      return;
    }
    const cur = screen.getCursorScreenPoint();
    if (Date.now() - dragStartTime > 350) {
      const target = findTargetWindowForMerge(cur, dragWin);
      if (target) {
        clearInterval(dragTimer);
        dragTimer = null;
        mergeIntoTarget(target);
        return;
      }
    }
    const wa = screen.getDisplayNearestPoint(cur).workArea;
    dragWin.setBounds({
      x: Math.round(cur.x - dragOffsetX),
      y: Math.max(wa.y + 6, Math.round(cur.y - dragOffsetY)),
      width: dragWinW,
      height: dragWinH
    });
  }, 16);
});

ipcMain.on('detach-tab', (e, { tabId, url, profileId }) => {
  const state = getStateFromEvent(e);
  let adoptView = null;
  if (state) {
    const view = state.views.get(tabId);
    if (view) {
      if (state.activeTabId === tabId && state.win) state.win.setBrowserView(null);
      state.views.delete(tabId);
      adoptView = view;
    }
  }
  const pt = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(pt);
  const wa = display.workArea;
  const winW = Math.min(1150, wa.width);
  const winH = Math.min(760, wa.height);
  dragOffsetX = 110;
  dragOffsetY = 22;
  const x = Math.round(pt.x - dragOffsetX);
  const y = Math.max(wa.y + 6, Math.round(pt.y - dragOffsetY));
  const newWin = createBrowserWindow(url || 'newtab', { x, y }, profileId || 'default', true, adoptView);
  newWin.setSize(winW, winH);

  stopTabDrag();
  dragWin = newWin;
  dragWinW = winW;
  dragWinH = winH;
  dragTabUrl = url || 'newtab';
  dragStartTime = Date.now();
  dragTimer = setInterval(() => {
    if (!dragWin || dragWin.isDestroyed()) {
      stopTabDrag();
      return;
    }
    const cur = screen.getCursorScreenPoint();
    if (Date.now() - dragStartTime > 350) {
      const target = findTargetWindowForMerge(cur, dragWin);
      if (target) {
        clearInterval(dragTimer);
        dragTimer = null;
        mergeIntoTarget(target);
        return;
      }
    }
    const curWa = screen.getDisplayNearestPoint(cur).workArea;
    dragWin.setBounds({
      x: Math.round(cur.x - dragOffsetX),
      y: Math.max(curWa.y + 6, Math.round(cur.y - dragOffsetY)),
      width: dragWinW,
      height: dragWinH
    });
  }, 16);
});

ipcMain.on('end-tab-drag', () => {
  stopTabDrag();
});

ipcMain.on('nav-action', (e, { tabId, action, url }) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  const view = state.views.get(tabId);
  if (!view) return;
  const wc = view.webContents;
  if (action === 'load') {
    if (url === 'newtab') {
      wc.loadFile('newtab.html');
    } else if (url === 'leo://extensions' || url === 'chrome://extensions') {
      wc.loadFile('extensions-manager.html');
    } else if (url.includes('whatsapp.com')) {
      wc.loadURL(url, { userAgent: cleanUA });
    } else {
      wc.loadURL(url);
    }
  } else if (action === 'back' && wc.canGoBack()) {
    wc.goBack();
  } else if (action === 'forward' && wc.canGoForward()) {
    wc.goForward();
  } else if (action === 'reload') {
    if (wc.isLoading()) wc.stop();
    else wc.reload();
  } else if (action === 'reload-hard') {
    if (wc.isLoading()) wc.stop();
    wc.reloadIgnoringCache();
  } else if (action === 'toggle-devtools') {
    if (wc.isDevToolsOpened()) wc.closeDevTools();
    else wc.openDevTools();
  }
});

ipcMain.on('show-suggestions', (e, { rect, items, selectedIndex }) => {
  const state = getStateFromEvent(e);
  if (!state || state.win.isDestroyed() || state.win.isMinimized() || !state.win.isFocused()) {
    hideSuggestionsPopup(state);
    return;
  }
  const suggestWin = ensurePopup(state, 'suggest');
  if (!suggestWin || suggestWin.isDestroyed() || !items || items.length === 0) {
    hideSuggestionsPopup(state);
    return;
  }
  hideAllPopups(state, 'suggest');
  const contentBounds = state.win.getContentBounds();
  const display = screen.getDisplayMatching(state.win.getBounds());
  const area = display.workArea;
  const height = items.length * 34 + 12;
  const width = Math.min(Math.max(200, Math.round(rect.width)), area.width);
  const rawX = Math.round(contentBounds.x + rect.left);
  const rawY = Math.round(contentBounds.y + rect.bottom + 2);
  const x = Math.max(area.x, Math.min(rawX, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(rawY, area.y + area.height - height));
  const targetBounds = { x, y, width, height };

  suggestWin.setBounds(targetBounds);
  suggestWin.setBounds(targetBounds);
  suggestWin.webContents.send('render-suggestions', { items, selectedIndex });
  if (!suggestWin.isVisible()) {
    suggestWin.showInactive();
    suggestWin.setBounds(targetBounds);
  }
});

ipcMain.on('hide-suggestions', (e) => {
  const state = getStateFromEvent(e);
  hideSuggestionsPopup(state);
});

ipcMain.on('pick-suggestion', (e, url) => {
  const targetState = getStateFromPopupEvent(e);
  hideSuggestionsPopup(targetState);
  if (targetState && !targetState.win.isDestroyed()) {
    targetState.win.webContents.send('suggestion-picked', url);
  }
});

ipcMain.on('remove-suggestion', (e, url) => {
  const targetState = getStateFromPopupEvent(e);
  if (targetState && !targetState.win.isDestroyed()) {
    targetState.win.webContents.send('suggestion-removed', url);
  }
});

const EXT_FILE = () => path.join(app.getPath('userData'), 'extensions.json');

function loadSavedExtensionEntries() {
  try {
    const raw = fs.readFileSync(EXT_FILE(), 'utf8');
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => (typeof item === 'string' ? { path: item, enabled: true } : item))
      .filter((item) => item && typeof item.path === 'string' && item.path.length > 0);
  } catch {
    return [];
  }
}

function saveExtensionEntries(list) {
  fs.writeFileSync(EXT_FILE(), JSON.stringify(list, null, 2));
}

function readManifestInfo(extPath) {
  try {
    const manifestPath = path.join(extPath, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    let iconUrl = '';
    if (m.icons && typeof m.icons === 'object') {
      const sizes = Object.keys(m.icons).sort((a, b) => Number(b) - Number(a));
      for (const s of sizes) {
        const rel = m.icons[s];
        const full = rel ? path.join(extPath, rel) : '';
        if (full && fs.existsSync(full)) {
          iconUrl = 'file:///' + full.replace(/\\/g, '/');
          break;
        }
      }
    }
    return {
      name: m.name || path.basename(extPath),
      version: m.version || '',
      description: m.description || '',
      iconUrl
    };
  } catch {
    return {
      name: path.basename(extPath || 'Extension'),
      version: '',
      description: '',
      iconUrl: ''
    };
  }
}

function getAllExtensionsData() {
  const loaded = session.defaultSession.getAllExtensions();
  const loadedByPath = new Map(loaded.map((e) => [e.path, e]));
  const entries = loadSavedExtensionEntries();
  const seenPaths = new Set();
  const result = [];

  for (const entry of entries) {
    seenPaths.add(entry.path);
    const live = loadedByPath.get(entry.path);
    const meta = readManifestInfo(entry.path);
    result.push({
      id: live ? live.id : '',
      path: entry.path,
      name: (live && live.name) || meta.name,
      version: (live && live.version) || meta.version,
      description: meta.description,
      iconUrl: meta.iconUrl,
      enabled: !!live && entry.enabled !== false
    });
  }

  for (const ext of loaded) {
    if (seenPaths.has(ext.path)) continue;
    const meta = readManifestInfo(ext.path);
    result.push({
      id: ext.id,
      path: ext.path,
      name: ext.name || meta.name,
      version: ext.version || meta.version,
      description: meta.description,
      iconUrl: meta.iconUrl,
      enabled: true
    });
  }
  return result;
}

function getLoadedExtensionsInfo() {
  return getAllExtensionsData().filter((e) => e.enabled);
}

function broadcastExtensionsUpdate(error = '') {
  refreshExtPopup(error);
  const all = getAllExtensionsData();
  for (const state of winStates.values()) {
    for (const view of state.views.values()) {
      if (!view.webContents.isDestroyed() && view.webContents.getURL().includes('extensions-manager.html')) {
        view.webContents.send('extensions-manager-updated', { extensions: all, error });
      }
    }
  }
}

function refreshExtPopup(error = '', targetState = null, rect = null) {
  const states = targetState ? [targetState] : Array.from(winStates.values());
  const extensions = getLoadedExtensionsInfo();
  const rowCount = extensions.length > 0 ? extensions.length : 1;
  const height = Math.min(400, Math.max(162, rowCount * 40 + 116));
  for (const s of states) {
    const extWin = s && s.popups ? s.popups.ext : null;
    if (!extWin || extWin.isDestroyed()) continue;
    if (rect || extWin.isVisible()) {
      const contentBounds = s.win.getContentBounds();
      const curBounds = extWin.getBounds();
      const x = rect ? Math.round(contentBounds.x + rect.right - 320) : curBounds.x;
      const y = rect ? Math.round(contentBounds.y + rect.bottom + 6) : curBounds.y;
      positionPopupWindow(extWin, s.win, { x, y, width: 320, height });
    }
    extWin.webContents.send('render-extensions', { extensions, error });
  }
}

ipcMain.on('toggle-extensions-popup', (e, rect) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  const existing = state.popups ? state.popups.ext : null;
  if (existing && !existing.isDestroyed() && existing.isVisible()) {
    closePopup(state, 'ext');
    return;
  }
  hideAllPopups(state, 'ext');
  const extensions = getLoadedExtensionsInfo();
  const rowCount = extensions.length > 0 ? extensions.length : 1;
  const height = Math.min(400, Math.max(162, rowCount * 40 + 116));
  const contentBounds = state.win.getContentBounds();
  const x = Math.round(contentBounds.x + rect.right - 320);
  const y = Math.round(contentBounds.y + rect.bottom + 6);
  showPopupWithData(state, 'ext', { x, y, width: 320, height }, 'render-extensions', { extensions, error: '' });
});

ipcMain.on('close-extensions-popup', (e) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'ext');
});

ipcMain.on('open-extensions-manager', (e) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'ext');
  if (state && !state.win.isDestroyed()) {
    state.win.webContents.send('open-url-in-new-tab', 'leo://extensions');
  }
});

ipcMain.on('open-external-tab', (_e, url) => {
  if (url && activeState && !activeState.win.isDestroyed()) {
    activeState.win.webContents.send('open-url-in-new-tab', url);
  }
});

ipcMain.handle('get-extensions-data', () => {
  return getAllExtensionsData();
});

ipcMain.on('toggle-extension', async (_e, { path: extPath, enabled }) => {
  if (!extPath) return;
  const entries = loadSavedExtensionEntries();
  const target = entries.find((item) => item.path === extPath);
  let error = '';
  if (enabled) {
    try {
      const already = session.defaultSession.getAllExtensions().find((ex) => ex.path === extPath);
      if (!already) {
        await session.defaultSession.loadExtension(extPath, { allowFileAccess: true });
      }
      if (target) target.enabled = true;
      else entries.push({ path: extPath, enabled: true });
    } catch (err) {
      error = err.message || 'Failed to enable extension';
    }
  } else {
    const live = session.defaultSession.getAllExtensions().find((ex) => ex.path === extPath);
    if (live) session.defaultSession.removeExtension(live.id);
    if (target) target.enabled = false;
  }
  saveExtensionEntries(entries);
  broadcastExtensionsUpdate(error);
});

ipcMain.on('install-extension', async () => {
  const targetWin = activeState ? activeState.win : undefined;
  const res = await dialog.showOpenDialog(targetWin, {
    title: 'Select Unpacked Chrome Extension Folder (containing manifest.json)',
    properties: ['openDirectory']
  });
  if (res.canceled || !res.filePaths[0]) {
    return;
  }
  const folder = res.filePaths[0];
  try {
    await session.defaultSession.loadExtension(folder, { allowFileAccess: true });
    const saved = loadSavedExtensionEntries();
    const existing = saved.find((item) => item.path === folder);
    if (existing) existing.enabled = true;
    else saved.push({ path: folder, enabled: true });
    saveExtensionEntries(saved);
    broadcastExtensionsUpdate();
  } catch (err) {
    broadcastExtensionsUpdate(err.message || 'Invalid extension folder');
  }
});

ipcMain.on('remove-extension', (_e, idOrPath) => {
  const loaded = session.defaultSession.getAllExtensions();
  const ext = loaded.find((item) => item.id === idOrPath || item.path === idOrPath);
  const extPath = ext ? ext.path : idOrPath;
  if (ext) {
    session.defaultSession.removeExtension(ext.id);
  }
  const saved = loadSavedExtensionEntries().filter((item) => item.path !== extPath);
  saveExtensionEntries(saved);
  broadcastExtensionsUpdate();
});

ipcMain.on('show-bookmarks-menu', (e, { items, pos }) => {
  const state = getStateFromEvent(e);
  if (!state || !items || items.length === 0) return;
  const menu = Menu.buildFromTemplate(
    items.map((bm) => ({
      label: bm.title || bm.url,
      click: () => state.win.webContents.send('suggestion-picked', bm.url)
    }))
  );
  menu.popup({ window: state.win, x: Math.round(pos.x), y: Math.round(pos.y) });
});

ipcMain.on('show-tab-menu', (e, { tabId, index, total, x, y }) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  const menu = Menu.buildFromTemplate([
    {
      label: 'Move Left',
      enabled: index > 0,
      click: () => state.win.webContents.send('tab-menu-action', { tabId, action: 'move-left' })
    },
    {
      label: 'Move Right',
      enabled: index < total - 1,
      click: () => state.win.webContents.send('tab-menu-action', { tabId, action: 'move-right' })
    },
    {
      label: 'Move to Start',
      enabled: index > 0,
      click: () => state.win.webContents.send('tab-menu-action', { tabId, action: 'move-start' })
    },
    { type: 'separator' },
    {
      label: 'Duplicate',
      click: () => state.win.webContents.send('tab-menu-action', { tabId, action: 'duplicate' })
    },
    {
      label: 'Move to New Window',
      enabled: total > 1,
      click: () => state.win.webContents.send('tab-menu-action', { tabId, action: 'new-window', x, y })
    },
    {
      label: 'Close Tab',
      click: () => state.win.webContents.send('tab-menu-action', { tabId, action: 'close' })
    },
    {
      label: 'Close other tabs',
      enabled: total > 1,
      click: () => state.win.webContents.send('tab-menu-action', { tabId, action: 'close-others' })
    }
  ]);
  menu.popup({ window: state.win });
});

ipcMain.on('toggle-profile-popup', (e, { rect, current, others }) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  const existing = state.popups ? state.popups.profile : null;
  if (existing && !existing.isDestroyed() && existing.isVisible()) {
    closePopup(state, 'profile');
    return;
  }
  hideAllPopups(state, 'profile');
  const extraRows = (others ? others.length : 0) + 1;
  const baseHeight = current && current.signedIn ? 256 : 236;
  const height = baseHeight + extraRows * 40;
  const contentBounds = state.win.getContentBounds();
  const x = Math.round(contentBounds.x + rect.right - 290);
  const y = Math.round(contentBounds.y + rect.bottom + 2);
  showPopupWithData(state, 'profile', { x, y, width: 290, height }, 'render-profile', { current, others });
});

ipcMain.on('profile-sign-in', (e, targetUrl) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'profile');
  if (state && !state.win.isDestroyed()) {
    state.win.webContents.send('open-url-in-new-tab', targetUrl || 'https://accounts.google.com');
  }
});

ipcMain.on('profile-sign-out', async (e) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'profile');
  const pid = state ? state.activeProfileId : 'default';
  const ses = pid === 'default' ? session.defaultSession : session.fromPartition('persist:leo_' + pid);
  try {
    const cookies = await ses.cookies.get({});
    for (const c of cookies) {
      if (c.domain && c.domain.includes('google.')) {
        const host = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
        const url = (c.secure ? 'https://' : 'http://') + host + (c.path || '/');
        await ses.cookies.remove(url, c.name);
      }
    }
  } catch {
    // ignore cookie clear errors
  }
  if (state && !state.win.isDestroyed()) {
    state.win.webContents.send('profile-cleared');
  }
});

ipcMain.on('switch-profile', (e, profileId) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'profile');
  if (state) {
    state.activeProfileId = profileId;
    if (!state.win.isDestroyed()) {
      state.win.webContents.send('profile-switched', profileId);
    }
  }
});

ipcMain.on('add-profile', (e) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'profile');
  if (state && !state.win.isDestroyed()) {
    state.win.webContents.send('profile-added');
  }
});

ipcMain.on('open-bookmark-popup', (e, { rect, bookmark }) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  hideAllPopups(state, 'bookmark');
  const contentBounds = state.win.getContentBounds();
  const x = Math.round(contentBounds.x + rect.right - 328);
  const y = Math.round(contentBounds.y + rect.bottom + 2);
  showPopupWithData(state, 'bookmark', { x, y, width: 328, height: 180 }, 'render-bookmark', bookmark);
});

ipcMain.on('save-bookmark', (e, bm) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'bookmark');
  if (state && !state.win.isDestroyed()) {
    state.win.webContents.send('bookmark-saved', bm);
  }
});

ipcMain.on('remove-bookmark', (e, url) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'bookmark');
  if (state && !state.win.isDestroyed()) {
    state.win.webContents.send('bookmark-removed', url);
  }
});

ipcMain.on('close-bookmark-popup', (e) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'bookmark');
});

function getPasswordFile(profileId = 'default') {
  return path.join(app.getPath('userData'), `passwords_${profileId}.json`);
}

function loadPasswordsRaw(profileId) {
  try {
    const raw = fs.readFileSync(getPasswordFile(profileId), 'utf8');
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function savePasswordsRaw(profileId, list) {
  fs.writeFileSync(getPasswordFile(profileId), JSON.stringify(list, null, 2));
}

function encryptSecret(text) {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(text).toString('base64');
  }
  return Buffer.from(text, 'utf8').toString('base64');
}

function decryptSecret(enc) {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  }
  return Buffer.from(enc, 'base64').toString('utf8');
}

ipcMain.handle('get-saved-passwords', (e, origin) => {
  const state = getStateForWebContents(e.sender);
  const pid = state ? state.activeProfileId : 'default';
  const list = loadPasswordsRaw(pid).filter((p) => p.origin === origin);
  return list.map((p) => {
    try {
      return { origin: p.origin, username: p.username, password: decryptSecret(p.enc) };
    } catch {
      return null;
    }
  }).filter(Boolean);
});

ipcMain.on('password-captured', (e, { origin, username, password }) => {
  const state = getStateForWebContents(e.sender);
  if (!state || !origin || !password) return;
  const pid = state.activeProfileId;
  const existing = loadPasswordsRaw(pid).find((p) => p.origin === origin && p.username === username);
  if (existing) {
    try {
      if (decryptSecret(existing.enc) === password) return;
    } catch {
      // re-prompt if unreadable
    }
  }
  hideAllPopups(state, 'password');
  const contentBounds = state.win.getContentBounds();
  const x = Math.round(contentBounds.x + contentBounds.width - 336);
  const y = Math.round(contentBounds.y + 84);
  showPopupWithData(state, 'password', { x, y, width: 320, height: 285 }, 'render-password-prompt', { origin, username, password });
});

ipcMain.on('save-password-entry', (e, { origin, username, password }) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'password');
  if (!origin || !password) return;
  const pid = state ? state.activeProfileId : 'default';
  const list = loadPasswordsRaw(pid).filter((p) => !(p.origin === origin && p.username === username));
  list.unshift({ origin, username, enc: encryptSecret(password) });
  savePasswordsRaw(pid, list);
});

ipcMain.on('dismiss-password-prompt', (e) => {
  const state = getStateFromPopupEvent(e);
  closePopup(state, 'password');
});

ipcMain.on('toggle-zoom-popup', (e, rect) => {
  const state = getStateFromEvent(e);
  if (!state) return;
  const zoomWin = ensurePopup(state, 'zoom');
  if (!zoomWin || zoomWin.isDestroyed()) return;
  if (zoomWin.isVisible()) {
    clearZoomAutoHide();
    zoomWin.hide();
    return;
  }
  hideAllPopups(state, 'zoom');
  const view = state.views.get(state.activeTabId);
  const factor = (view && !view.webContents.isDestroyed()) ? view.webContents.getZoomFactor() : 1.0;
  const percent = Math.round(factor * 100);
  clearZoomAutoHide();
  positionZoomWindow(state, rect);
  zoomWin.webContents.send('render-zoom', {
    percent,
    canZoomOut: factor > ZOOM_STEPS[0] + 0.005,
    canZoomIn: factor < ZOOM_STEPS[ZOOM_STEPS.length - 1] - 0.005
  });
  zoomWin.show();
});

ipcMain.on('zoom-action', (e, action) => {
  const targetState = getStateFromPopupEvent(e);
  if (!targetState) return;
  applyZoom(targetState, action, { showPopup: true, interactive: true });
});

ipcMain.on('zoom-hover', (e, hovered) => {
  zoomHovered = !!hovered;
  const state = getStateFromPopupEvent(e);
  const zoomWin = state && state.popups ? state.popups.zoom : null;
  if (hovered) {
    clearZoomAutoHide();
  } else if (zoomWin && !zoomWin.isDestroyed() && zoomWin.isVisible() && !zoomWin.isFocused()) {
    scheduleZoomAutoHide(zoomWin);
  }
});

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (app.isReady()) {
      createBrowserWindow();
    }
  });
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  configureWhatsAppSession(session.defaultSession);
  for (const entry of loadSavedExtensionEntries()) {
    if (entry.enabled === false) continue;
    try {
      await session.defaultSession.loadExtension(entry.path, { allowFileAccess: true });
    } catch {
      // Skip missing or invalid saved extension folder
    }
  }
  createBrowserWindow();

  app.on('activate', () => {
    if (winStates.size === 0) {
      createBrowserWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
