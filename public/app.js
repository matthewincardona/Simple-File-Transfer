'use strict';
{
  // ---------- Constants and state ----------
  const TTL = 24 * 3600 * 1000;
  const HIGH_WATER = 4 * 1024 * 1024; // pause sending when this much is buffered
  const LOW_WATER = 1024 * 1024;      // resume when buffer drains below this
  const KINDS = new Set(['text', 'image', 'file']);

  const $ = (id) => document.getElementById(id);
  const items = new Map();      // id -> item
  const deleted = new Map();    // id -> expiresAt (tombstones so deleted items are not re-synced)
  const knownPeers = new Map(); // peerId -> name (everyone the server says is online)
  const peers = new Map();      // peerId -> { pc, dc, state, queue, pumping, incoming, pendingCandidates }
  const rows = new Map();       // item id -> <li>
  let myId = null;
  let iceServers = [];
  let socket = null;
  let deviceName = localStorage.getItem('ft-name') || defaultName();

  function defaultName() {
    const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || 'Device';
    const base = /^win/i.test(p) ? 'Windows' : /^mac/i.test(p) ? 'Mac' : /linux/i.test(p) ? 'Linux' : p;
    return `${base} ${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  }

  // crypto.randomUUID needs a secure context; plain http on a LAN is not one.
  function uid() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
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

  // ---------- Sessions: start a new one or join an existing one ----------
  let sessionPassphrase = '';

  async function boot() {
    let res;
    try { res = await fetch('/api/me', { cache: 'no-store' }); } catch { res = null; }
    if (res && res.ok) {
      const me = await res.json();
      iceServers = me.iceServers || [];
      sessionPassphrase = me.passphrase || '';
      showApp();
    } else {
      $('app').hidden = true;
      $('login').hidden = false;
      setStep('choose');
    }
  }

  function setStep(step) {
    $('login').dataset.step = step;
    $('step-choose').hidden = step !== 'choose';
    $('join-form').hidden = step !== 'join';
    $('new-error').textContent = '';
    $('join-error').textContent = '';
    if (step === 'join') $('join-pass').focus();
    if (step === 'choose') $('choose-new').focus();
  }

  // One click: get a passphrase, start the session, open the app, then show the passphrase.
  async function startNewSession() {
    const btn = $('choose-new');
    btn.disabled = true;
    $('choose-join').disabled = true;
    $('choose-new-title').textContent = 'Starting…';
    $('new-error').textContent = '';
    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      const res = await fetch('/api/passphrase', { cache: 'no-store' }).catch(() => null);
      if (!res || !res.ok) {
        $('new-error').textContent = 'Could not reach the server. Try again.';
        break;
      }
      ok = await enterSession('create', (await res.json()).passphrase, $('new-error'));
    }
    if (ok) {
      await boot();
      showPassPopup(sessionPassphrase);
    }
    btn.disabled = false;
    $('choose-join').disabled = false;
    $('choose-new-title').textContent = 'Start a new session';
  }

  // ---------- Passphrase popup with a countdown bar ----------
  const POPUP_MS = 8000;
  function showPassPopup(passphrase) {
    const pop = $('pass-pop');
    $('pass-pop-words').textContent = passphrase;
    const bar = $('pass-timer-bar');
    bar.style.animationDuration = `${POPUP_MS}ms`;
    bar.classList.remove('run');
    pop.hidden = false;
    void bar.offsetWidth; // restart the countdown animation
    bar.classList.add('run');
    $('pass-pop-close').focus();
  }
  function hidePassPopup() {
    $('pass-pop').hidden = true;
    $('pass-timer-bar').classList.remove('run');
  }
  $('pass-timer-bar').addEventListener('animationend', hidePassPopup);
  $('pass-pop-close').addEventListener('click', hidePassPopup);
  $('pass-pop').addEventListener('click', (e) => { if (e.target === e.currentTarget) hidePassPopup(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('pass-pop').hidden) hidePassPopup(); });

  async function enterSession(mode, passphrase, errorEl) {
    errorEl.textContent = '';
    const res = await fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, passphrase }),
    }).catch(() => null);
    if (res && res.ok) return true;
    const body = res ? await res.json().catch(() => ({})) : {};
    errorEl.textContent = body.error || 'Could not reach the server. Try again.';
    return false;
  }

  $('choose-new').addEventListener('click', startNewSession);
  $('choose-join').addEventListener('click', () => setStep('join'));
  for (const b of document.querySelectorAll('[data-back]')) b.addEventListener('click', () => setStep('choose'));

  $('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.submitter;
    btn.disabled = true;
    if (await enterSession('join', $('join-pass').value, $('join-error'))) {
      $('join-pass').value = '';
      boot();
    }
    btn.disabled = false;
  });

  $('copy-pass').addEventListener('click', async () => {
    showToast((await writeClipboard(sessionPassphrase)) ? 'Passphrase copied' : 'Could not copy. Select the words instead.');
  });

  $('logout').addEventListener('click', async () => {
    if (items.size && !confirm('Leaving clears the items held in this tab. Continue?')) return;
    leaving = true;
    if (socket) socket.close();
    if (transport === 'http' && httpId) {
      await fetch('/api/poll/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: httpId, msg: { type: 'leave' } }) }).catch(() => {});
    }
    sessionStorage.removeItem('ft-transport');
    await fetch('/api/leave', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  let started = false;
  function showApp() {
    $('login').hidden = true;
    $('app').hidden = false;
    $('device-name').value = deviceName;
    $('session-pass').textContent = sessionPassphrase;
    showView(savedView());
    connect();
    if (!started) {
      started = true;
      setInterval(tick, 15000);
    }
    renderPeers();
    renderList();
  }

  // ---------- Signaling: a connection to the session on the server ----------
  // A WebSocket normally. Some company networks open the WebSocket but hold back its messages, or
  // block it outright; then the page switches to HTTP long-polling, which those networks pass.
  let retryDelay = 1000;
  let pingTimer = null;
  let leaving = false;
  let transport = sessionStorage.getItem('ft-transport') === 'http' ? 'http' : 'ws';
  let wsFailures = 0; // WebSockets in a row that closed without ever working

  function connect() {
    if (transport === 'http') return connectHttp();
    if (socket) { socket.onclose = null; socket.close(); }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/ws?name=${encodeURIComponent(deviceName)}`);
    socket = ws;

    let welcomed = false;
    let welcomeTimer = null;

    ws.onopen = () => {
      clearInterval(pingTimer);
      pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('ping'); }, 30000);
      // The server greets every connection at once. Silence means something in between is
      // holding back WebSocket messages: switch to HTTP.
      welcomeTimer = setTimeout(() => {
        if (welcomed || socket !== ws) return;
        console.warn('No messages over the WebSocket; switching to HTTP');
        useHttp();
      }, WELCOME_TIMEOUT_MS);
    };

    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.type === 'welcome') {
        welcomed = true;
        wsFailures = 0;
        retryDelay = 1000;
        clearTimeout(welcomeTimer);
      }
      onServerMessage(msg);
    };

    ws.onclose = async () => {
      clearInterval(pingTimer);
      clearTimeout(welcomeTimer);
      if (socket !== ws || leaving) return;
      if (!welcomed && ++wsFailures >= 2) {
        console.warn('WebSocket keeps failing; switching to HTTP');
        useHttp();
        return;
      }
      // Session gone or signed out: back to the start screen. Otherwise retry with backoff.
      if (await signedOut()) return;
      setStatus('Lost the server connection. Reconnecting…');
      setTimeout(() => { if (socket === ws) connect(); }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30000);
    };
  }

  async function signedOut() {
    const res = await fetch('/api/me', { cache: 'no-store' }).catch(() => null);
    if (res && res.status === 401) {
      boot();
      return true;
    }
    return false;
  }

  function useHttp() {
    transport = 'http';
    sessionStorage.setItem('ft-transport', 'http'); // stay on HTTP after a reload of this tab
    if (socket) { socket.onclose = null; socket.close(); socket = null; }
    clearInterval(pingTimer);
    connectHttp();
  }

  // ---------- HTTP long-polling ----------
  let httpId = null;
  let httpRun = 0;
  let outbound = Promise.resolve();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  async function connectHttp() {
    const run = ++httpRun;
    httpId = null;
    let delay = 1000;
    while (run === httpRun && !leaving) {
      const res = await fetch('/api/poll/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: deviceName }),
      }).catch(() => null);
      if (res && res.status === 401) { boot(); return; }
      if (res && res.ok) { httpId = (await res.json()).id; break; }
      setStatus('Lost the server connection. Reconnecting…');
      await wait(delay);
      delay = Math.min(delay * 2, 30000);
    }
    delay = 1000;
    while (run === httpRun && !leaving && httpId) {
      const res = await fetch(`/api/poll?id=${encodeURIComponent(httpId)}`, { cache: 'no-store' }).catch(() => null);
      if (run !== httpRun || leaving) return;
      if (res && res.ok) {
        delay = 1000;
        const { messages } = await res.json().catch(() => ({ messages: [] }));
        for (const msg of messages || []) onServerMessage(msg);
        continue;
      }
      if (res && res.status === 401) { boot(); return; }
      if (res && res.status === 410) { connectHttp(); return; } // the server forgot this device: join again
      setStatus('Lost the server connection. Reconnecting…');
      await wait(delay);
      delay = Math.min(delay * 2, 30000);
    }
  }

  // Sent one at a time, in order: a peer must get an offer before its connection details.
  function sendHttp(msg) {
    const id = httpId;
    if (!id) return;
    outbound = outbound.then(() => fetch('/api/poll/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, msg }),
    })).catch(() => {});
  }

  // Leaving the page: tell the server now rather than waiting for the poll to time out.
  addEventListener('pagehide', () => {
    if (transport === 'http' && httpId) {
      navigator.sendBeacon('/api/poll/send', new Blob([JSON.stringify({ id: httpId, msg: { type: 'leave' } })], { type: 'application/json' }));
    }
  });

  // ---------- Messages from the server, whichever way they arrive ----------
  function onServerMessage(msg) {
    if (msg.type === 'welcome') {
      clearNotice('no-messages');
      for (const pid of [...peers.keys()]) closePeer(pid);
      knownPeers.clear();
      failures.clear();
      myId = msg.id;
      for (const p of msg.peers) knownPeers.set(p.id, p.name);
      renderPeers(); // show the devices before trying to connect, so a failure can't hide them
      // The newcomer starts the connection to everyone already online.
      for (const p of msg.peers) {
        watchPeer(p.id);
        createPeer(p.id, true);
      }
    } else if (msg.type === 'peer-joined') {
      knownPeers.set(msg.id, msg.name);
      watchPeer(msg.id);
      renderPeers();
    } else if (msg.type === 'peer-left') {
      knownPeers.delete(msg.id);
      failures.delete(msg.id);
      closePeer(msg.id);
      refreshNotice();
      renderPeers();
    } else if (msg.type === 'peer-renamed') {
      if (knownPeers.has(msg.id)) knownPeers.set(msg.id, msg.name);
      renderPeers();
    } else if (msg.type === 'signal') {
      inbound = inbound.then(() => handleSignal(msg.from, msg.data)).catch((err) => console.warn('signal error', err));
    }
  }

  function sendSocket(msg) {
    if (transport === 'http') sendHttp(msg);
    else if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  }

  // Incoming signals are processed in order; the socket keeps outgoing ones in order.
  let inbound = Promise.resolve();
  function signal(to, data) {
    sendSocket({ type: 'signal', to, data });
  }

  // ---------- Connection problems: explained on screen ----------
  const WELCOME_TIMEOUT_MS = 10000;
  const CONNECT_TIMEOUT_MS = 25000;
  const failures = new Map(); // peerId -> reason ('no-webrtc-here' | 'no-webrtc-there' | 'blocked')
  const notices = new Map();  // key -> message; the newest is shown
  const watchTimers = new Map();

  function setNotice(key, msg) {
    notices.delete(key);
    notices.set(key, msg);
    showNotice();
  }
  function clearNotice(key) {
    notices.delete(key);
    showNotice();
  }
  function showNotice() {
    const n = $('notice');
    const msgs = [...notices.values()];
    n.textContent = msgs.length ? msgs[msgs.length - 1] : '';
    n.hidden = msgs.length === 0;
  }

  function failureMessage(reason, name) {
    if (reason === 'no-webrtc-here') return 'This browser has direct connections (WebRTC) turned off, so it can\'t send or receive. This is usually a company policy. Try another browser on this machine.';
    if (reason === 'no-webrtc-there') return `${name} has direct connections (WebRTC) turned off in its browser, so it can't connect. This is usually a company policy. Try another browser on that machine.`;
    return `Couldn't connect directly to ${name}. One of the networks is blocking peer-to-peer traffic, so the server needs a TURN relay (see the README).`;
  }

  function failPeer(id, reason) {
    if (!knownPeers.has(id)) return;
    failures.set(id, reason);
    refreshNotice();
    renderPeers();
  }

  // Show one notice for current connection failures (the most important reason first).
  function refreshNotice() {
    const order = ['no-webrtc-here', 'no-webrtc-there', 'blocked'];
    const worst = [...failures.entries()].filter(([id]) => knownPeers.has(id))
      .sort((a, b) => order.indexOf(a[1]) - order.indexOf(b[1]))[0];
    if (worst) setNotice('peers', failureMessage(worst[1], knownPeers.get(worst[0])));
    else clearNotice('peers');
  }

  // If a device hasn't connected after a while, say why instead of showing "Connecting" forever.
  function watchPeer(id) {
    clearTimeout(watchTimers.get(id));
    watchTimers.set(id, setTimeout(() => {
      watchTimers.delete(id);
      const p = peers.get(id);
      if (knownPeers.has(id) && !failures.has(id) && !(p && p.state === 'connected')) failPeer(id, 'blocked');
    }, CONNECT_TIMEOUT_MS));
  }

  function peerConnected(id) {
    clearTimeout(watchTimers.get(id));
    watchTimers.delete(id);
    if (failures.delete(id)) refreshNotice();
  }

  // ---------- WebRTC peers ----------
  function createPeer(id, initiator) {
    closePeer(id);
    let pc;
    try {
      if (typeof RTCPeerConnection !== 'function') throw new Error('RTCPeerConnection is not available');
      pc = new RTCPeerConnection({ iceServers });
    } catch (err) {
      console.warn('WebRTC unavailable', err);
      failPeer(id, 'no-webrtc-here');
      signal(id, { error: 'no-webrtc' }); // let the other device explain it too
      return null;
    }
    const peer = { id, pc, dc: null, state: 'connecting', queue: [], pumping: false, incoming: null, pendingCandidates: [] };
    peers.set(id, peer);

    pc.onicecandidate = (e) => { if (e.candidate) signal(id, { candidate: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'failed') {
        peer.state = 'failed';
        failPeer(id, 'blocked');
      } else if (s === 'disconnected') peer.state = 'connecting';
      renderPeers();
    };

    if (initiator) {
      setupChannel(peer, pc.createDataChannel('drop', { ordered: true }));
      (async () => {
        await pc.setLocalDescription(await pc.createOffer());
        signal(id, { sdp: pc.localDescription.toJSON() });
      })().catch((err) => console.warn('offer failed', err));
    } else {
      pc.ondatachannel = (e) => setupChannel(peer, e.channel);
    }
    return peer;
  }

  async function handleSignal(from, data) {
    if (data.error === 'no-webrtc') {
      failPeer(from, 'no-webrtc-there');
      return;
    }
    let peer = peers.get(from);
    if (data.sdp) {
      if (data.sdp.type === 'offer') peer = createPeer(from, false);
      if (!peer) return;
      await peer.pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === 'offer') {
        await peer.pc.setLocalDescription(await peer.pc.createAnswer());
        signal(from, { sdp: peer.pc.localDescription.toJSON() });
      }
      for (const c of peer.pendingCandidates.splice(0)) await peer.pc.addIceCandidate(c).catch(() => {});
    } else if (data.candidate && peer) {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate).catch(() => {});
      else peer.pendingCandidates.push(data.candidate);
    }
  }

  function closePeer(id) {
    const peer = peers.get(id);
    if (!peer) return;
    peers.delete(id);
    abortIncoming(peer);
    try { if (peer.dc) peer.dc.close(); } catch {}
    try { peer.pc.close(); } catch {}
  }

  function setupChannel(peer, dc) {
    peer.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.onopen = () => {
      peer.state = 'connected';
      peerConnected(peer.id);
      renderPeers();
      // Tell the peer what we hold so it can send what we are missing.
      const ids = [...items.values()].filter((i) => i.complete).map((i) => i.id);
      dc.send(JSON.stringify({ t: 'have', ids, deleted: [...deleted.keys()] }));
    };
    dc.onclose = () => {
      if (peers.get(peer.id) === peer) peer.state = 'closed';
      abortIncoming(peer);
      renderPeers();
    };
    dc.onmessage = (e) => onMessage(peer, e.data);
    if (dc.readyState === 'open') dc.onopen();
  }

  // ---------- Wire protocol ----------
  // {t:'have', ids, deleted}  sync on connect
  // {t:'meta', item}          start of an item, followed by binary chunks
  // {t:'end', id, aborted?}   end of an item
  // {t:'delete', id}          item deleted by a user

  function sanitizeMeta(m) {
    if (!m || typeof m.id !== 'string' || !/^[0-9a-f]{32}$/.test(m.id) || !KINDS.has(m.kind)) return null;
    const now = Date.now();
    const createdAt = Math.min(Number(m.createdAt) || now, now);
    const expiresAt = Math.min(Number(m.expiresAt) || 0, createdAt + TTL, now + TTL);
    return {
      id: m.id,
      kind: m.kind,
      name: String(m.name || 'Untitled').slice(0, 255),
      mime: String(m.mime || '').slice(0, 100),
      size: Math.max(0, Number(m.size) || 0),
      origin: String(m.origin || 'Unknown device').slice(0, 40),
      createdAt,
      expiresAt,
    };
  }

  function onMessage(peer, data) {
    if (typeof data !== 'string') {
      const inc = peer.incoming;
      if (!inc || inc.skip) return;
      inc.chunks.push(data);
      inc.received += data.byteLength;
      updateProgress(inc.item, inc.item.size ? inc.received / inc.item.size : 1, 'Receiving');
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    if (msg.t === 'have') {
      for (const id of msg.deleted || []) removeItem(id, false);
      const theirs = new Set(msg.ids || []);
      for (const item of items.values()) if (item.complete && !theirs.has(item.id)) enqueue(peer, item);
    } else if (msg.t === 'meta') {
      const m = sanitizeMeta(msg.item);
      if (!m || items.has(m.id) || deleted.has(m.id) || m.expiresAt <= Date.now()) {
        peer.incoming = { skip: true };
        return;
      }
      const item = { ...m, complete: false };
      items.set(item.id, item);
      peer.incoming = { item, chunks: [], received: 0 };
      renderItem(item);
      renderList();
    } else if (msg.t === 'end') {
      const inc = peer.incoming;
      peer.incoming = null;
      if (!inc || inc.skip) return;
      const item = inc.item;
      if (msg.aborted || !items.has(item.id)) { dropLocal(item.id); return; }
      item.blob = new Blob(inc.chunks, { type: item.mime || 'application/octet-stream' });
      const finish = () => {
        item.complete = true;
        renderItem(item);
        setStatus(`Received “${item.name}” from ${item.origin}`);
      };
      if (item.kind === 'text') {
        item.blob.text().then((t) => { item.text = t; finish(); });
      } else {
        item.url = URL.createObjectURL(item.blob);
        finish();
      }
    } else if (msg.t === 'delete' && typeof msg.id === 'string') {
      removeItem(msg.id, false);
    }
  }

  function abortIncoming(peer) {
    const inc = peer.incoming;
    peer.incoming = null;
    if (inc && inc.item && !inc.item.complete) dropLocal(inc.item.id);
  }

  function enqueue(peer, item) {
    if (item.expiresAt <= Date.now() || peer.queue.includes(item)) return;
    peer.queue.push(item);
    pump(peer);
  }

  async function pump(peer) {
    if (peer.pumping) return;
    peer.pumping = true;
    try {
      while (peer.queue.length && peer.dc && peer.dc.readyState === 'open') {
        const item = peer.queue.shift();
        if (items.has(item.id)) await sendItem(peer, item);
      }
    } catch (err) {
      console.warn('send interrupted', err);
    } finally {
      peer.pumping = false;
    }
  }

  function waitDrain(dc) {
    if (dc.bufferedAmount <= HIGH_WATER) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const fail = () => { cleanup(); reject(new Error('channel closed')); };
      const cleanup = () => { dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', fail); };
      dc.addEventListener('bufferedamountlow', done);
      dc.addEventListener('close', fail);
    });
  }

  async function sendItem(peer, item) {
    const dc = peer.dc;
    const max = peer.pc.sctp && peer.pc.sctp.maxMessageSize;
    const chunk = max > 0 ? Math.min(64 * 1024, max) : 16 * 1024;
    const { id, kind, name, mime, size, origin, createdAt, expiresAt } = item;
    dc.send(JSON.stringify({ t: 'meta', item: { id, kind, name, mime, size, origin, createdAt, expiresAt } }));
    const who = knownPeers.get(peer.id) || 'device';
    let offset = 0;
    while (offset < item.blob.size) {
      await waitDrain(dc);
      if (!items.has(id)) { dc.send(JSON.stringify({ t: 'end', id, aborted: true })); return; }
      const buf = await item.blob.slice(offset, offset + chunk).arrayBuffer();
      dc.send(buf);
      offset += buf.byteLength;
      updateProgress(item, offset / item.blob.size, `Sending to ${who}`);
    }
    dc.send(JSON.stringify({ t: 'end', id }));
    updateProgress(item, 1, `Sent to ${who}`);
  }

  // ---------- Items ----------
  function addLocal(partial) {
    const now = Date.now();
    const item = { id: uid(), createdAt: now, expiresAt: now + TTL, origin: deviceName, complete: true, ...partial };
    if (item.kind !== 'text') item.url = URL.createObjectURL(item.blob);
    items.set(item.id, item);
    renderItem(item);
    renderList();
    const open = [...peers.values()].filter((p) => p.dc && p.dc.readyState === 'open');
    for (const p of open) enqueue(p, item);
    return open.length;
  }

  function addText(text) {
    if (!text.trim()) return;
    const first = text.trim().split('\n')[0].slice(0, 60);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    return addLocal({ kind: 'text', name: first || 'Text', mime: 'text/plain', size: blob.size, text, blob });
  }

  function addFile(file, name) {
    const kind = file.type.startsWith('image/') ? 'image' : 'file';
    return addLocal({ kind, name, mime: file.type, size: file.size, blob: file });
  }

  // Remove without a tombstone (expired, or an aborted transfer).
  function dropLocal(id) {
    const item = items.get(id);
    if (item && item.url) URL.revokeObjectURL(item.url);
    items.delete(id);
    const row = rows.get(id);
    if (row) row.remove();
    rows.delete(id);
    for (const p of peers.values()) p.queue = p.queue.filter((i) => i.id !== id);
    renderList();
  }

  function removeItem(id, broadcast) {
    const item = items.get(id);
    deleted.set(id, item ? item.expiresAt : Date.now() + TTL);
    if (item) dropLocal(id);
    if (broadcast) {
      for (const p of peers.values()) {
        if (p.dc && p.dc.readyState === 'open') p.dc.send(JSON.stringify({ t: 'delete', id }));
      }
    }
  }

  function tick() {
    const now = Date.now();
    for (const item of [...items.values()]) if (item.expiresAt <= now) dropLocal(item.id);
    for (const [id, exp] of deleted) if (exp <= now) deleted.delete(id);
    for (const item of items.values()) if (item.complete) updateTimes(item);
  }

  // ---------- Rendering ----------
  function renderPeers() {
    const ul = $('peers');
    ul.replaceChildren();
    if (!knownPeers.size) {
      ul.append(el('li', { class: 'peer none' }, 'No other devices online'));
      return;
    }
    for (const [id, name] of knownPeers) {
      const p = peers.get(id);
      let state = p ? p.state : 'connecting';
      if (state !== 'connected' && failures.has(id)) state = 'failed';
      const label = { connected: 'Connected', failed: 'Can\'t connect', closed: 'Disconnected', connecting: 'Connecting…' }[state];
      ul.append(el('li', { class: `peer ${state}`, title: label }, name, el('span', { class: 'peer-state' }, label)));
    }
  }

  function renderList() {
    const list = $('list');
    const sorted = [...items.values()].sort((a, b) => b.createdAt - a.createdAt);
    sorted.forEach((item, i) => {
      const row = rows.get(item.id) || renderItem(item);
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null);
    });
    $('empty').hidden = items.size > 0;
    $('clear-all').hidden = items.size === 0;
    $('count').textContent = items.size ? String(items.size) : '';
    $('tab-count').textContent = items.size ? String(items.size) : '';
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

  function thumbFor(item) {
    if (item.kind === 'image' && item.url) {
      return el('div', { class: 'thumb' }, el('img', { src: item.url, alt: item.name, onclick: () => openLightbox(item.url, item.name) }));
    }
    if (item.kind === 'text') return el('div', { class: 'thumb text', 'aria-hidden': 'true' }, 'Aa');
    const ext = (item.name.includes('.') ? item.name.split('.').pop() : 'file').slice(0, 5);
    return el('div', { class: 'thumb', 'aria-hidden': 'true' }, ext);
  }

  function renderItem(item) {
    const old = rows.get(item.id);
    const li = el('li', { class: 'item' });
    const meta = el('div', { class: 'meta' },
      el('span', {}, item.kind === 'text' ? `${item.text ? item.text.length : 0} characters` : formatSize(item.size)),
      el('span', {}, `from ${item.origin}`),
      el('span', { class: 'when' }, ago(item.createdAt)));
    const body = el('div', { class: 'body' }, el('div', { class: 'name' }, item.name), meta);

    if (!item.complete) {
      body.append(el('div', { class: 'progress' }, el('i')), el('div', { class: 'meta progress-label' }, 'Receiving…'));
    } else {
      if (item.kind === 'text') body.append(el('pre', { class: 'textbox' }, item.text));
      body.append(el('div', { class: 'meta progress-label' }));
      const actions = el('div', { class: 'actions' });
      if (item.kind === 'text') {
        actions.append(el('button', { class: 'btn small', type: 'button', onclick: (e) => copyText(item.text, e.currentTarget) }, 'Copy'));
      }
      if (item.kind === 'image' && navigator.clipboard && window.ClipboardItem) {
        actions.append(el('button', { class: 'btn small', type: 'button', onclick: (e) => copyImage(item, e.currentTarget) }, 'Copy image'));
      }
      if (item.kind !== 'text') {
        actions.append(el('a', { class: 'btn small', href: item.url, download: item.name }, 'Download'));
      }
      actions.append(el('button', { class: 'btn small ghost danger', type: 'button', onclick: () => removeItem(item.id, true) }, 'Delete'));
      body.append(actions);
    }
    li.append(thumbFor(item), body);
    if (old) old.replaceWith(li);
    rows.set(item.id, li);
    return li;
  }

  function updateProgress(item, fraction, label) {
    const row = rows.get(item.id);
    if (!row) return;
    const bar = row.querySelector('.progress i');
    if (bar) bar.style.width = `${Math.round(fraction * 100)}%`;
    const text = row.querySelector('.progress-label');
    if (text) text.textContent = fraction >= 1 && label.startsWith('Sent') ? label : `${label} ${Math.round(fraction * 100)}%`;
  }

  function updateTimes(item) {
    const row = rows.get(item.id);
    if (!row) return;
    row.querySelector('.when').textContent = ago(item.createdAt);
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
      let blob = item.blob;
      if (blob.type !== 'image/png') blob = await toPng(item.url);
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
    let delivered = 0;
    if (hasText) delivered = addText(text);
    for (const s of files) {
      delivered = addFile(s.file, s.name);
      if (s.url) URL.revokeObjectURL(s.url);
    }
    textInput.value = '';
    renderStaged();
    updateMinis();
    setMode('none');
    celebrate(describe(hasText, files.length), delivered > 0);
  }

  // Confirmation: button flips to a check, a token flies to the Shared items tab, a toast confirms.
  function celebrate(what, delivered) {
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

    showToast(delivered
      ? `${label} sent to ${[...peers.values()].filter((p) => p.dc && p.dc.readyState === 'open').length > 1 ? 'your devices' : 'your other device'}`
      : `${label} saved. It will be sent when another device connects.`);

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
  function showToast(msg) {
    const t = $('toast');
    $('toast-text').textContent = msg;
    t.hidden = false;
    t.classList.remove('show');
    void t.offsetWidth; // restart the entrance animation
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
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

  $('clear-all').addEventListener('click', () => {
    if (!confirm(`Delete all ${items.size} items on every connected device?`)) return;
    for (const id of [...items.keys()]) removeItem(id, true);
  });

  $('device-name').addEventListener('change', async (e) => {
    const name = e.target.value.trim().slice(0, 40) || defaultName();
    deviceName = name;
    e.target.value = name;
    localStorage.setItem('ft-name', name);
    sendSocket({ type: 'rename', name });
  });

  // Items live only in open tabs: warn before closing the last copy.
  window.addEventListener('beforeunload', (e) => {
    const anyOpen = [...peers.values()].some((p) => p.dc && p.dc.readyState === 'open');
    if (items.size && !anyOpen) e.preventDefault();
  });

  boot();
}
