'use strict';
{
  // Drop Tray, storage version: items are uploaded to the server (Cloudflare R2), listed for every
  // open page, and deleted by the server 24 hours after they were added.

  // ---------- Constants and state ----------
  const $ = (id) => document.getElementById(id);
  const items = new Map();   // id -> item from the server
  const uploads = new Map(); // local id -> { id, kind, name, size, origin, createdAt, uploading: true, progress }
  const rows = new Map();    // id -> <li>
  let version = null;        // the server's list version this page last saw
  let maxUpload = 100 * 1000 * 1000;
  let deviceName = localStorage.getItem('ft-name') || defaultName();

  function defaultName() {
    const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || 'Device';
    const base = /^win/i.test(p) ? 'Windows' : /^mac/i.test(p) ? 'Mac' : /linux/i.test(p) ? 'Linux' : p;
    return `${base} ${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  }

  // ---------- Formatting ----------
  function formatSize(n) {
    if (n < 1024) return `${n} B`;
    const u = ['KB', 'MB', 'GB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
  }
  function ago(t) {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    return `${Math.floor(s / 3600)} h ago`;
  }
  function stamp() {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }
  function el(tag, props = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k in e) e[k] = v;
      else e.setAttribute(k, v);
    }
    for (const c of children) if (c != null) e.append(c);
    return e;
  }
  let statusTimer;
  function setStatus(msg) {
    $('status').textContent = msg;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { $('status').textContent = ''; }, 6000);
  }
  function setNotice(msg) {
    $('notice').textContent = msg || '';
    $('notice').hidden = !msg;
  }

  // ---------- Talking to the server ----------
  // Cloudflare Access answers an expired sign-in with a redirect to its login page; fetch sees that
  // as an opaque redirect (redirect: 'manual'), and the page asks to be reloaded.
  async function api(path, options = {}) {
    let res;
    try {
      res = await fetch(path, { cache: 'no-store', redirect: 'manual', ...options });
    } catch {
      throw new ApiError('Could not reach the server. Check your connection.', 0);
    }
    if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) {
      throw new ApiError('Your sign-in has expired. Reload the page to sign in again.', 401);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new ApiError(body.error || `The server answered ${res.status}.`, res.status);
    }
    return res.json();
  }
  class ApiError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }

  async function boot() {
    $('device-name').value = deviceName;
    showView(savedView());
    renderList();
    try {
      const me = await api('/api/me');
      maxUpload = me.maxUpload || maxUpload;
      if (me.email) {
        $('account-email').textContent = me.email;
        $('account').hidden = false;
      }
    } catch (err) {
      setNotice(err.message);
      if (err.status === 401 || err.status === 503) return;
    }
    watch();
    setInterval(tick, 15000);
  }

  // Keep the list current: each request waits on the server until something changes.
  async function watch() {
    let delay = 1000;
    for (;;) {
      try {
        const data = await api(`/api/items${version == null ? '' : `?since=${version}`}`);
        setNotice('');
        delay = 1000;
        applyList(data);
      } catch (err) {
        setNotice(err.message);
        if (err.status === 401) return; // only a reload can sign in again
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 30000);
      }
    }
  }

  function applyList(data) {
    const firstLoad = version == null;
    version = data.version;
    const incoming = new Map(data.items.map((i) => [i.id, i]));
    for (const id of [...items.keys()]) if (!incoming.has(id)) dropItem(id);
    for (const [id, item] of incoming) {
      if (items.has(id)) continue;
      items.set(id, item);
      renderItem(item);
      if (!firstLoad && item.origin !== deviceName) setStatus(`Received “${item.name}” from ${item.origin}`);
    }
    renderList();
  }

  function dropItem(id) {
    items.delete(id);
    const row = rows.get(id);
    if (row) row.remove();
    rows.delete(id);
  }

  // Upload with progress (fetch has no upload progress, XMLHttpRequest does).
  function upload(kind, name, body, mime) {
    const local = { id: `up-${Math.random().toString(36).slice(2)}`, kind, name, mime, size: body.size, origin: deviceName, createdAt: Date.now(), uploading: true, progress: 0 };
    uploads.set(local.id, local);
    renderItem(local);
    renderList();
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/items');
      xhr.setRequestHeader('X-Item-Kind', kind);
      xhr.setRequestHeader('X-Item-Name', encodeURIComponent(name));
      xhr.setRequestHeader('X-Origin', encodeURIComponent(deviceName));
      if (mime) xhr.setRequestHeader('Content-Type', mime);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) updateProgress(local, e.loaded / e.total); };
      const finish = (error, item) => {
        uploads.delete(local.id);
        const row = rows.get(local.id);
        if (row) row.remove();
        rows.delete(local.id);
        if (item && !items.has(item.id)) {
          items.set(item.id, item);
          renderItem(item);
        }
        renderList();
        if (error) showToast(`“${name}” wasn't sent: ${error}`, true);
        resolve(!error);
      };
      xhr.onload = () => {
        let body = {};
        try { body = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status === 201) finish(null, body);
        else if (xhr.status === 0 || xhr.status === 401 || xhr.status === 403 || xhr.responseURL.indexOf('/api/items') === -1) finish('your sign-in has expired. Reload the page.');
        else finish(body.error || `the server answered ${xhr.status}.`);
      };
      xhr.onerror = () => finish('could not reach the server.');
      xhr.send(body);
    });
  }

  async function removeItem(id) {
    try {
      await api(`/api/items/${id}`, { method: 'DELETE' });
      dropItem(id);
      renderList();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function tick() {
    const now = Date.now();
    for (const item of [...items.values()]) if (item.expiresAt <= now) dropItem(item.id);
    for (const item of [...items.values(), ...uploads.values()]) updateTimes(item);
    renderList();
  }

  // ---------- Screens: Send / Shared items (kept in the URL hash and localStorage across reloads) ----------
  const VIEWS = ['send', 'items'];
  function savedView() {
    const h = location.hash.slice(1);
    if (VIEWS.includes(h)) return h;
    const s = localStorage.getItem('ft-view');
    return VIEWS.includes(s) ? s : 'send';
  }
  function showView(view) {
    for (const v of VIEWS) {
      const on = v === view;
      $(`view-${v}`).hidden = !on;
      const tab = $(`tab-${v}`);
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
    }
    localStorage.setItem('ft-view', view);
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
    if (view === 'send') requestAnimationFrame(fitExpanded);
  }
  for (const v of VIEWS) {
    $(`tab-${v}`).addEventListener('click', () => { if (location.hash !== `#${v}`) location.hash = v; else showView(v); });
  }
  document.querySelector('.switch').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const next = savedView() === 'send' ? 'items' : 'send';
    location.hash = next;
    $(`tab-${next}`).focus();
  });
  window.addEventListener('hashchange', () => showView(savedView()));

  // ---------- Rendering ----------
  const contentUrl = (item) => `/api/items/${item.id}`;

  function renderList() {
    const list = $('list');
    const all = [...uploads.values(), ...items.values()].sort((a, b) => b.createdAt - a.createdAt);
    all.forEach((item, i) => {
      const row = rows.get(item.id) || renderItem(item);
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null);
    });
    $('empty').hidden = all.length > 0;
    $('clear-all').hidden = items.size === 0;
    $('count').textContent = items.size ? String(items.size) : '';
    $('tab-count').textContent = items.size ? String(items.size) : '';
  }

  function thumbFor(item) {
    if (item.kind === 'image' && !item.uploading && /^image\/(png|jpeg|gif|webp|avif|bmp)/.test(item.mime)) {
      return el('div', { class: 'thumb' }, el('img', { src: contentUrl(item), alt: item.name, loading: 'lazy', onclick: () => openLightbox(contentUrl(item), item.name) }));
    }
    if (item.kind === 'text') return el('div', { class: 'thumb text', 'aria-hidden': 'true' }, 'Aa');
    const ext = (item.name.includes('.') ? item.name.split('.').pop() : 'file').slice(0, 5);
    return el('div', { class: 'thumb', 'aria-hidden': 'true' }, ext);
  }

  function renderItem(item) {
    const old = rows.get(item.id);
    const li = el('li', { class: 'item' });
    const size = item.kind === 'text' && item.text != null ? `${item.text.length} characters` : formatSize(item.size);
    const meta = el('div', { class: 'meta' },
      el('span', {}, size),
      el('span', {}, `from ${item.origin}`),
      el('span', { class: 'when' }, ago(item.createdAt)));
    const body = el('div', { class: 'body' }, el('div', { class: 'name' }, item.name), meta);

    if (item.uploading) {
      body.append(el('div', { class: 'progress' }, el('i')), el('div', { class: 'meta progress-label' }, 'Uploading 0%'));
    } else {
      if (item.kind === 'text') {
        const pre = el('pre', { class: 'textbox' }, item.text != null ? item.text : 'Loading…');
        body.append(pre);
        if (item.text == null) loadText(item, pre);
      }
      const actions = el('div', { class: 'actions' });
      if (item.kind === 'text') {
        actions.append(el('button', { class: 'btn small', type: 'button', onclick: (e) => copyItemText(item, e.currentTarget) }, 'Copy'));
      }
      if (item.kind === 'image' && navigator.clipboard && window.ClipboardItem) {
        actions.append(el('button', { class: 'btn small', type: 'button', onclick: (e) => copyImage(item, e.currentTarget) }, 'Copy image'));
      }
      actions.append(el('a', { class: 'btn small', href: `${contentUrl(item)}?download=1`, download: item.name }, 'Download'));
      actions.append(el('button', { class: 'btn small ghost danger', type: 'button', onclick: () => removeItem(item.id) }, 'Delete'));
      body.append(actions);
    }
    li.append(thumbFor(item), body);
    if (old) old.replaceWith(li);
    rows.set(item.id, li);
    return li;
  }

  // Long texts aren't included in the list; fetch them when shown.
  async function loadText(item, pre) {
    try {
      const res = await fetch(contentUrl(item), { redirect: 'manual' });
      if (!res.ok) throw new Error();
      item.text = await res.text();
      pre.textContent = item.text;
    } catch {
      pre.textContent = 'Could not load this text. Use Download instead.';
    }
  }

  async function copyItemText(item, button) {
    if (item.text == null) return flash(button, 'Still loading');
    copyText(item.text, button);
  }

  function updateProgress(item, fraction) {
    const row = rows.get(item.id);
    if (!row) return;
    const bar = row.querySelector('.progress i');
    if (bar) bar.style.width = `${Math.round(fraction * 100)}%`;
    const text = row.querySelector('.progress-label');
    if (text) text.textContent = fraction >= 1 ? 'Saving…' : `Uploading ${Math.round(fraction * 100)}%`;
  }

  function updateTimes(item) {
    const row = rows.get(item.id);
    const when = row && row.querySelector('.when');
    if (when) when.textContent = ago(item.createdAt);
  }

  async function writeClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // navigator.clipboard is missing on plain-http pages; fall back to execCommand.
      const ta = el('textarea', { value: text });
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  }

  async function copyText(text, button) {
    flash(button, (await writeClipboard(text)) ? 'Copied' : 'Copy failed');
  }

  async function copyImage(item, button) {
    try {
      const url = `/api/items/${item.id}`;
      let blob = await (await fetch(url)).blob();
      if (blob.type !== 'image/png') blob = await toPng(url);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      flash(button, 'Copied');
    } catch {
      flash(button, 'Copy failed');
    }
  }

  function toPng(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob((b) => (b ? resolve(b) : reject(new Error('png failed'))), 'image/png');
      };
      img.onerror = reject;
      img.src = url;
    });
  }

  function flash(button, text) {
    const orig = button.textContent;
    button.textContent = text;
    setTimeout(() => { button.textContent = orig; }, 1500);
  }

  function openLightbox(url, alt) {
    const box = el('div', { class: 'lightbox', role: 'dialog', 'aria-label': alt, onclick: () => box.remove() }, el('img', { src: url, alt }));
    const onKey = (e) => { if (e.key === 'Escape') { box.remove(); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);
    document.body.append(box);
  }

  // ---------- Send screen: text + staged files, one Send button ----------
  const staged = []; // { file, name, url }
  const textInput = $('text-input');
  let sentTimer = null;

  // Which panel is large: 'none' (both small), 'text' or 'files'. The other one shrinks to a compact button.
  function setMode(mode) {
    $('send-grid').dataset.mode = mode;
    $('field-text').classList.toggle('min', mode === 'files');
    $('field-files').classList.toggle('min', mode === 'text');
    requestAnimationFrame(fitExpanded);
  }

  // Size the expanded panel so the Send button and its hint stay inside the window.
  const FIT_MIN = 220, FIT_MAX = 720, FIT_MARGIN = 20;
  function fitExpanded() {
    const mode = $('send-grid').dataset.mode;
    if (mode === 'none' || $('view-send').hidden) return;
    const form = $('send-form');
    const big = mode === 'text' ? textInput : $('dropzone');
    const rect = form.getBoundingClientRect();
    const rest = rect.height - big.getBoundingClientRect().height; // labels, bar, Send row, hint
    const avail = innerHeight - (rect.top + scrollY) - rest - FIT_MARGIN;
    form.style.setProperty('--big', `${Math.round(Math.max(FIT_MIN, Math.min(FIT_MAX, avail)))}px`);
  }
  window.addEventListener('resize', () => requestAnimationFrame(fitExpanded));
  function updateMinis() {
    const text = textInput.value.trim();
    $('mini-text-sub').textContent = text
      ? `Text, ${text.length} character${text.length === 1 ? '' : 's'}: “${text.replace(/\s+/g, ' ').slice(0, 120)}”`
      : 'Add text';
    const n = staged.length;
    $('mini-files-sub').textContent = n ? `Files, ${n} ready: ${staged.map((s) => s.name).join(', ')}` : 'Add files';
  }
  $('mini-text').addEventListener('click', () => { setMode('text'); textInput.focus(); });
  $('mini-files').addEventListener('click', () => { setMode('files'); $('dropzone').focus(); });

  function goToSend() {
    if (location.hash !== '#send') location.hash = 'send';
  }

  function stageFiles(files, pasted = false) {
    for (const f of files) {
      let name = f.name || 'file';
      if (pasted && /^image\.\w+$/i.test(name)) name = `pasted-${stamp()}.${name.split('.').pop()}`;
      staged.push({ file: f, name, url: f.type.startsWith('image/') ? URL.createObjectURL(f) : null });
    }
    if (files.length) {
      goToSend();
      setMode('files');
    }
    renderStaged();
    updateSend();
  }

  function unstage(index) {
    const [s] = staged.splice(index, 1);
    if (s && s.url) URL.revokeObjectURL(s.url);
    if (!staged.length) setMode(textInput.value.trim() ? 'text' : 'none');
    renderStaged();
    updateSend();
  }

  function stageText(text) {
    const cur = textInput.value;
    textInput.value = cur && !cur.endsWith('\n') ? `${cur}\n${text}` : cur + text;
    goToSend();
    setMode('text');
    textInput.focus();
    updateSend();
  }

  function renderStaged() {
    const ul = $('staged');
    ul.replaceChildren(...staged.map((s, i) => {
      const ext = (s.name.includes('.') ? s.name.split('.').pop() : 'file').slice(0, 4);
      const thumb = s.url ? el('img', { src: s.url, alt: '' }) : el('span', {}, ext);
      return el('li', { class: 'chip' },
        el('div', { class: 'chip-thumb', 'aria-hidden': 'true' }, thumb),
        el('div', { class: 'chip-text' }, el('span', { class: 'chip-name' }, s.name), el('span', { class: 'chip-size' }, formatSize(s.file.size))),
        el('button', { class: 'chip-x', type: 'button', 'aria-label': `Remove ${s.name}`, onclick: () => unstage(i) }, '×'));
    }));
    $('dropzone').classList.toggle('has-files', staged.length > 0);
    $('choose-label').textContent = staged.length ? 'Add more files' : 'Choose files';
  }

  function describe(hasText, n) {
    const parts = [];
    if (hasText) parts.push('text');
    if (n) parts.push(`${n} file${n === 1 ? '' : 's'}`);
    return parts.join(' + ');
  }

  function updateSend() {
    updateMinis();
    if (sentTimer) return; // keep the "Sent" state visible until it finishes
    const hasText = textInput.value.trim().length > 0;
    const what = describe(hasText, staged.length);
    $('send-btn').disabled = !what;
    $('send-label').textContent = what ? `Send ${what}` : 'Send';
  }

  function sendAll() {
    const text = textInput.value;
    const hasText = text.trim().length > 0;
    const files = staged.splice(0);
    if (!hasText && !files.length) return;
    const tooBig = files.filter((s) => s.file.size > maxUpload);
    if (tooBig.length) {
      staged.push(...files);
      showToast(`${tooBig.map((s) => s.name).join(', ')} is over the ${formatSize(maxUpload)} limit.`, true);
      return;
    }
    if (hasText) {
      const first = text.trim().split('\n')[0].slice(0, 60) || 'Text';
      upload('text', first, new Blob([text], { type: 'text/plain;charset=utf-8' }), 'text/plain;charset=utf-8');
    }
    for (const s of files) {
      const kind = s.file.type.startsWith('image/') ? 'image' : 'file';
      upload(kind, s.name, s.file, s.file.type || 'application/octet-stream');
      if (s.url) URL.revokeObjectURL(s.url);
    }
    textInput.value = '';
    renderStaged();
    updateMinis();
    setMode('none');
    celebrate(describe(hasText, files.length));
  }

  // Confirmation: button flips to a check, a token flies to the Shared items tab, a toast confirms.
  function celebrate(what) {
    const btn = $('send-btn');
    const label = what.charAt(0).toUpperCase() + what.slice(1);
    btn.classList.add('sent');
    btn.disabled = true;
    $('send-label').textContent = 'Sent';
    clearTimeout(sentTimer);
    sentTimer = setTimeout(() => {
      sentTimer = null;
      btn.classList.remove('sent');
      updateSend();
    }, 1600);

    showToast(`${label} sent. It shows up on your other devices once uploaded.`);

    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const from = btn.getBoundingClientRect();
    const to = $('tab-items').getBoundingClientRect();
    const token = el('div', { class: 'fly-token', 'aria-hidden': 'true' });
    document.body.append(token);
    const x0 = from.left + from.width / 2 - 14, y0 = from.top + from.height / 2 - 14;
    const x1 = to.left + to.width - 30, y1 = to.top + to.height / 2 - 14;
    token.animate([
      { transform: `translate(${x0}px, ${y0}px) scale(1)`, opacity: 1 },
      { transform: `translate(${(x0 + x1) / 2}px, ${Math.min(y0, y1) - 80}px) scale(1.15)`, opacity: 1, offset: 0.5 },
      { transform: `translate(${x1}px, ${y1}px) scale(.4)`, opacity: 0.2 },
    ], { duration: 700, easing: 'cubic-bezier(.5,0,.4,1)' }).finished.then(() => {
      token.remove();
      $('tab-count').animate([{ transform: 'scale(1)' }, { transform: 'scale(1.6)' }, { transform: 'scale(1)' }], { duration: 400, easing: 'ease-out' });
    });
  }

  let toastTimer;
  function showToast(msg, isError = false) {
    const t = $('toast');
    t.classList.toggle('error', isError);
    $('toast-text').textContent = msg;
    t.hidden = false;
    t.classList.remove('show');
    void t.offsetWidth; // restart the entrance animation
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 3500);
  }

  // ---------- Input: paste, drop, pick, type ----------
  document.addEventListener('paste', (e) => {
    if ($('app').hidden || !e.clipboardData) return;
    const files = [...e.clipboardData.files];
    if (files.length) {
      e.preventDefault();
      stageFiles(files, true);
      return;
    }
    const t = e.target;
    if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) return; // normal paste into fields
    const text = e.clipboardData.getData('text/plain');
    if (text) {
      e.preventDefault();
      stageText(text);
    }
  });

  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if ($('app').hidden || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    $('drag-overlay').hidden = false;
    $('dropzone').classList.add('over');
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) endDrag();
  });
  window.addEventListener('drop', (e) => {
    if ($('app').hidden) return;
    e.preventDefault();
    endDrag();
    if (e.dataTransfer.files.length) stageFiles([...e.dataTransfer.files]);
    else {
      const text = e.dataTransfer.getData('text/plain');
      if (text) stageText(text);
    }
  });
  function endDrag() {
    dragDepth = 0;
    $('drag-overlay').hidden = true;
    $('dropzone').classList.remove('over');
  }

  $('file-input').addEventListener('change', (e) => {
    stageFiles([...e.target.files]);
    e.target.value = '';
  });
  $('dropzone').addEventListener('keydown', (e) => {
    if (e.target !== e.currentTarget) return; // keys on the remove buttons inside
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file-input').click(); }
  });

  $('send-form').addEventListener('submit', (e) => {
    e.preventDefault();
    sendAll();
  });
  textInput.addEventListener('input', () => {
    // Typing expands the text box; clearing it while focused keeps it open so it doesn't jump mid-edit.
    if (textInput.value.trim()) setMode('text');
    updateSend();
  });
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !$('send-btn').disabled) $('send-form').requestSubmit();
  });

  $('clear-all').addEventListener('click', async () => {
    if (!confirm(`Delete all ${items.size} items for everyone?`)) return;
    try {
      await api('/api/items', { method: 'DELETE' });
      for (const id of [...items.keys()]) dropItem(id);
      renderList();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('device-name').addEventListener('change', (e) => {
    const name = e.target.value.trim().slice(0, 40) || defaultName();
    deviceName = name;
    e.target.value = name;
    localStorage.setItem('ft-name', name);
  });

  // Closing the page would cancel uploads still in progress.
  window.addEventListener('beforeunload', (e) => {
    if (uploads.size) e.preventDefault();
  });

  boot();
}
