const DEFAULT_BOOKMARKS = [];

let activeProfileId = localStorage.getItem('leo_active_profile') || 'default';

function loadProfiles() {
  try {
    const raw = localStorage.getItem('leo_profiles');
    const list = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list) && list.length > 0) return list;
  } catch {
    // ignore
  }
  return [{ id: 'default', name: '', email: '', initial: '', avatarUrl: '', signedIn: false }];
}

function saveProfiles(list) {
  localStorage.setItem('leo_profiles', JSON.stringify(list));
}

function getActiveProfile() {
  const list = loadProfiles();
  return list.find((p) => p.id === activeProfileId) || list[0];
}

const tabsList = document.getElementById('tabs-list');
const webviewContainer = document.getElementById('webview-container');
const urlInput = document.getElementById('url-input');
const backBtn = document.getElementById('back-btn');
const forwardBtn = document.getElementById('forward-btn');
const reloadBtn = document.getElementById('reload-btn');
const homeBtn = document.getElementById('home-btn');
const newTabBtn = document.getElementById('new-tab-btn');
const extensionsBtn = document.getElementById('extensions-btn');
const profileBtn = document.getElementById('profile-btn');
const profileGuestIcon = document.getElementById('profile-guest-icon');
const profileInitial = document.getElementById('profile-initial');
const profileAvatar = document.getElementById('profile-avatar');
const zoomBtn = document.getElementById('zoom-btn');
const bookmarkBtn = document.getElementById('bookmark-btn');
const bookmarksBar = document.getElementById('bookmarks-bar');
const bookmarksList = document.getElementById('bookmarks-list');
const bookmarksMoreBtn = document.getElementById('bookmarks-more-btn');
const navBar = document.querySelector('.nav-bar');

