// serverMode.js — Dedicated Headless WebRTC Server Mode (ZERO Three.js, ZERO avatar).
//
// Runs a pure browser-based WebRTC star relay & world authority console:
//   - Generates compact gs1: invite strings & client invite links
//   - Accepts guest reply codes to add players without spawning a server avatar
//   - Relays all player poses, avatar shapes, chat, and leave events
//   - Imports Global Space world JSON files as the active world and syncs them
//     over chunked compressed DataChannel transfers to all current & future guests
//   - Provides live player telemetry, kick controls, activity log, and server chat

import {
  ICE_SERVERS,
  COMPACT_PREFIX,
  LEGACY_PREFIX,
  encodeSignal,
  decodeSignal,
  extractSignalToken,
  waitForIce,
  buildClientInviteUrl,
  copyText,
  sendWorldOverChannel,
  sendPackedAssetOverChannel,
  validateWorldFile,
  summarizeWorldFile,
} from './rtcSignal.js';
import { resolveAgentName } from './agentName.js';

function formatUptime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

function nowStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export class DedicatedServer {
  constructor({ name = 'Global Space Server' } = {}) {
    this.serverId = crypto.randomUUID();
    this.serverName = (name || '').trim() || 'Global Space Server';
    this.startedAt = performance.now();

    this.peers = new Map();         // peerId -> { peerId, pc, dc, isPending, _opened, playerId, name, shape, lastState, connectedAt }
    this.pendingOffers = new Map(); // offerId -> { pc, peerId, token, createdAt }
    this.latestInvite = '';

    this.currentWorld = null;       // parsed Global Space world JSON or null (= Default Island)
    this.currentWorldSummary = null;
    this._liveObjectOps = [];
    this._incomingObjChunks = new Map();
    this._assets = new Map();       // assetId -> { assetId, mime, name, data, compressed }
    this._incomingAssets = new Map();

    this._pktWindow = 0;
    this.pktRate = 0;
    this._logs = [];
    this._listeners = new Set();

    this._rateTimer = setInterval(() => {
      this.pktRate = this._pktWindow;
      this._pktWindow = 0;
      this._emit();
    }, 1000);

    this.log('Server initialized (headless WebRTC relay · no avatar · no 3D renderer)');
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    for (const fn of this._listeners) {
      try { fn(this); } catch (err) { console.error('[server]', err); }
    }
  }

  log(message, kind = 'info') {
    this._logs.push({ ts: nowStamp(), message, kind });
    if (this._logs.length > 120) this._logs.shift();
    this._emit();
  }

  setServerName(name) {
    const clean = (name || '').trim() || 'Global Space Server';
    this.serverName = clean;
    this._emit();
  }

  getActivePeers() {
    const out = [];
    for (const [, p] of this.peers) {
      if (!p.isPending && p.dc?.readyState === 'open') out.push(p);
    }
    return out;
  }

  getState() {
    const active = this.getActivePeers();
    return {
      mode: 'server',
      serverId: this.serverId,
      serverName: this.serverName,
      uptimeSec: Math.floor((performance.now() - this.startedAt) / 1000),
      connectedPlayers: active.length,
      pendingInvites: this.pendingOffers.size,
      pktRate: this.pktRate,
      currentWorld: this.currentWorldSummary
        ? { ...this.currentWorldSummary }
        : { name: 'Default Island', parts: ['Built-in Island'], approxKB: 0, isDefault: true },
      players: active.map((p) => ({
        peerId: p.peerId,
        playerId: p.playerId,
        name: p.name,
        anim: p.lastState?.anim || 'stand',
        position: p.lastState ? [p.lastState.x, p.lastState.y, p.lastState.z] : null,
      })),
    };
  }

  // ---- World management ----

  async importWorldObject(rawData, sourceLabel = null) {
    const parsed = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    validateWorldFile(parsed);
    if (!parsed.name && sourceLabel) {
      parsed.name = sourceLabel.replace(/\.json$/i, '');
    }
    this.currentWorld = parsed;
    this.currentWorldSummary = summarizeWorldFile(parsed);
    this._liveObjectOps = [];
    const active = this.getActivePeers();
    this.log(
      `Imported world "${this.currentWorldSummary.name}" (${this.currentWorldSummary.approxKB} KB · ${this.currentWorldSummary.parts.join(', ') || 'empty'})`,
      'world',
    );
    this._emit();

    if (active.length > 0) {
      this.log(`Syncing world "${this.currentWorldSummary.name}" to ${active.length} connected player${active.length === 1 ? '' : 's'}…`, 'world');
      await Promise.all(active.map((p) => sendWorldOverChannel(p.dc, this.currentWorld).catch((e) => {
        this.log(`World sync failed for ${p.name}: ${e?.message || e}`, 'error');
      })));
      this.log(`World sync complete`, 'ok');
    }
    return this.currentWorldSummary;
  }

  resetWorldToDefault() {
    this.currentWorld = null;
    this.currentWorldSummary = null;
    this._liveObjectOps = [];
    this.log('Reset active world to Default Island (new guests will use built-in world)', 'world');
    this._emit();
  }

  // ---- WebRTC Signaling ----

  async createInvite() {
    const offerId = crypto.randomUUID().slice(0, 12);
    const peerId = crypto.randomUUID();
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const dc = pc.createDataChannel('global-space', { ordered: true });

    const pendingEntry = { pc, peerId, token: '', createdAt: Date.now() };
    this.pendingOffers.set(offerId, pendingEntry);
    this._registerPeer(peerId, pc, dc, { isPending: true });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIce(pc);

    const token = await encodeSignal({
      type: 'offer',
      id: offerId,
      sdp: pc.localDescription.sdp,
      name: this.serverName,
    });
    pendingEntry.token = token;
    this.latestInvite = token;
    this.log(`Invite #${offerId.slice(0, 6)} ready (${token.length} chars)`);
    this._emit();
    return token;
  }

  async addPlayerByAnswer(encoded) {
    const signal = await decodeSignal(encoded);
    if (signal.type !== 'answer') {
      throw new Error('Expected a player reply code (answer), not a host invite');
    }
    const pending = this.pendingOffers.get(signal.offerId);
    if (!pending) {
      throw new Error('Matching invite not found — generate a fresh invite and have the player reply to it');
    }

    await pending.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
    this.pendingOffers.delete(signal.offerId);
    if (this.latestInvite === pending.token) this.latestInvite = '';

    const peer = this.peers.get(pending.peerId);
    if (peer) {
      peer.isPending = false;
      if (signal.name) peer.name = resolveAgentName(signal.name);
      this.log(`Accepted reply from ${peer.name} — establishing P2P link…`);
      if (peer.dc?.readyState === 'open') this._onChannelOpen(peer);
    }
    this._emit();
    return peer?.name || 'Guest';
  }

  kickPeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const label = peer.name || 'Guest';
    this.log(`Removed player "${label}"`, 'warn');
    this._onPeerDisconnect(peerId, { silent: true });
  }

  broadcastServerChat(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const payload = JSON.stringify({
      t: 'chat',
      id: this.serverId,
      msgId: crypto.randomUUID(),
      name: `[Server] ${this.serverName}`,
      channel: 'shout',
      text: clean,
      ts: new Date().toISOString(),
    });
    this._broadcast(payload);
    this.log(`[Server]: ${clean}`, 'chat');
  }

  disconnectAll() {
    for (const [, peer] of this.peers) {
      try { peer.dc?.close(); } catch { /* noop */ }
      try { peer.pc?.close(); } catch { /* noop */ }
    }
    this.peers.clear();
    this.pendingOffers.clear();
    this.latestInvite = '';
    this.log('Disconnected all peers', 'warn');
    this._emit();
  }

  // ---- Internal peer & relay plumbing ----

  _registerPeer(peerId, pc, dc, opts = {}) {
    const peer = {
      peerId,
      pc,
      dc,
      isPending: !!opts.isPending,
      _opened: false,
      playerId: null,
      name: 'Guest',
      shape: null,
      lastState: null,
      connectedAt: null,
      _sentAssets: new Set(),
      _sendQueue: Promise.resolve(),
    };
    this.peers.set(peerId, peer);

    dc.onopen = () => this._onChannelOpen(peer);
    dc.onmessage = (e) => this._onMessage(peer, e.data);
    dc.onclose = () => this._onPeerDisconnect(peerId);

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this._onPeerDisconnect(peerId);
      }
    };
  }

  async _onChannelOpen(peer) {
    if (peer.isPending || peer._opened) return;
    peer._opened = true;
    peer.connectedAt = Date.now();

    // Identify as a headless Dedicated Server (isServer: true -> clients spawn NO avatar for server!)
    peer.dc.send(JSON.stringify({
      t: 'hello',
      id: this.serverId,
      name: this.serverName,
      isServer: true,
      worldName: this.currentWorldSummary?.name || 'Default Island',
    }));

    this.log(`${peer.name} connected`, 'ok');

    // Replay all existing active players' hello + latest state so newcomer sees everyone immediately!
    for (const [, other] of this.peers) {
      if (other.peerId === peer.peerId || other.isPending || other.dc?.readyState !== 'open') continue;
      if (other.playerId) {
        peer.dc.send(JSON.stringify({
          t: 'hello',
          id: other.playerId,
          name: other.name,
          shape: other.shape,
        }));
      }
      if (other.lastState) {
        peer.dc.send(JSON.stringify({
          t: 'state',
          id: other.playerId,
          name: other.name,
          ...other.lastState,
        }));
      }
    }

    // Push current imported world (if any) automatically, OR replay live object mutations + binary assets on default island!
    if (this.currentWorld) {
      this.log(`Sending world "${this.currentWorldSummary?.name}" to ${peer.name}…`, 'world');
      sendWorldOverChannel(peer.dc, this.currentWorld)
        .then(() => this.log(`World delivered to ${peer.name}`, 'ok'))
        .catch((err) => this.log(`World delivery error (${peer.name}): ${err?.message || err}`, 'error'));
    } else if (this._liveObjectOps.length > 0) {
      for (const opRaw of this._liveObjectOps) {
        let parsed = null;
        try { parsed = JSON.parse(opRaw); } catch { /* ignore */ }
        this._queuePeerObjectSend(peer, parsed, opRaw);
      }
    }

    this._emit();
  }

  _onMessage(fromPeer, raw) {
    this._pktWindow += 1;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.t === 'hello') {
      const prevName = fromPeer.name;
      fromPeer.playerId = msg.id || fromPeer.playerId || fromPeer.peerId;
      fromPeer.name = resolveAgentName(msg.name);
      if (msg.shape) fromPeer.shape = msg.shape;
      if (prevName !== fromPeer.name) {
        this.log(`Player identified as "${fromPeer.name}"`);
      }
      // Relay player identity + avatar shape to all other connected guests
      this._broadcast(raw, fromPeer.peerId);
      this._emit();
      return;
    }

    if (msg.t === 'state') {
      if (!fromPeer.playerId && msg.id) fromPeer.playerId = msg.id;
      if (msg.name) fromPeer.name = msg.name;
      fromPeer.lastState = {
        x: msg.x, y: msg.y, z: msg.z,
        yaw: msg.yaw, anim: msg.anim, speed: msg.speed,
        flying: msg.flying, crouching: msg.crouching,
      };
      this._broadcast(raw, fromPeer.peerId);
      return;
    }

    if (msg.t === 'chat') {
      const sender = msg.name || fromPeer.name || 'Guest';
      this.log(`${sender}: ${String(msg.text || '')}`, 'chat');
      this._broadcast(raw, fromPeer.peerId);
      return;
    }

    if (msg.t === 'asset_start') {
      const total = Math.max(1, Number(msg.chunks) || 1);
      this._incomingAssets.set(msg.assetId, {
        assetId: msg.assetId,
        mime: msg.mime || 'model/gltf-binary',
        name: msg.name || msg.assetId,
        compressed: Boolean(msg.compressed),
        chunks: new Array(total),
        total,
      });
      return;
    }

    if (msg.t === 'asset_chunk') {
      const entry = this._incomingAssets.get(msg.assetId);
      if (entry) entry.chunks[msg.idx] = msg.data;
      return;
    }

    if (msg.t === 'asset_end') {
      const entry = this._incomingAssets.get(msg.assetId);
      this._incomingAssets.delete(msg.assetId);
      if (entry) {
        this._assets.set(entry.assetId, {
          assetId: entry.assetId,
          mime: entry.mime,
          name: entry.name,
          compressed: entry.compressed,
          data: entry.chunks.join(''),
        });
        fromPeer._sentAssets?.add(entry.assetId);
        this.log(`Cached shared asset "${entry.name}" (${entry.assetId})`, 'world');
      }
      return;
    }

    if (msg.t === 'obj_chunk_start') {
      const total = Math.max(1, Number(msg.total) || 1);
      this._incomingObjChunks.set(msg.txId, { chunks: new Array(total), total });
      return;
    }

    if (msg.t === 'obj_chunk') {
      const entry = this._incomingObjChunks.get(msg.txId);
      if (entry) entry.chunks[msg.idx] = msg.data;
      return;
    }

    if (msg.t === 'obj_chunk_end') {
      const entry = this._incomingObjChunks.get(msg.txId);
      this._incomingObjChunks.delete(msg.txId);
      if (entry) this._onMessage(fromPeer, entry.chunks.join(''));
      return;
    }

    if (msg.t === 'obj') {
      // Track authoritative object state so late joiners stay in sync without Three.js!
      if (this.currentWorld) {
        this.currentWorld.entities ??= {};
        this.currentWorld.entities.objects ??= {};
        const models = (this.currentWorld.entities.objects.models ??= []);
        if (msg.op === 'add' && msg.item) {
          const idx = models.findIndex((m) => m.id === msg.item.id);
          if (idx >= 0) models[idx] = msg.item;
          else models.push(msg.item);
        } else if (msg.op === 'update' && msg.id && msg.patch) {
          const m = models.find((x) => x.id === msg.id);
          if (m) Object.assign(m, msg.patch);
        } else if (msg.op === 'delete' && msg.id) {
          const idx = models.findIndex((x) => x.id === msg.id);
          if (idx >= 0) models.splice(idx, 1);
        } else if (msg.op === 'clear') {
          models.length = 0;
        } else if (msg.op === 'sync' && Array.isArray(msg.items)) {
          this.currentWorld.entities.objects.models = msg.items;
        }
      } else {
        if (msg.op === 'clear' || msg.op === 'sync') this._liveObjectOps = [raw];
        else {
          this._liveObjectOps.push(raw);
          if (this._liveObjectOps.length > 400) this._liveObjectOps.shift();
        }
      }
      const actor = fromPeer.name || 'Guest';
      if (msg.op === 'add') this.log(`${actor} placed "${msg.item?.name || msg.item?.id}"`, 'world');
      else if (msg.op === 'delete') this.log(`${actor} removed ${msg.id}`, 'world');
      else if (msg.op === 'clear') this.log(`${actor} cleared world objects`, 'world');
      for (const [id, peer] of this.peers) {
        if (id === fromPeer.peerId) continue;
        this._queuePeerObjectSend(peer, msg, raw);
      }
      return;
    }
  }

  _collectAssetIds(msg) {
    const ids = new Set();
    if (msg?.item?.assetId) ids.add(msg.item.assetId);
    if (Array.isArray(msg?.items)) {
      for (const it of msg.items) {
        if (it?.assetId) ids.add(it.assetId);
      }
    }
    return [...ids];
  }

  _queuePeerObjectSend(peer, msgObj, payloadStr) {
    if (!peer || peer.isPending || peer.dc?.readyState !== 'open') return;
    const assetIds = this._collectAssetIds(msgObj);
    peer._sendQueue = peer._sendQueue.then(async () => {
      if (peer.dc?.readyState !== 'open') return;
      for (const assetId of assetIds) {
        if (peer._sentAssets.has(assetId)) continue;
        const stored = this._assets.get(assetId);
        if (stored) {
          await sendPackedAssetOverChannel(peer.dc, stored);
          peer._sentAssets.add(assetId);
        }
      }
      this._sendObjPayloadToPeer(peer, payloadStr);
    }).catch((err) => {
      this.log(`Asset/object relay error (${peer.name}): ${err?.message || err}`, 'error');
    });
  }

  _sendObjPayloadToPeer(peer, payloadStr) {
    if (!peer || peer.isPending || peer.dc?.readyState !== 'open') return;
    const CHUNK_LIMIT = 12000;
    if (payloadStr.length <= CHUNK_LIMIT) {
      peer.dc.send(payloadStr);
      return;
    }
    const txId = crypto.randomUUID().slice(0, 10);
    const total = Math.ceil(payloadStr.length / CHUNK_LIMIT);
    peer.dc.send(JSON.stringify({ t: 'obj_chunk_start', txId, total }));
    for (let i = 0; i < total; i += 1) {
      peer.dc.send(JSON.stringify({
        t: 'obj_chunk',
        txId,
        idx: i,
        data: payloadStr.slice(i * CHUNK_LIMIT, (i + 1) * CHUNK_LIMIT),
      }));
    }
    peer.dc.send(JSON.stringify({ t: 'obj_chunk_end', txId }));
  }

  _broadcast(raw, exceptPeerId = null) {
    for (const [id, peer] of this.peers) {
      if (id === exceptPeerId) continue;
      if (!peer.isPending && peer.dc?.readyState === 'open') {
        peer.dc.send(raw);
      }
    }
  }

  _onPeerDisconnect(peerId, { silent = false } = {}) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const departedId = peer.playerId;
    const label = peer.name || 'Guest';
    const wasActive = !peer.isPending && peer._opened;

    try { peer.dc?.close(); } catch { /* noop */ }
    try { peer.pc?.close(); } catch { /* noop */ }
    this.peers.delete(peerId);

    for (const [offerId, pending] of this.pendingOffers) {
      if (pending.peerId === peerId) this.pendingOffers.delete(offerId);
    }

    if (departedId) {
      this._broadcast(JSON.stringify({ t: 'leave', id: departedId }));
    }
    if (wasActive && !silent) {
      this.log(`${label} disconnected`, 'warn');
    }
    this._emit();
  }
}