const RELOAD_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>`;
const STOP_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;

let tabs = [];
let activeTabId = null;
let tabCounter = 0;
let currentSuggestions = [];
let selectedSuggestionIndex = -1;

function loadHistory() {
  try {
    const raw = localStorage.getItem('leo_history_' + activeProfileId);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function loadDismissedSuggestions() {
  try {
    const raw = localStorage.getItem('leo_dismissed_suggestions_' + activeProfileId);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveDismissedSuggestions(list) {
  localStorage.setItem('leo_dismissed_suggestions_' + activeProfileId, JSON.stringify(list));
}

function removeSuggestionUrl(url) {
  if (!url) return;
  const history = loadHistory().filter((h) => h.url !== url);
  localStorage.setItem('leo_history_' + activeProfileId, JSON.stringify(history));
  if (loadBookmarks().some((b) => b.url === url)) {
    const dismissed = loadDismissedSuggestions();
    if (!dismissed.includes(url)) {
      dismissed.push(url);
      saveDismissedSuggestions(dismissed);
    }
  }
}

function recordHistory(url, title, favicon) {
  if (!url || isNewTabUrl(url) || url.startsWith('data:')) return;
  const dismissed = loadDismissedSuggestions();
  if (dismissed.includes(url)) {
    saveDismissedSuggestions(dismissed.filter((u) => u !== url));
  }
  const list = loadHistory().filter((h) => h.url !== url);
  list.unshift({ url, title: title || url, favicon: favicon || '' });
  if (list.length > 200) list.length = 200;
  localStorage.setItem('leo_history_' + activeProfileId, JSON.stringify(list));
}

function getCleanHostUrl(rawUrl) {
  return rawUrl.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
}

function updateSuggestions(e) {
  if (!document.hasFocus() || document.activeElement !== urlInput) {
    currentSuggestions = [];
    selectedSuggestionIndex = -1;
    window.erpBrowser.hideSuggestions();
    return;
  }
  const isDeleting = e && e.inputType && e.inputType.startsWith('delete');
  const q = urlInput.value.trim().toLowerCase();
  if (!q) {
    currentSuggestions = [];
    selectedSuggestionIndex = -1;
    window.erpBrowser.hideSuggestions();
    return;
  }

  const dismissed = new Set(loadDismissedSuggestions());
  const combined = [...loadHistory(), ...loadBookmarks()];
  const seen = new Set();
  const matches = [];
  for (const item of combined) {
    if (!item.url || seen.has(item.url) || dismissed.has(item.url)) continue;
    const u = item.url.toLowerCase();
    const t = (item.title || '').toLowerCase();
    if (u.includes(q) || t.includes(q)) {
      seen.add(item.url);
      matches.push(item);
      if (matches.length >= 7) break;
    }
  }

  currentSuggestions = matches;
  selectedSuggestionIndex = -1;

  if (!isDeleting && matches.length > 0 && urlInput.selectionStart === urlInput.value.length) {
    const prefixMatchIdx = matches.findIndex((m) => getCleanHostUrl(m.url).toLowerCase().startsWith(q));
    if (prefixMatchIdx !== -1) {
      const displayText = getCleanHostUrl(matches[prefixMatchIdx].url);
      if (displayText.length > q.length) {
        urlInput.value = urlInput.value + displayText.slice(q.length);
        urlInput.setSelectionRange(q.length, urlInput.value.length);
        selectedSuggestionIndex = prefixMatchIdx;
      }
    }
  }

  if (matches.length === 0) {
    window.erpBrowser.hideSuggestions();
    return;
  }

  const rect = urlInput.closest('.omnibox-wrap').getBoundingClientRect();
  window.erpBrowser.showSuggestions({
    rect: { left: rect.left, bottom: rect.bottom, width: rect.width },
    items: matches,
    selectedIndex: selectedSuggestionIndex
  });
}

function syncBounds() {
  const rect = webviewContainer.getBoundingClientRect();
  window.erpBrowser.setViewBounds({
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height
  });
}

function updateBookmarksOverflow() {
  if (bookmarksBar.classList.contains('hidden')) return;
  const hasOverflow = bookmarksList.scrollWidth > bookmarksList.clientWidth + 2;
  bookmarksMoreBtn.style.display = hasOverflow ? 'inline-block' : 'none';
}

window.addEventListener('resize', () => {
  syncBounds();
  updateBookmarksOverflow();
});

function getBookmarkStorageKey() {
  const cur = getActiveProfile();
  if (cur && cur.signedIn && cur.email) {
    return 'leo_bookmarks_email_' + cur.email.toLowerCase();
  }
  return 'leo_bookmarks_' + activeProfileId;
}

function loadBookmarks() {
  const cur = getActiveProfile();
  if (!cur || !cur.signedIn) return [];
  try {
    const raw = localStorage.getItem(getBookmarkStorageKey());
    return raw ? JSON.parse(raw) : DEFAULT_BOOKMARKS;
  } catch {
    return DEFAULT_BOOKMARKS;
  }
}

function saveBookmarks(list) {
  const cur = getActiveProfile();
  if (!cur || !cur.signedIn) return;
  localStorage.setItem(getBookmarkStorageKey(), JSON.stringify(list));
}

function renderBookmarks() {
  const list = loadBookmarks();
  bookmarksList.innerHTML = '';
  list.forEach((bm) => {
    const btn = document.createElement('button');
    btn.className = 'bookmark-item';
    btn.title = bm.url;

    const icon = document.createElement('img');
    icon.src = bm.favicon || 'assets/icon.png';
    icon.onerror = () => { icon.src = 'assets/icon.png'; };

    const label = document.createElement('span');
    label.className = 'bookmark-label';
    label.textContent = bm.title;

    const closeIcon = document.createElement('span');
    closeIcon.className = 'bookmark-close';
    closeIcon.title = 'Remove bookmark';
    closeIcon.textContent = '\u00d7';
    closeIcon.addEventListener('click', (e) => {
      e.stopPropagation();
      const updated = loadBookmarks().filter((x) => x.url !== bm.url);
      saveBookmarks(updated);
      renderBookmarks();
      updateNavState();
    });

    btn.appendChild(icon);
    btn.appendChild(label);
    btn.appendChild(closeIcon);
    btn.addEventListener('click', () => {
      if (activeTabId) window.erpBrowser.navAction(activeTabId, 'load', bm.url);
    });
    bookmarksList.appendChild(btn);
  });
  updateBookmarksOverflow();
}

bookmarksMoreBtn.addEventListener('click', () => {
  const listRect = bookmarksList.getBoundingClientRect();
  const overflowItems = [];
  Array.from(bookmarksList.children).forEach((el, idx) => {
    const r = el.getBoundingClientRect();
    if (r.right > listRect.right + 2) {
      const bm = loadBookmarks()[idx];
      if (bm) overflowItems.push(bm);
    }
  });
  const btnRect = bookmarksMoreBtn.getBoundingClientRect();
  window.erpBrowser.showBookmarksMenu(
    overflowItems.length ? overflowItems : loadBookmarks(),
    { x: btnRect.left, y: btnRect.bottom }
  );
});

function formatUrl(raw) {
  const val = raw.trim();
  if (!val) return 'newtab';
  if (val === 'leo://extensions' || val === 'chrome://extensions') return 'leo://extensions';
  if (/^https?:\/\//i.test(val) || /^file:\/\//i.test(val)) return val;
  if (val.startsWith('localhost') || /^\d+\.\d+\.\d+\.\d+/.test(val)) {
    return 'http://' + val;
  }
  if (val.includes('.') && !val.includes(' ')) {
    return 'https://' + val;
  }
  return 'https://www.google.com/search?q=' + encodeURIComponent(val);
}

function getActiveTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

function isNewTabUrl(url) {
  return !url || url === 'newtab' || url.endsWith('/newtab.html');
}

function getDisplayUrl(url) {
  if (isNewTabUrl(url)) return '';
  if (url && url.includes('/extensions-manager.html')) return 'leo://extensions';
  if (url && url.includes('/offline.html?')) {
    try {
      const u = new URL(url);
      return u.searchParams.get('url') || '';
    } catch {
      return '';
    }
  }
  return url;
}

function updateNavState() {
  const active = getActiveTab();
  if (!active) return;

  if (document.activeElement !== urlInput) {
    const displayUrl = active.pendingUrl || getDisplayUrl(active.url);
    urlInput.value = displayUrl;
  }
  backBtn.disabled = !active.canGoBack;
  forwardBtn.disabled = !active.canGoForward;
  reloadBtn.innerHTML = active.isLoading ? STOP_SVG : RELOAD_SVG;

  const saved = loadBookmarks().some((b) => b.url === active.url);
  bookmarkBtn.classList.toggle('saved', saved);
  bookmarkBtn.innerHTML = saved ? '&#9733;' : '&#9734;';

  const zoomPercent = active.zoomPercent || 100;
  zoomBtn.style.display = zoomPercent !== 100 ? 'inline-flex' : 'none';
  zoomBtn.title = `Zoom (${zoomPercent}%)`;

  const showBookmarks = isNewTabUrl(active.url) && !active.pendingUrl;
  bookmarksBar.classList.toggle('hidden', !showBookmarks);
  navBar.classList.toggle('no-bookmarks', !showBookmarks);
  syncBounds();
  if (showBookmarks) updateBookmarksOverflow();
}

function setActiveTab(id) {
  activeTabId = id;
  if (document.activeElement === urlInput) {
    urlInput.blur();
  }
  window.erpBrowser.hideSuggestions();
  tabs.forEach((tab) => {
    tab.tabEl.classList.toggle('active', tab.id === id);
  });
  window.erpBrowser.switchTab(id);
  updateNavState();
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;

  const [removed] = tabs.splice(idx, 1);
  removed.tabEl.remove();
  window.erpBrowser.closeTab(id);

  if (tabs.length === 0) {
    createTab('newtab');
    return;
  }

  if (activeTabId === id) {
    const nextTab = tabs[Math.min(idx, tabs.length - 1)];
    setActiveTab(nextTab.id);
  }
}

function detachTab(id, screenX, screenY) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1 || tabs.length <= 1) return;

  const [removed] = tabs.splice(idx, 1);
  removed.tabEl.remove();

  if (activeTabId === id) {
    const nextTab = tabs[Math.min(idx, tabs.length - 1)];
    setActiveTab(nextTab.id);
  }

  window.erpBrowser.detachTab({
    tabId: id,
    url: removed.url || 'newtab',
    profileId: activeProfileId,
    screenX,
    screenY
  });
}

function createTab(url = 'newtab', adoptInfo = null) {
  const id = ++tabCounter;

  const tabEl = document.createElement('div');
  tabEl.className = 'tab';

  const iconWrap = document.createElement('div');
  iconWrap.className = 'tab-icon-wrap';

  const spinnerEl = document.createElement('div');
  spinnerEl.className = 'tab-spinner';

  const faviconEl = document.createElement('img');
  faviconEl.className = 'tab-favicon fallback';
  faviconEl.src = 'assets/icon.png';
  faviconEl.draggable = false;
  faviconEl.addEventListener('error', () => {
    if (!faviconEl.classList.contains('fallback')) {
      faviconEl.classList.add('fallback');
      faviconEl.src = 'assets/icon.png';
    }
  });

  iconWrap.appendChild(spinnerEl);
  iconWrap.appendChild(faviconEl);

  const titleEl = document.createElement('span');
  titleEl.className = 'tab-title';
  titleEl.textContent = (adoptInfo && adoptInfo.title) ? adoptInfo.title : 'New Tab';
  if (adoptInfo && adoptInfo.favicon) {
    faviconEl.classList.remove('fallback');
    faviconEl.src = adoptInfo.favicon;
  }

  const closeEl = document.createElement('button');
  closeEl.className = 'tab-close';
  closeEl.innerHTML = '&times;';
  closeEl.title = 'Close Tab';
  closeEl.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(id);
  });

  tabEl.appendChild(iconWrap);
  tabEl.appendChild(titleEl);
  tabEl.appendChild(closeEl);
  tabEl.addEventListener('click', () => setActiveTab(id));
  tabEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const index = tabs.findIndex((t) => t.id === id);
    if (index === -1) return;
    window.erpBrowser.showTabMenu({
      tabId: id,
      index,
      total: tabs.length,
      x: e.screenX,
      y: e.screenY
    });
  });

  tabEl.addEventListener('dragstart', (e) => e.preventDefault());
  tabEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target === closeEl) return;
    e.preventDefault();
    setActiveTab(id);
    const startX = e.screenX;
    const startY = e.screenY;
    let baseScreenX = e.screenX;
    let dragging = false;
    let detached = false;
    let movingSingle = false;
    const captureTarget = document.documentElement;
    try { captureTarget.setPointerCapture(e.pointerId); } catch { }

    function onMove(ev) {
      if (detached || movingSingle) return;
      if (!dragging && (Math.abs(ev.screenX - startX) > 6 || Math.abs(ev.screenY - startY) > 6)) {
        dragging = true;
        tabEl.classList.add('dragging');
      }
      if (!dragging) return;
      if (tabs.length === 1) {
        if (Math.abs(ev.screenY - startY) > 18 || Math.abs(ev.screenX - startX) > 18) {
          movingSingle = true;
          tabEl.classList.remove('dragging');
          tabEl.style.transform = '';
          const cur = getActiveTab();
          window.erpBrowser.moveSingleTabWindow({ url: cur ? cur.url : 'newtab' });
        }
        return;
      }
      if (tabs.length > 1) {
        const outVert = Math.abs(ev.screenY - startY) > 55;
        const outHoriz = ev.clientX < -15 || ev.clientX > window.innerWidth + 15;
        if (outVert || outHoriz) {
          detached = true;
          tabEl.classList.remove('dragging');
          tabEl.style.transform = '';
          detachTab(id, ev.screenX, ev.screenY);
          return;
        }
      }

      tabEl.style.transform = `translateX(${ev.screenX - baseScreenX}px)`;

      // Reorder tabs horizontally within the tab bar
      const myIdx = tabs.findIndex((t) => t.id === id);
      if (myIdx === -1) return;
      for (let i = 0; i < tabs.length; i++) {
        if (i === myIdx) continue;
        const r = tabs[i].tabEl.getBoundingClientRect();
        if ((i < myIdx && ev.clientX < r.left + r.width * 0.6) || (i > myIdx && ev.clientX > r.left + r.width * 0.4)) {
          const oldLeft = tabEl.getBoundingClientRect().left;
          const [moved] = tabs.splice(myIdx, 1);
          tabs.splice(i, 0, moved);
          tabs.forEach((t) => tabsList.appendChild(t.tabEl));
          const newLeft = tabEl.getBoundingClientRect().left;
          baseScreenX += (newLeft - oldLeft);
          tabEl.style.transform = `translateX(${ev.screenX - baseScreenX}px)`;
          break;
        }
      }
    }

    function onUp() {
      captureTarget.removeEventListener('pointermove', onMove);
      captureTarget.removeEventListener('pointerup', onUp);
      captureTarget.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      try { captureTarget.releasePointerCapture(e.pointerId); } catch { }
      tabEl.classList.remove('dragging');
      tabEl.style.transform = '';
      if (detached || movingSingle) {
        window.erpBrowser.endTabDrag();
      }
    }

    captureTarget.addEventListener('pointermove', onMove);
    captureTarget.addEventListener('pointerup', onUp);
    captureTarget.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  });

  tabsList.appendChild(tabEl);

  const tabObj = {
    id,
    url,
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
    hasFavicon: !!(adoptInfo && adoptInfo.favicon),
    faviconSrc: (adoptInfo && adoptInfo.favicon) || '',
    tabEl,
    titleEl,
    faviconEl
  };
  tabs.push(tabObj);

  tabs.forEach((tab) => tab.tabEl.classList.toggle('active', tab.id === id));
  activeTabId = id;
  if (adoptInfo && adoptInfo.adoptKey) {
    window.erpBrowser.claimAdoptedView(id, adoptInfo.adoptKey);
  } else {
    window.erpBrowser.createTab(id, url, activeProfileId);
  }
  updateNavState();
}

urlInput.addEventListener('input', updateSuggestions);

urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' && currentSuggestions.length > 0) {
    e.preventDefault();
    selectedSuggestionIndex = (selectedSuggestionIndex + 1) % currentSuggestions.length;
    urlInput.value = currentSuggestions[selectedSuggestionIndex].url;
    const rect = urlInput.closest('.omnibox-wrap').getBoundingClientRect();
    window.erpBrowser.showSuggestions({
      rect: { left: rect.left, bottom: rect.bottom, width: rect.width },
      items: currentSuggestions,
      selectedIndex: selectedSuggestionIndex
    });
    return;
  }
  if (e.key === 'ArrowUp' && currentSuggestions.length > 0) {
    e.preventDefault();
    selectedSuggestionIndex = selectedSuggestionIndex <= 0 ? currentSuggestions.length - 1 : selectedSuggestionIndex - 1;
    urlInput.value = currentSuggestions[selectedSuggestionIndex].url;
    const rect = urlInput.closest('.omnibox-wrap').getBoundingClientRect();
    window.erpBrowser.showSuggestions({
      rect: { left: rect.left, bottom: rect.bottom, width: rect.width },
      items: currentSuggestions,
      selectedIndex: selectedSuggestionIndex
    });
    return;
  }
  if (e.key === 'Escape') {
    window.erpBrowser.hideSuggestions();
    urlInput.blur();
    return;
  }
  if (e.key === 'Enter' && activeTabId) {
    window.erpBrowser.hideSuggestions();
    const target = formatUrl(urlInput.value);
    const active = getActiveTab();
    if (active && target !== 'newtab') {
      active.pendingUrl = target;
      active.hasFavicon = false;
      active.faviconSrc = '';
      urlInput.value = target;
    }
    urlInput.blur();
    window.erpBrowser.navAction(activeTabId, 'load', target);
  }
});

const omniboxWrap = urlInput.closest('.omnibox-wrap');
let selectAllOnMouseUp = false;

if (omniboxWrap) {
  omniboxWrap.addEventListener('mousedown', (e) => {
    if (e.target === omniboxWrap) {
      e.preventDefault();
      if (document.activeElement !== urlInput) {
        urlInput.focus();
      }
      urlInput.select();
    }
  });
}

urlInput.addEventListener('mousedown', () => {
  if (document.activeElement !== urlInput) {
    selectAllOnMouseUp = true;
  }
});

urlInput.addEventListener('focus', () => urlInput.select());

urlInput.addEventListener('mouseup', (e) => {
  if (selectAllOnMouseUp) {
    e.preventDefault();
    selectAllOnMouseUp = false;
    urlInput.select();
  }
});
urlInput.addEventListener('blur', () => {
  setTimeout(() => window.erpBrowser.hideSuggestions(), 120);
});
window.addEventListener('blur', () => {
  currentSuggestions = [];
  selectedSuggestionIndex = -1;
  window.erpBrowser.hideSuggestions();
});

backBtn.addEventListener('click', () => {
  if (activeTabId) window.erpBrowser.navAction(activeTabId, 'back');
});

forwardBtn.addEventListener('click', () => {
  if (activeTabId) window.erpBrowser.navAction(activeTabId, 'forward');
});

reloadBtn.addEventListener('click', () => {
  if (activeTabId) window.erpBrowser.navAction(activeTabId, 'reload');
});

homeBtn.addEventListener('click', () => {
  if (activeTabId) window.erpBrowser.navAction(activeTabId, 'load', 'newtab');
});

newTabBtn.addEventListener('click', () => createTab('newtab'));

extensionsBtn.addEventListener('click', () => {
  const rect = extensionsBtn.getBoundingClientRect();
  window.erpBrowser.toggleExtensionsPopup({
    left: rect.left,
    right: rect.right,
    bottom: rect.bottom
  });
});

profileBtn.addEventListener('click', () => {
  const rect = profileBtn.getBoundingClientRect();
  const all = loadProfiles();
  const current = all.find((p) => p.id === activeProfileId) || all[0];
  const others = all.filter((p) => p.id !== current.id && p.signedIn);
  window.erpBrowser.toggleProfilePopup({
    rect: { left: rect.left, right: rect.right, bottom: rect.bottom },
    current,
    others
  });
});

zoomBtn.addEventListener('click', () => {
  const rect = zoomBtn.getBoundingClientRect();
  window.erpBrowser.toggleZoomPopup({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
});

bookmarkBtn.addEventListener('click', () => {
  const active = getActiveTab();
  if (!active || isNewTabUrl(active.url)) return;

  const list = loadBookmarks();
  const existing = list.find((b) => b.url === active.url);
  const fav = active.faviconEl.classList.contains('fallback') ? '' : active.faviconEl.src;

  if (!existing) {
    list.push({ title: active.titleEl.textContent || active.url, url: active.url, favicon: fav });
    saveBookmarks(list);
    renderBookmarks();
    updateNavState();
  }

  const rect = bookmarkBtn.getBoundingClientRect();
  window.erpBrowser.openBookmarkPopup({
    rect: { left: rect.left, right: rect.right, bottom: rect.bottom },
    bookmark: {
      url: active.url,
      title: existing ? existing.title : (active.titleEl.textContent || active.url),
      favicon: existing ? (existing.favicon || fav) : fav,
      isEdit: !!existing
    }
  });
});

window.erpBrowser.onBookmarkSaved((bm) => {
  if (!bm || !bm.url) return;
  const list = loadBookmarks();
  const idx = list.findIndex((b) => b.url === bm.url);
  if (idx >= 0) {
    list[idx] = bm;
  } else {
    list.push(bm);
  }
  saveBookmarks(list);
  renderBookmarks();
  updateNavState();
});

window.erpBrowser.onBookmarkRemoved((url) => {
  saveBookmarks(loadBookmarks().filter((b) => b.url !== url));
  renderBookmarks();
  updateNavState();
});

window.erpBrowser.onTabUpdated(({ tabId, url, canGoBack, canGoForward, isLoading }) => {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const urlChanged = url && tab.url !== url;
  tab.url = url;
  if (urlChanged) {
    tab.hasFavicon = false;
    tab.faviconSrc = '';
  }
  if (url && !isNewTabUrl(url)) {
    tab.pendingUrl = null;
    recordHistory(url, tab.titleEl.textContent, tab.faviconEl.classList.contains('fallback') ? '' : tab.faviconEl.src);
  }
  tab.canGoBack = canGoBack;
  tab.canGoForward = canGoForward;
  tab.isLoading = isLoading;

  tab.tabEl.classList.toggle('loading', !!isLoading);
  if (isLoading) {
    tab.faviconEl.classList.add('fallback');
    tab.faviconEl.src = 'assets/icon.png';
  } else if (tab.hasFavicon && tab.faviconSrc) {
    tab.faviconEl.classList.remove('fallback');
    tab.faviconEl.src = tab.faviconSrc;
  } else {
    tab.faviconEl.classList.add('fallback');
    tab.faviconEl.src = 'assets/icon.png';
  }

  if (tabId === activeTabId) updateNavState();
});

window.erpBrowser.onTabTitleUpdated(({ tabId, title }) => {
  const tab = tabs.find((t) => t.id === tabId);
  if (tab) {
    tab.titleEl.textContent = title || 'New Tab';
    recordHistory(tab.url, title, tab.faviconEl.classList.contains('fallback') ? '' : tab.faviconEl.src);
  }
});

window.erpBrowser.onTabFaviconUpdated(({ tabId, favicon }) => {
  const tab = tabs.find((t) => t.id === tabId);
  if (tab && favicon) {
    tab.hasFavicon = true;
    tab.faviconSrc = favicon;
    if (!tab.isLoading) {
      tab.faviconEl.classList.remove('fallback');
      tab.faviconEl.src = favicon;
    }
    recordHistory(tab.url, tab.titleEl.textContent, favicon);
  }
});

window.erpBrowser.onZoomUpdated(({ tabId, percent }) => {
  const tab = tabs.find((t) => t.id === tabId);
  if (tab) tab.zoomPercent = percent;
  if (tabId === activeTabId) {
    zoomBtn.style.display = percent !== 100 ? 'inline-flex' : 'none';
    zoomBtn.title = `Zoom (${percent}%)`;
  }
});

window.erpBrowser.onSuggestionPicked((url) => {
  currentSuggestions = [];
  selectedSuggestionIndex = -1;
  if (!activeTabId) return;
  const active = getActiveTab();
  if (active) {
    active.pendingUrl = url;
    urlInput.value = url;
  }
  urlInput.blur();
  window.erpBrowser.navAction(activeTabId, 'load', url);
});

window.erpBrowser.onSuggestionRemoved((url) => {
  removeSuggestionUrl(url);
  if (urlInput.selectionEnd === urlInput.value.length && urlInput.selectionStart < urlInput.selectionEnd) {
    urlInput.value = urlInput.value.slice(0, urlInput.selectionStart);
  }
  updateSuggestions({ inputType: 'deleteContentBackward' });
});

window.erpBrowser.onShortcut((action) => {
  if (action === 'toggle-devtools' && activeTabId) {
    window.erpBrowser.navAction(activeTabId, 'toggle-devtools');
  } else if (action === 'new-tab') {
    createTab('newtab');
  } else if (action === 'close-tab' && activeTabId) {
    closeTab(activeTabId);
  } else if (action === 'focus-url') {
    urlInput.focus();
    urlInput.select();
  } else if (action === 'reload' && activeTabId) {
    window.erpBrowser.navAction(activeTabId, 'reload');
  } else if (action === 'reload-hard' && activeTabId) {
    window.erpBrowser.navAction(activeTabId, 'reload-hard');
  }
});

window.erpBrowser.onOpenNewTab((url) => createTab(url));

function applyProfileUI(profile) {
  if (!profile || !profile.signedIn || !profile.email) {
    profileGuestIcon.style.display = 'block';
    profileInitial.style.display = 'none';
    profileAvatar.style.display = 'none';
    return;
  }
  profileGuestIcon.style.display = 'none';
  if (profile.avatarUrl) {
    profileAvatar.src = profile.avatarUrl;
    profileAvatar.style.display = 'block';
    profileInitial.style.display = 'none';
  } else {
    profileInitial.textContent = profile.initial || 'U';
    profileInitial.style.display = 'block';
    profileAvatar.style.display = 'none';
  }
}

function resetTabsForProfile(initialUrl = 'newtab') {
  tabs.forEach((t) => {
    t.tabEl.remove();
    window.erpBrowser.closeTab(t.id);
  });
  tabs = [];
  activeTabId = null;
  renderBookmarks();
  applyProfileUI(getActiveProfile());
  createTab(initialUrl);
}

window.erpBrowser.onProfileUpdated((profile) => {
  if (profile) {
    const list = loadProfiles();
    const idx = list.findIndex((p) => p.id === activeProfileId);
    if (idx >= 0 && list[idx].signedIn) return;
    const updated = {
      id: activeProfileId,
      name: profile.name || '',
      email: profile.email || '',
      initial: profile.initial || 'U',
      avatarUrl: profile.avatarUrl || '',
      signedIn: true
    };
    if (idx >= 0) list[idx] = updated;
    else list.push(updated);
    saveProfiles(list);
    applyProfileUI(updated);
    renderBookmarks();
    updateNavState();
  }
});

window.addEventListener('storage', (e) => {
  if (e.key === 'leo_profiles') {
    applyProfileUI(getActiveProfile());
    renderBookmarks();
    updateNavState();
  }
});

window.erpBrowser.onProfileCleared(() => {
  const list = loadProfiles();
  const idx = list.findIndex((p) => p.id === activeProfileId);
  if (idx >= 0) {
    list[idx] = { id: activeProfileId, name: '', email: '', initial: '', avatarUrl: '', signedIn: false };
    saveProfiles(list);
  }
  applyProfileUI(null);
  renderBookmarks();
  updateNavState();
});

window.erpBrowser.onProfileSwitched((newProfileId) => {
  activeProfileId = newProfileId;
  localStorage.setItem('leo_active_profile', activeProfileId);
  resetTabsForProfile('newtab');
});

window.erpBrowser.onProfileAdded(() => {
  const newId = 'p_' + Date.now();
  const list = loadProfiles();
  list.push({ id: newId, name: '', email: '', initial: '', avatarUrl: '', signedIn: false });
  saveProfiles(list);
  activeProfileId = newId;
  localStorage.setItem('leo_active_profile', activeProfileId);
  resetTabsForProfile('https://accounts.google.com');
});

window.erpBrowser.onLoadInitialUrl(({ url, profileId }) => {
  if (profileId) activeProfileId = profileId;
  if (activeTabId && url && !isNewTabUrl(url)) {
    const active = getActiveTab();
    if (active) active.pendingUrl = url;
    window.erpBrowser.navAction(activeTabId, 'load', url);
  }
});

window.erpBrowser.onAdoptTab(({ adoptKey, url, title, favicon, replaceFirst }) => {
  if (replaceFirst && tabs.length === 1) {
    const old = tabs.shift();
    old.tabEl.remove();
    window.erpBrowser.closeTab(old.id);
  }
  createTab(url || 'newtab', { adoptKey, title, favicon });
});

function moveTabToIndex(id, targetIdx) {
  const curIdx = tabs.findIndex((t) => t.id === id);
  if (curIdx === -1 || targetIdx < 0 || targetIdx >= tabs.length || curIdx === targetIdx) return;
  const [moved] = tabs.splice(curIdx, 1);
  tabs.splice(targetIdx, 0, moved);
  tabsList.innerHTML = '';
  tabs.forEach((t) => tabsList.appendChild(t.tabEl));
}

window.erpBrowser.onTabMenuAction(({ tabId, action, x, y }) => {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  if (action === 'move-left') moveTabToIndex(tabId, idx - 1);
  else if (action === 'move-right') moveTabToIndex(tabId, idx + 1);
  else if (action === 'move-start') moveTabToIndex(tabId, 0);
  else if (action === 'duplicate') {
    const srcTab = tabs[idx];
    const targetUrl = srcTab && !isNewTabUrl(srcTab.url) ? srcTab.url : 'newtab';
    createTab(targetUrl);
    if (activeTabId) moveTabToIndex(activeTabId, idx + 1);
  }
  else if (action === 'new-window') detachTab(tabId, x || 120, y || 120);
  else if (action === 'close') closeTab(tabId);
  else if (action === 'close-others') {
    setActiveTab(tabId);
    const others = tabs.filter((t) => t.id !== tabId).map((t) => t.id);
    others.forEach((id) => closeTab(id));
  }
});

applyProfileUI(getActiveProfile());

renderBookmarks();
syncBounds();
if (!window.location.search.includes('adopt=1')) {
  createTab('newtab');
}