// ---- Minimalist Frosted-Glass Dedicated Server Console UI ----

export function startServerMode({ initialName = '' } = {}) {
  document.title = 'Global Space · Server';
  document.body.className = 'server-mode';

  // Remove any client-only chrome from DOM so Server Mode is 100% pure
  for (const id of ['boot', 'corner-nav', 'hud', 'mobile-controls']) {
    document.getElementById(id)?.remove();
  }

  const savedName = initialName || (() => {
    try { return sessionStorage.getItem('global-space.serverName') || ''; } catch { return ''; }
  })();
  try { sessionStorage.removeItem('global-space.serverName'); } catch { /* noop */ }

  const server = new DedicatedServer({ name: savedName || 'Global Space Server' });
  window.__server = server;

  const root = document.createElement('div');
  root.id = 'server-console';
  root.innerHTML = `
    <header class="srv-header">
      <div class="srv-brand">
        <div class="srv-emblem" aria-hidden="true">
          <svg viewBox="0 0 48 48">
            <circle cx="24" cy="24" r="17" fill="none" stroke="rgba(220,236,255,.3)" stroke-width="1"/>
            <ellipse cx="24" cy="24" rx="22" ry="7.2" fill="none" stroke="rgba(160,210,255,.55)" stroke-width="1" transform="rotate(-20 24 24)"/>
            <circle cx="24" cy="24" r="2.8" fill="#5ce09a"/>
          </svg>
        </div>
        <div class="srv-brand-text">
          <div class="srv-brand-row">
            <h1>GLOBAL SPACE</h1>
            <span class="srv-badge"><i class="srv-pulse"></i>SERVER</span>
          </div>
          <input id="srv-name-input" class="srv-name-input" spellcheck="false" autocomplete="off" aria-label="Server name" />
        </div>
      </div>

      <div class="srv-kpis">
        <div class="srv-kpi"><span class="srv-kpi-label">Players</span><b id="srv-kpi-players">0</b></div>
        <div class="srv-kpi"><span class="srv-kpi-label">Relay</span><b id="srv-kpi-rate">0/s</b></div>
        <div class="srv-kpi"><span class="srv-kpi-label">Uptime</span><b id="srv-kpi-uptime">00:00</b></div>
        <button id="srv-back-client" class="srv-btn srv-btn-ghost" type="button" title="Return to normal 3D start screen">← Start Page</button>
      </div>
    </header>

    <main class="srv-grid">
      <!-- Left column: Join info & Add players -->
      <section class="srv-col">
        <div class="srv-card">
          <div class="srv-card-head">
            <div>
              <h2>Join Information</h2>
              <p class="srv-muted">Share an invite code or link with anyone joining this world.</p>
            </div>
            <button id="srv-gen-invite" class="srv-btn srv-btn-ghost" type="button">New Invite</button>
          </div>
          <textarea id="srv-invite-out" class="rtc-code srv-code" rows="3" readonly spellcheck="false" placeholder="Generating invite code…"></textarea>
          <div class="srv-row">
            <button id="srv-copy-code" class="srv-btn srv-btn-primary" type="button" disabled>Copy Invite Code</button>
            <button id="srv-copy-link" class="srv-btn" type="button" disabled>Copy Client Link</button>
          </div>
          <div id="srv-pending-meta" class="srv-meta" hidden></div>
        </div>

        <div class="srv-card">
          <div class="srv-card-head">
            <div>
              <h2>Add Player</h2>
              <p class="srv-muted">Paste a player's reply code to link them into the server.</p>
            </div>
          </div>
          <textarea id="srv-answer-in" class="rtc-code srv-code" rows="3" spellcheck="false" placeholder="Paste gs1:… reply code from player here"></textarea>
          <div class="srv-row srv-row-single">
            <button id="srv-add-player" class="srv-btn srv-btn-primary" type="button">Add Player to World</button>
          </div>
          <div id="srv-add-feedback" class="srv-feedback"></div>
        </div>
      </section>

      <!-- Right column: Current World, Connected Players, Live Activity Log -->
      <section class="srv-col">
        <div class="srv-card" id="srv-world-card">
          <div class="srv-card-head">
            <div>
              <h2>Current World</h2>
              <p class="srv-muted">Imported worlds automatically sync to all connected and joining players.</p>
            </div>
            <div class="srv-world-btns">
              <button id="srv-world-reset" class="srv-btn srv-btn-ghost" type="button" hidden>Reset Default</button>
              <button id="srv-world-import-btn" class="srv-btn srv-btn-primary" type="button">Import World</button>
              <input id="srv-world-file" type="file" accept=".json,application/json" hidden />
            </div>
          </div>
          <div id="srv-world-drop" class="srv-world-box">
            <div class="srv-world-title-row">
              <span class="srv-world-dot" id="srv-world-dot"></span>
              <b id="srv-world-name">Default Island</b>
              <span id="srv-world-size" class="srv-muted">Built-in</span>
            </div>
            <div id="srv-world-chips" class="srv-chips">
              <span class="srv-chip">Island · Sky · Orbit</span>
            </div>
            <div class="srv-drop-hint">Drop a Global Space <code>.json</code> world file here or click Import World</div>
          </div>
        </div>

        <div class="srv-card">
          <div class="srv-card-head">
            <div>
              <h2>Connected Players</h2>
              <p class="srv-muted">Live positions & animation states (server runs without an avatar).</p>
            </div>
            <button id="srv-disconnect-all" class="srv-btn srv-btn-danger" type="button" hidden>Disconnect All</button>
          </div>
          <div id="srv-players-list" class="srv-players">
            <div class="srv-empty">No players connected yet — share an invite code to begin.</div>
          </div>
        </div>

        <div class="srv-card srv-log-card">
          <div class="srv-card-head">
            <h2>Server Activity & Chat</h2>
          </div>
          <div id="srv-log-feed" class="srv-log-feed" role="log" aria-live="polite"></div>
          <form id="srv-chat-form" class="srv-chat-form">
            <input id="srv-chat-input" type="text" placeholder="Broadcast announcement to connected players…" autocomplete="off" />
            <button class="srv-btn" type="submit">Send</button>
          </form>
        </div>
      </section>
    </main>
  `;
  document.body.appendChild(root);

  const $ = (id) => root.querySelector(`#${id}`);
  const nameInput = $('srv-name-input');
  const kpiPlayers = $('srv-kpi-players');
  const kpiRate = $('srv-kpi-rate');
  const kpiUptime = $('srv-kpi-uptime');
  const backClient = $('srv-back-client');

  const genInviteBtn = $('srv-gen-invite');
  const inviteOut = $('srv-invite-out');
  const copyCodeBtn = $('srv-copy-code');
  const copyLinkBtn = $('srv-copy-link');
  const pendingMeta = $('srv-pending-meta');

  const answerIn = $('srv-answer-in');
  const addPlayerBtn = $('srv-add-player');
  const addFeedback = $('srv-add-feedback');

  const worldImportBtn = $('srv-world-import-btn');
  const worldFileInput = $('srv-world-file');
  const worldResetBtn = $('srv-world-reset');
  const worldDrop = $('srv-world-drop');
  const worldDot = $('srv-world-dot');
  const worldNameEl = $('srv-world-name');
  const worldSizeEl = $('srv-world-size');
  const worldChipsEl = $('srv-world-chips');

  const disconnectAllBtn = $('srv-disconnect-all');
  const playersListEl = $('srv-players-list');
  const logFeedEl = $('srv-log-feed');
  const chatForm = $('srv-chat-form');
  const chatInput = $('srv-chat-input');

  nameInput.value = server.serverName;
  nameInput.addEventListener('input', () => server.setServerName(nameInput.value));

  backClient.addEventListener('click', () => {
    const url = new URL(window.location.href);
    url.searchParams.delete('mode');
    window.location.href = url.toString();
  });

  const flashCopied = (btn, text) => {
    const prev = btn.textContent;
    btn.textContent = text;
    btn.classList.add('is-copied');
    setTimeout(() => {
      btn.textContent = prev;
      btn.classList.remove('is-copied');
    }, 1500);
  };

  const render = () => {
    const st = server.getState();
    kpiPlayers.textContent = String(st.connectedPlayers);
    kpiRate.textContent = `${st.pktRate}/s`;
    kpiUptime.textContent = formatUptime(st.uptimeSec);

    copyCodeBtn.disabled = !inviteOut.value;
    copyLinkBtn.disabled = !inviteOut.value;
    disconnectAllBtn.hidden = st.connectedPlayers === 0 && st.pendingInvites === 0;

    if (st.pendingInvites > 0) {
      pendingMeta.hidden = false;
      pendingMeta.textContent = `${st.pendingInvites} open invite slot${st.pendingInvites === 1 ? '' : 's'} awaiting player reply`;
    } else {
      pendingMeta.hidden = true;
    }

    // Current world
    const w = st.currentWorld;
    worldNameEl.textContent = w.name;
    worldSizeEl.textContent = w.isDefault ? 'Built-in' : `${w.approxKB} KB · v${w.version}`;
    worldDot.classList.toggle('is-custom', !w.isDefault);
    worldResetBtn.hidden = Boolean(w.isDefault);
    worldChipsEl.innerHTML = '';
    for (const part of w.parts) {
      const span = document.createElement('span');
      span.className = 'srv-chip';
      span.textContent = part;
      worldChipsEl.appendChild(span);
    }

    // Connected players
    if (st.players.length === 0) {
      playersListEl.innerHTML = '<div class="srv-empty">No players connected yet — share an invite code to begin.</div>';
    } else {
      playersListEl.innerHTML = '';
      for (const p of st.players) {
        const row = document.createElement('div');
        row.className = 'srv-player-row';
        const posStr = p.position
          ? `${p.position[0].toFixed(1)}, ${p.position[1].toFixed(1)}, ${p.position[2].toFixed(1)}`
          : 'syncing…';
        row.innerHTML = `
          <span class="srv-player-dot"></span>
          <span class="srv-player-name"></span>
          <span class="srv-player-anim"></span>
          <span class="srv-player-pos"></span>
          <button class="srv-kick" type="button">Kick</button>
        `;
        row.querySelector('.srv-player-name').textContent = p.name;
        row.querySelector('.srv-player-anim').textContent = p.anim;
        row.querySelector('.srv-player-pos').textContent = posStr;
        row.querySelector('.srv-kick').addEventListener('click', () => server.kickPeer(p.peerId));
        playersListEl.appendChild(row);
      }
    }

    // Logs
    logFeedEl.innerHTML = '';
    for (const entry of server._logs) {
      const line = document.createElement('div');
      line.className = `srv-log-line is-${entry.kind}`;
      const ts = document.createElement('span');
      ts.className = 'srv-log-ts';
      ts.textContent = entry.ts;
      const msg = document.createElement('span');
      msg.className = 'srv-log-msg';
      msg.textContent = entry.message;
      line.append(ts, msg);
      logFeedEl.appendChild(line);
    }
    logFeedEl.scrollTop = logFeedEl.scrollHeight;
  };

  server.onChange(render);

  const generateInvite = async () => {
    genInviteBtn.disabled = true;
    const prev = genInviteBtn.textContent;
    genInviteBtn.textContent = 'Gathering…';
    try {
      const code = await server.createInvite();
      inviteOut.value = code;
      inviteOut.classList.add('is-ready');
    } catch (err) {
      server.log(`Invite generation failed: ${err?.message || err}`, 'error');
    } finally {
      genInviteBtn.disabled = false;
      genInviteBtn.textContent = prev;
      render();
    }
  };

  genInviteBtn.addEventListener('click', generateInvite);
  copyCodeBtn.addEventListener('click', async () => {
    if (!inviteOut.value) return;
    await copyText(inviteOut.value);
    flashCopied(copyCodeBtn, 'Copied ✓');
  });
  copyLinkBtn.addEventListener('click', async () => {
    if (!inviteOut.value) return;
    await copyText(buildClientInviteUrl(inviteOut.value));
    flashCopied(copyLinkBtn, 'Link Copied ✓');
  });

  const handleAddPlayer = async () => {
    const raw = answerIn.value.trim();
    if (!raw) {
      addFeedback.textContent = 'Paste a player reply code first.';
      addFeedback.dataset.kind = 'error';
      return;
    }
    addPlayerBtn.disabled = true;
    const prev = addPlayerBtn.textContent;
    addPlayerBtn.textContent = 'Linking…';
    addFeedback.textContent = '';
    try {
      const name = await server.addPlayerByAnswer(raw);
      answerIn.value = '';
      inviteOut.value = '';
      inviteOut.classList.remove('is-ready');
      addFeedback.textContent = `Linked ${name} — generating next invite slot…`;
      addFeedback.dataset.kind = 'ok';
      // Automatically prepare the next invite slot so hosting a group is effortless!
      await generateInvite();
      addFeedback.textContent = `${name} linked! Fresh invite ready for next player.`;
    } catch (err) {
      addFeedback.textContent = err?.message || 'Failed to add player';
      addFeedback.dataset.kind = 'error';
      server.log(addFeedback.textContent, 'error');
    } finally {
      addPlayerBtn.disabled = false;
      addPlayerBtn.textContent = prev;
      render();
    }
  };

  addPlayerBtn.addEventListener('click', handleAddPlayer);
  answerIn.addEventListener('paste', (e) => {
    const txt = e.clipboardData?.getData('text') || '';
    const token = extractSignalToken(txt);
    if (token.startsWith(COMPACT_PREFIX) || token.startsWith(LEGACY_PREFIX)) {
      addFeedback.textContent = 'Reply code detected — click Add Player to World';
      addFeedback.dataset.kind = 'ok';
    }
  });

  // World file import (click + drag-and-drop)
  const handleWorldFile = async (file) => {
    if (!file) return;
    try {
      const text = await file.text();
      await server.importWorldObject(text, file.name);
    } catch (err) {
      server.log(`World import failed: ${err?.message || err}`, 'error');
    }
  };

  worldImportBtn.addEventListener('click', () => worldFileInput.click());
  worldFileInput.addEventListener('change', () => {
    const file = worldFileInput.files?.[0];
    worldFileInput.value = '';
    handleWorldFile(file);
  });
  worldDrop.addEventListener('dragover', (e) => {
    e.preventDefault();
    worldDrop.classList.add('is-drag');
  });
  worldDrop.addEventListener('dragleave', () => worldDrop.classList.remove('is-drag'));
  worldDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    worldDrop.classList.remove('is-drag');
    const file = e.dataTransfer?.files?.[0];
    handleWorldFile(file);
  });
  worldResetBtn.addEventListener('click', () => server.resetWorldToDefault());

  disconnectAllBtn.addEventListener('click', () => {
    server.disconnectAll();
    inviteOut.value = '';
    inviteOut.classList.remove('is-ready');
    generateInvite();
  });

  chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (!text) return;
    server.broadcastServerChat(text);
    chatInput.value = '';
  });

  render();
  // Auto-generate the first invite code immediately so the server is ready to share in <1s!
  generateInvite();
  return server;
}
