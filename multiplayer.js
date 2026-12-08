// MultiplayerManager — Serverless WebRTC P2P multiplayer via compact connection strings.
//
// Host generates a compact invite string (or shareable #invite=... link).
// Guest pastes the invite (or opens the link) to generate a short reply string.
// Host pastes the reply to complete the P2P handshake — no signaling server needed.
//
// Topology: star. Guests connect to the host, who relays avatar poses, chat, and
// leave events so every participant sees everyone else smoothly at 20 Hz.

import * as THREE from 'three';
import { Avatar, initGltfAnim, getGltfClip, SEX_PRESETS } from 'global-space-avatar';
import { resolveAgentName } from './agentName.js';
import { showPanel, hidePanel } from './panelFade.js';
import {
  COMPACT_PREFIX,
  LEGACY_PREFIX,
  ICE_SERVERS,
  encodeSignal,
  decodeSignal,
  extractSignalToken,
  waitForIce,
  buildClientInviteUrl,
  copyText,
  unpackWorldTransfer,
  sendAssetOverChannel,
  unpackAssetTransfer,
} from './rtcSignal.js';

export { ICE_SERVERS, extractSignalToken };

const SYNC_INTERVAL = 1 / 20;
const LOCO_GLB = new URL('./packages/avatar/anims/Scientist_Female.glb', import.meta.url).href;
const LOCO_ANIMS = {
  walk: 'Walk_Loop',
  run: 'Jog_Fwd_Loop',
  sprint: 'Sprint_Loop',
  stand: 'Idle_Loop',
  jump: 'Jump_Start',
  jumpLoop: 'Jump_Loop',
  jumpLand: 'Jump_Land',
  hover: 'Hover_Loop',
  crouchStart: 'Crouch_Start',
  crouchIdle: 'Crouch_Idle_Loop',
  crouchWalk: 'Crouch_Fwd_Loop',
  sitStart: 'Sit_Start',
  sitIdle: 'Sit_Loop',
};

function lerpAngle(a, b, t) {
  let d = ((b - a + Math.PI) % (2 * Math.PI)) - Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return a + d * t;
}

// ---- subtle floating 3D nametag above remote avatars ----

function createNameTagSprite(initialName) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 112;
  const ctx = canvas.getContext('2d');
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;

  const draw = (label) => {
    const text = String(label || 'Guest').slice(0, 26);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = '500 34px "Inter", system-ui, -apple-system, sans-serif';
    const metrics = ctx.measureText(text);
    const padX = 34;
    const pillW = Math.min(canvas.width - 24, Math.max(130, metrics.width + padX * 2));
    const pillH = 62;
    const x = (canvas.width - pillW) * 0.5;
    const y = (canvas.height - pillH) * 0.5;
    const r = pillH * 0.5;

    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + pillW, y, x + pillW, y + pillH, r);
    ctx.arcTo(x + pillW, y + pillH, x, y + pillH, r);
    ctx.arcTo(x, y + pillH, x, y, r);
    ctx.arcTo(x, y, x + pillW, y, r);
    ctx.closePath();

    ctx.fillStyle = 'rgba(8, 14, 24, 0.58)';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = 'rgba(224, 240, 255, 0.28)';
    ctx.stroke();

    ctx.fillStyle = 'rgba(244, 249, 255, 0.96)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, canvas.width * 0.5, canvas.height * 0.5 + 1);
    tex.needsUpdate = true;
  };

  draw(initialName);
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true, depthWrite: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(1.22, 0.27, 1);
  sprite.position.set(0, 2.04, 0);
  sprite.renderOrder = 10;
  return { sprite, setName: draw, dispose: () => { tex.dispose(); mat.dispose(); } };
}

export class MultiplayerManager {
  constructor({
    scene,
    player,
    modelsUrl,
    onStatus,
    onChat,
    onMesh,
    onWorldImport,
    onObjectEvent,
    getObjectsSnapshot,
    getAsset,
    onAssetReceived,
    getLocalShape,
    headless = false,
  }) {
    this.scene = scene;
    this.player = player;
    this.modelsUrl = modelsUrl;
    this.onStatus = onStatus ?? (() => {});
    this.onChat = onChat ?? (() => {});
    this.onMesh = onMesh ?? null;
    this.onWorldImport = onWorldImport ?? null;
    this.onObjectEvent = onObjectEvent ?? null;
    this.getObjectsSnapshot = getObjectsSnapshot ?? null;
    this.getAsset = getAsset ?? null;
    this.onAssetReceived = onAssetReceived ?? null;
    this.getLocalShape = getLocalShape ?? null;
    this.headless = Boolean(headless);

    this.localId = crypto.randomUUID();
    this.localName = '';
    this.isHost = false;
    this.peers = new Map();         // peerId -> { pc, dc, name, playerId, isPending, isServer, _opened, _sentAssets, _sendQueue }
    this.remotes = new Map();       // playerId -> { avatar, clips, pos, yaw, anim, name, tag, _initialized }
    this._spawning = new Map();     // playerId -> Promise<remote>
    this._incomingWorlds = new Map(); // worldId -> { chunks, total, compressed, name }
    this._incomingObjChunks = new Map(); // txId -> { chunks, total }
    this._incomingAssets = new Map(); // assetId -> { mime, name, chunks, total, compressed }
    this._pendingAssetWaiters = new Map(); // assetId -> { promise, resolve }
    this.pendingOffers = new Map(); // offerId -> { pc, peerId, token }
    this._latestInvite = '';
    this._syncAcc = 0;
    this._clips = null;
    this._clipsReady = false;
    this._open = false;
    this._mode = 'host';
    this._lastStatus = 'Offline';

    if (!this.headless) this._buildPanel();
  }

  setLocalName(name) {
    this.localName = resolveAgentName(name);
    this._broadcast(JSON.stringify({ t: 'hello', id: this.localId, name: this.localName, shape: this._localShape() }));
  }

  open(mode = null, { autoGenerate = false, prefillInvite = null } = {}) {
    if (!this.panel) return;
    if (mode === 'host' || mode === 'join') this._setMode?.(mode);
    this._open = true;
    showPanel(this.panel);
    this._syncUiState();

    if (prefillInvite && this._ui?.offerIn) {
      this._setMode?.('join');
      this._ui.offerIn.value = prefillInvite;
      this._ui.connectBtn?.click();
      return;
    }
    if (mode === 'join') {
      setTimeout(() => this._ui?.offerIn?.focus({ preventScroll: true }), 80);
    } else if (autoGenerate && !this._latestInvite && this.pendingOffers.size === 0) {
      this._ui?.genInvite?.click();
    }
  }

  close() {
    if (!this.panel) return;
    this._open = false;
    hidePanel(this.panel);
  }

  isOpen() { return this._open; }
  toggle() { this._open ? this.close() : this.open(); }

  buildInviteLink(code = this._latestInvite) {
    return buildClientInviteUrl(code);
  }

  getState() {
    const activePeers = [];
    for (const [id, peer] of this.peers) {
      activePeers.push({
        id,
        name: peer.name || null,
        playerId: peer.playerId || null,
        pending: Boolean(peer.isPending),
        state: peer.dc?.readyState ?? peer.pc?.connectionState ?? 'unknown',
      });
    }
    const remoteAvatars = [];
    for (const [playerId, remote] of this.remotes) {
      remoteAvatars.push({
        playerId,
        name: remote.name,
        position: remote.pos.toArray(),
        yaw: remote.yaw,
        anim: remote.anim,
      });
    }
    const activeCount = this._activePeerCount();
    const mode = activeCount > 0
      ? (this.isHost ? 'host' : 'guest')
      : (this.pendingOffers.size > 0 ? 'connecting' : 'offline');
    return {
      localId: this.localId,
      localName: this.localName || null,
      mode,
      status: this._lastStatus,
      connectedPeers: activeCount,
      pendingOffers: this.pendingOffers.size,
      peers: activePeers,
      remotes: remoteAvatars,
    };
  }

  get connectedCount() { return this._activePeerCount(); }

  // ---- signaling (copy-paste connection strings) ------------------------

  async createHostOffer() {
    this.isHost = true;
    const offerId = crypto.randomUUID().slice(0, 12);
    const peerId = crypto.randomUUID();
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const dc = pc.createDataChannel('global-space', { ordered: true });

    const entry = { pc, peerId, token: '' };
    this.pendingOffers.set(offerId, entry);
    this._registerPeer(peerId, pc, dc, { isPending: true });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIce(pc);

    const token = await encodeSignal({
      type: 'offer',
      id: offerId,
      sdp: pc.localDescription.sdp,
      name: this.localName || this.player?.agentName || undefined,
    });
    entry.token = token;
    this._latestInvite = token;

    this._setStatus('Invite ready — copy & share with a guest');
    this._notifyStatus();
    this._syncUiState();
    return token;
  }

  async joinWithOffer(encoded) {
    const signal = await decodeSignal(encoded);
    if (signal.type !== 'offer') throw new Error('Expected a host invite code (offer)');

    // Clean up any stale prior guest connection before joining a new host
    if (!this.isHost && this.peers.size > 0) this.disconnect();

    this.isHost = false;
    const peerId = crypto.randomUUID();
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    pc.ondatachannel = (e) => {
      if (!this.peers.has(peerId)) this._registerPeer(peerId, pc, e.channel);
    };

    await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIce(pc);

    const token = await encodeSignal({
      type: 'answer',
      offerId: signal.id,
      sdp: pc.localDescription.sdp,
      name: this.localName || this.player?.agentName || undefined,
    });

    const hostLabel = signal.name ? ` to ${signal.name}` : ' back to host';
    this._setStatus(`Reply ready — send${hostLabel} to connect`);
    this._notifyStatus('connecting');
    this._syncUiState();
    return token;
  }

  async acceptAnswer(encoded) {
    if (!this.isHost) throw new Error('Only the host can accept a guest reply');
    const signal = await decodeSignal(encoded);
    if (signal.type !== 'answer') throw new Error('Expected a guest reply string (answer)');

    const pending = this.pendingOffers.get(signal.offerId);
    if (!pending) throw new Error('Invite not found — generate a new invite or check the reply string');

    await pending.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
    this.pendingOffers.delete(signal.offerId);
    this._latestInvite = '';

    const peer = this.peers.get(pending.peerId);
    if (peer) {
      peer.isPending = false;
      if (signal.name) peer.name = resolveAgentName(signal.name);
      if (peer.dc?.readyState === 'open') this._onChannelOpen(peer);
    }

    this._setStatus('Linking peer…');
    this._notifyStatus();
    this._syncUiState();
  }

  disconnect() {
    for (const [, peer] of this.peers) this._teardownPeer(peer);
    for (const [, remote] of this.remotes) this._teardownRemote(remote);
    this.peers.clear();
    this.remotes.clear();
    this._spawning.clear();
    this.pendingOffers.clear();
    this._latestInvite = '';
    this.isHost = false;
    this._syncAcc = 0;
    this._setStatus('Offline');
    if (this._ui) {
      this._ui.inviteOut.value = '';
      this._ui.answerIn.value = '';
      this._ui.offerIn.value = '';
      this._ui.answerOut.value = '';
      this._ui.inviteOut.classList.remove('is-ready');
      this._ui.answerOut.classList.remove('is-ready');
    }
    this._syncUiState();
    this.onStatus('offline', 0);
  }

  // ---- per-frame sync + remote interpolation ----------------------------

  update(dt) {
    if (this._activePeerCount() === 0) return;
    this._syncAcc += dt;
    if (this._syncAcc < SYNC_INTERVAL) return;
    this._syncAcc = 0;

    const state = this.player.getNetworkState();
    const msg = JSON.stringify({
      t: 'state',
      id: this.localId,
      name: this.localName || this.player?.agentName || 'Explorer',
      ...state,
    });
    this._broadcast(msg);
  }

  tickRemotes(dt) {
    for (const [, r] of this.remotes) {
      if (!r.avatar) continue;
      const k = 1 - Math.exp(-15 * dt);
      r.avatar.group.position.lerp(r.pos, k);
      r.avatar.group.rotation.y = lerpAngle(r.avatar.group.rotation.y, r.yaw, k);
      r.avatar.update(dt);
    }
  }

  // ---- internals --------------------------------------------------------

  _localShape() {
    const s = this.getLocalShape?.();
    return s && typeof s === 'object' ? s : SEX_PRESETS.female;
  }

  async _ensureClips(avatar) {
    if (this._clipsReady) return this._clips;
    await initGltfAnim(LOCO_GLB, avatar);
    this._clips = {};
    for (const [key, name] of Object.entries(LOCO_ANIMS)) {
      const clip = getGltfClip(LOCO_GLB, name);
      if (clip) this._clips[key] = clip;
    }
    this._clipsReady = true;
    return this._clips;
  }

  async _spawnRemote(playerId, name, shape = null) {
    if (this.remotes.has(playerId)) return this.remotes.get(playerId);
    if (this._spawning.has(playerId)) return this._spawning.get(playerId);

    const job = (async () => {
      const avatar = await new Avatar().load(this.modelsUrl);
      avatar.applyShape(shape && typeof shape === 'object' ? shape : SEX_PRESETS.female);
      avatar.group.rotation.y = -Math.PI / 2;
      avatar.group.traverse((o) => {
        if (o.isMesh) {
          o.castShadow = false;
          o.receiveShadow = false;
          this.onMesh?.(o);
        }
      });
      avatar.setBlinking(true);

      const tag = createNameTagSprite(name || 'Guest');
      avatar.group.add(tag.sprite);
      this.scene.add(avatar.group);

      const clips = await this._ensureClips(avatar);
      if (clips.stand) avatar.crossFadeTo(clips.stand, 0, true);

      const remote = {
        avatar,
        clips,
        tag,
        anim: 'stand',
        pos: new THREE.Vector3(),
        yaw: 0,
        name: name || 'Guest',
        _initialized: false,
      };
      avatar.group.visible = false; // reveal cleanly on first synced world position
      this.remotes.set(playerId, remote);
      return remote;
    })();

    this._spawning.set(playerId, job);
    try {
      return await job;
    } finally {
      this._spawning.delete(playerId);
    }
  }

  _teardownRemote(remote) {
    if (remote?.tag) remote.tag.dispose();
    if (remote?.avatar) {
      this.scene.remove(remote.avatar.group);
      remote.avatar.stop?.();
    }
  }

  _registerPeer(peerId, pc, dc, opts = {}) {
    const peer = {
      pc,
      dc,
      peerId,
      name: 'Guest',
      playerId: null,
      isPending: !!opts.isPending,
      _opened: false,
      _sentAssets: new Set(),
      _sendQueue: Promise.resolve(),
    };
    this.peers.set(peerId, peer);

    dc.onopen = () => this._onChannelOpen(peer);
    dc.onmessage = (e) => this._onMessage(peer, e.data);
    dc.onclose = () => this._onPeerDisconnect(peerId);

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          this._onPeerDisconnect(peerId);
        }
      }
    };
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

  _collectAssetIds(event) {
    const ids = new Set();
    if (event?.item?.assetId) ids.add(event.item.assetId);
    if (Array.isArray(event?.items)) {
      for (const it of event.items) {
        if (it?.assetId) ids.add(it.assetId);
      }
    }
    return [...ids];
  }

  _queuePeerObjectSend(peer, eventObj, payloadStr) {
    if (!peer || peer.isPending || peer.dc?.readyState !== 'open') return;
    const assetIds = this._collectAssetIds(eventObj);
    peer._sendQueue = peer._sendQueue.then(async () => {
      if (peer.dc?.readyState !== 'open') return;
      for (const assetId of assetIds) {
        if (peer._sentAssets.has(assetId)) continue;
        const asset = this.getAsset?.(assetId);
        if (asset?.dataUrl) {
          await sendAssetOverChannel(peer.dc, asset);
          peer._sentAssets.add(assetId);
        }
      }
      this._sendObjPayloadToPeer(peer, payloadStr);
    }).catch((err) => {
      console.warn('[multiplayer] object/asset send failed:', err);
    });
  }

  sendObjectEvent(event, { exceptPeerId = null } = {}) {
    if (!event || this._activePeerCount() === 0) return;
    const envelope = {
      t: 'obj',
      senderId: this.localId,
      ...event,
    };
    const payloadStr = JSON.stringify(envelope);
    for (const [id, peer] of this.peers) {
      if (id === exceptPeerId) continue;
      this._queuePeerObjectSend(peer, envelope, payloadStr);
    }
  }

  _onChannelOpen(peer) {
    if (peer.isPending || peer._opened) return;
    peer._opened = true;
    const name = this.localName || this.player?.agentName || 'Explorer';
    peer.dc.send(JSON.stringify({
      t: 'hello',
      id: this.localId,
      name,
      shape: this._localShape(),
    }));
    // Immediately transmit initial world pose so remote peer never waits on rAF or sees (0,0,0)
    const state = this.player?.getNetworkState?.();
    if (state) {
      peer.dc.send(JSON.stringify({
        t: 'state',
        id: this.localId,
        name,
        ...state,
      }));
    }
    // P2P Host automatically syncs current world objects (VRML + GLBs + deduplicated binary assets) to newly joined guests!
    if (this.isHost && typeof this.getObjectsSnapshot === 'function') {
      const items = this.getObjectsSnapshot();
      if (Array.isArray(items)) {
        const envelope = { t: 'obj', senderId: this.localId, op: 'sync', items };
        this._queuePeerObjectSend(peer, envelope, JSON.stringify(envelope));
      }
    }
    const n = this._activePeerCount();
    this._setStatus(`${this.isHost ? 'Hosting' : 'Connected'} · ${n} peer${n === 1 ? '' : 's'}`);
    this._syncUiState();
    this._notifyStatus();
  }

  async _onMessage(fromPeer, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.t === 'hello') {
      if (msg.id === this.localId) return;
      // Headless Dedicated Server identifies with isServer: true — NEVER spawn an avatar for it!
      if (msg.isServer) {
        fromPeer.isServer = true;
        fromPeer.name = String(msg.name || 'Global Space Server');
        this._setStatus(`Connected to ${fromPeer.name}`);
        this._syncUiState();
        this._notifyStatus();
        return;
      }
      const peerName = resolveAgentName(msg.name);
      // Only bind fromPeer.playerId when this is a direct peer (not a server-relayed guest!)
      if (!fromPeer.isServer) {
        fromPeer.name = peerName;
        fromPeer.playerId = msg.id;
      }
      const r = await this._spawnRemote(msg.id, peerName, msg.shape);
      if (r) {
        r.name = peerName;
        r.tag?.setName(peerName);
        if (msg.shape) r.avatar.applyShape(msg.shape);
      }
      if (this.isHost) this._broadcast(raw, fromPeer.peerId);
      this._syncUiState();
      return;
    }

    if (msg.t === 'world_start') {
      this._incomingWorlds.set(msg.worldId, {
        name: msg.name || 'Server World',
        total: Math.max(1, Number(msg.chunks) || 1),
        compressed: Boolean(msg.compressed),
        chunks: new Array(Math.max(1, Number(msg.chunks) || 1)),
        received: 0,
      });
      this._setStatus(`Receiving world "${msg.name || 'Server World'}"…`);
      return;
    }

    if (msg.t === 'world_chunk') {
      const entry = this._incomingWorlds.get(msg.worldId);
      if (!entry) return;
      if (entry.chunks[msg.idx] === undefined) entry.received += 1;
      entry.chunks[msg.idx] = msg.data;
      return;
    }

    if (msg.t === 'world_end') {
      const entry = this._incomingWorlds.get(msg.worldId);
      this._incomingWorlds.delete(msg.worldId);
      if (!entry) return;
      try {
        const joined = entry.chunks.join('');
        const worldData = await unpackWorldTransfer(joined, entry.compressed);
        if (this.onWorldImport) {
          await this.onWorldImport(worldData, { name: entry.name });
        }
        this._setStatus(`Loaded world "${entry.name}"`);
      } catch (err) {
        console.error('[multiplayer] world sync import failed:', err);
        this._setStatus(`World sync failed: ${err?.message || err}`);
      }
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
      if (!this._pendingAssetWaiters.has(msg.assetId)) {
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        this._pendingAssetWaiters.set(msg.assetId, { promise, resolve });
      }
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
      try {
        if (entry) {
          const dataUrl = await unpackAssetTransfer(entry.chunks.join(''), entry.compressed);
          fromPeer._sentAssets?.add(entry.assetId);
          this.onAssetReceived?.({
            assetId: entry.assetId,
            mime: entry.mime,
            name: entry.name,
            dataUrl,
          });
        }
      } catch (err) {
        console.warn('[multiplayer] asset receive failed:', msg.assetId, err);
      } finally {
        const waiter = this._pendingAssetWaiters.get(msg.assetId);
        if (waiter) {
          waiter.resolve();
          this._pendingAssetWaiters.delete(msg.assetId);
        }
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
      if (entry) {
        await this._onMessage(fromPeer, entry.chunks.join(''));
      }
      return;
    }

    if (msg.t === 'obj') {
      if (msg.senderId === this.localId) return;
      // Wait for any in-flight binary asset decompression referenced by this object event
      const neededIds = this._collectAssetIds(msg);
      for (const aid of neededIds) {
        const waiter = this._pendingAssetWaiters.get(aid);
        if (waiter) await waiter.promise;
      }
      if (this.onObjectEvent) {
        await this.onObjectEvent(msg);
      }
      if (this.isHost) {
        for (const [id, peer] of this.peers) {
          if (id === fromPeer.peerId) continue;
          this._queuePeerObjectSend(peer, msg, raw);
        }
      }
      return;
    }

    if (msg.t === 'leave') {
      if (!msg.id || msg.id === this.localId) return;
      const remote = this.remotes.get(msg.id);
      if (remote) {
        this._teardownRemote(remote);
        this.remotes.delete(msg.id);
        this._syncUiState();
      }
      return;
    }

    if (msg.t === 'state') {
      if (msg.id === this.localId) return;
      if (!fromPeer.playerId && !this.isHost && !fromPeer.isServer) fromPeer.playerId = msg.id;

      const r = await this._spawnRemote(msg.id, msg.name);
      if (!r) return;
      r.pos.set(msg.x, msg.y, msg.z);
      r.yaw = msg.yaw;
      if (!r._initialized) {
        r._initialized = true;
        r.avatar.group.position.copy(r.pos);
        r.avatar.group.rotation.y = r.yaw;
        r.avatar.group.visible = true;
      }
      if (msg.name && msg.name !== r.name) {
        r.name = msg.name;
        r.tag?.setName(msg.name);
      }
      if (msg.anim && msg.anim !== r.anim) {
        r.anim = msg.anim;
        const clip = r.clips[msg.anim] ?? r.clips.stand;
        const oneShot = msg.anim === 'jump' || msg.anim === 'jumpLand' || msg.anim === 'crouchStart' || msg.anim === 'sitStart';
        if (clip) r.avatar.crossFadeTo(clip, 0.2, !oneShot);
      }
      if (msg.speed != null) r.avatar.setSpeed(msg.speed);

      // Host relays every guest's state to the rest of the room.
      if (this.isHost) this._broadcast(raw, fromPeer.peerId);
      return;
    }

    if (msg.t === 'chat') {
      if (msg.id === this.localId) return;
      const entry = {
        id: msg.msgId || crypto.randomUUID(),
        senderId: msg.id,
        sender: msg.name || fromPeer.name || 'Guest',
        channel: msg.channel || 'say',
        text: String(msg.text || ''),
        position: Array.isArray(msg.pos) ? msg.pos : null,
        timestamp: msg.ts || new Date().toISOString(),
        remote: true,
      };
      this.onChat(entry);
      if (this.isHost) this._broadcast(raw, fromPeer.peerId);
      return;
    }
  }

  sendChat({ text, channel = 'say', position = null, msgId = null, timestamp = null } = {}) {
    const payload = JSON.stringify({
      t: 'chat',
      id: this.localId,
      msgId: msgId || crypto.randomUUID(),
      name: this.localName || this.player?.agentName || 'Explorer',
      channel,
      text: String(text || ''),
      pos: position,
      ts: timestamp || new Date().toISOString(),
    });
    this._broadcast(payload);
  }

  _activePeerCount() {
    let n = 0;
    for (const [, peer] of this.peers) {
      if (!peer.isPending && peer.dc?.readyState === 'open') n++;
    }
    return n;
  }

  _notifyStatus(overrideMode = null) {
    const n = this._activePeerCount();
    const mode = overrideMode ?? (n > 0
      ? (this.isHost ? 'host' : 'guest')
      : (this.pendingOffers.size > 0 ? 'connecting' : 'offline'));
    this.onStatus(mode, n);
  }

  _broadcast(raw, exceptPeerId = null) {
    for (const [id, peer] of this.peers) {
      if (id === exceptPeerId) continue;
      if (peer.dc?.readyState === 'open') peer.dc.send(raw);
    }
  }

  _onPeerDisconnect(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const departedId = peer.playerId;
    this._teardownPeer(peer);
    this.peers.delete(peerId);
    for (const [offerId, pending] of this.pendingOffers) {
      if (pending.peerId === peerId) this.pendingOffers.delete(offerId);
    }
    if (this.isHost && departedId) {
      this._broadcast(JSON.stringify({ t: 'leave', id: departedId }));
    }
    const n = this._activePeerCount();
    this._setStatus(n ? `${this.isHost ? 'Hosting' : 'Connected'} · ${n} peer${n === 1 ? '' : 's'}` : 'Offline');
    this._syncUiState();
    this._notifyStatus();
  }

  _teardownPeer(peer) {
    try { peer.dc?.close(); } catch { /* noop */ }
    try { peer.pc?.close(); } catch { /* noop */ }
    if (peer.playerId) {
      const remote = this.remotes.get(peer.playerId);
      if (remote) {
        this._teardownRemote(remote);
        this.remotes.delete(peer.playerId);
      }
    }
  }

  _setStatus(text) {
    this._lastStatus = text;
    if (this._ui?.statusText) this._ui.statusText.textContent = text;
  }

  _syncUiState() {
    if (!this._ui) return;
    const n = this._activePeerCount();
    const hasPending = this.pendingOffers.size > 0 || (!this.isHost && Boolean(this._ui.answerOut?.value) && n === 0);
    const live = n > 0;
    const mode = live ? (this.isHost ? 'host' : 'guest') : (hasPending ? 'connecting' : 'offline');

    if (this._ui.statusDot) {
      this._ui.statusDot.dataset.state = mode;
    }
    if (this._ui.genInvite) {
      this._ui.genInvite.textContent = live ? 'Invite Another' : (this._latestInvite ? 'New Invite' : 'Create Invite');
    }
    if (this._ui.copyInvite) this._ui.copyInvite.disabled = !this._ui.inviteOut.value;
    if (this._ui.copyLink) this._ui.copyLink.disabled = !this._ui.inviteOut.value;
    if (this._ui.copyAnswer) this._ui.copyAnswer.disabled = !this._ui.answerOut.value;
    if (this._ui.disconnectBtn) {
      this._ui.disconnectBtn.hidden = !(live || hasPending || this.peers.size > 0);
    }

    // Render connected peer chips
    const names = [];
    for (const [, peer] of this.peers) {
      if (peer.isPending) names.push({ label: 'Awaiting reply…', pending: true });
      else if (peer.dc?.readyState === 'open') {
        const label = peer.isServer ? `Server: ${peer.name || 'Host'}` : (peer.name || 'Guest');
        names.push({ label, pending: false });
      }
    }
    for (const [, remote] of this.remotes) {
      if (!names.some((x) => !x.pending && x.label === remote.name)) {
        names.push({ label: remote.name, pending: false });
      }
    }
    const list = this._ui.peerList;
    list.innerHTML = '';
    if (names.length === 0) {
      list.hidden = true;
    } else {
      list.hidden = false;
      for (const item of names) {
        const chip = document.createElement('span');
        chip.className = item.pending ? 'rtc-chip is-pending' : 'rtc-chip';
        chip.textContent = item.label;
        list.appendChild(chip);
      }
    }
  }

  // ---- Minimalist Frosted-Glass WebRTC Share/Join Modal -----------------

  _buildPanel() {
    this.panel = document.createElement('div');
    this.panel.className = 'rtc-modal';
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Multiplayer connection');
    this.panel.style.display = 'none';

    const header = document.createElement('div');
    header.className = 'rtc-header';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'rtc-title-wrap';
    const title = document.createElement('div');
    title.className = 'rtc-title';
    title.textContent = 'Multiplayer';
    const sub = document.createElement('div');
    sub.className = 'rtc-subtitle';
    sub.textContent = 'Direct P2P · No server required';
    titleWrap.append(title, sub);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'rtc-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => this.close());
    header.append(titleWrap, closeBtn);

    const tabs = document.createElement('div');
    tabs.className = 'rtc-tabs';
    const hostTab = document.createElement('button');
    hostTab.type = 'button';
    hostTab.textContent = 'Share World';
    const joinTab = document.createElement('button');
    joinTab.type = 'button';
    joinTab.textContent = 'Join World';
    tabs.append(hostTab, joinTab);

    // ---- Host (Share) Pane ----
    const hostPane = document.createElement('div');
    hostPane.className = 'rtc-pane';

    const hostStep1 = document.createElement('div');
    hostStep1.className = 'rtc-step';
    const hostStep1Head = document.createElement('div');
    hostStep1Head.className = 'rtc-step-head';
    hostStep1Head.innerHTML = '<span><b>1</b> Send invite to a friend</span>';
    const genInvite = document.createElement('button');
    genInvite.type = 'button';
    genInvite.className = 'rtc-btn rtc-btn-ghost';
    genInvite.textContent = 'Create Invite';
    hostStep1Head.appendChild(genInvite);

    const inviteOut = document.createElement('textarea');
    inviteOut.className = 'rtc-code';
    inviteOut.rows = 2;
    inviteOut.readOnly = true;
    inviteOut.spellcheck = false;
    inviteOut.placeholder = 'Click Create Invite to generate a connection code…';

    const hostActions1 = document.createElement('div');
    hostActions1.className = 'rtc-row';
    const copyInvite = document.createElement('button');
    copyInvite.type = 'button';
    copyInvite.className = 'rtc-btn rtc-btn-primary';
    copyInvite.textContent = 'Copy Code';
    copyInvite.disabled = true;
    const copyLink = document.createElement('button');
    copyLink.type = 'button';
    copyLink.className = 'rtc-btn';
    copyLink.textContent = 'Copy Invite Link';
    copyLink.disabled = true;
    hostActions1.append(copyInvite, copyLink);
    hostStep1.append(hostStep1Head, inviteOut, hostActions1);

    const hostStep2 = document.createElement('div');
    hostStep2.className = 'rtc-step';
    const hostStep2Head = document.createElement('div');
    hostStep2Head.className = 'rtc-step-head';
    hostStep2Head.innerHTML = '<span><b>2</b> Paste their reply code</span>';
    const answerIn = document.createElement('textarea');
    answerIn.className = 'rtc-code';
    answerIn.rows = 2;
    answerIn.spellcheck = false;
    answerIn.placeholder = 'Paste gs1:… reply from guest here';
    const acceptAnswer = document.createElement('button');
    acceptAnswer.type = 'button';
    acceptAnswer.className = 'rtc-btn rtc-btn-primary';
    acceptAnswer.textContent = 'Accept & Connect';
    hostStep2.append(hostStep2Head, answerIn, acceptAnswer);
    hostPane.append(hostStep1, hostStep2);

    // ---- Guest (Join) Pane ----
    const joinPane = document.createElement('div');
    joinPane.className = 'rtc-pane';
    joinPane.style.display = 'none';

    const joinStep1 = document.createElement('div');
    joinStep1.className = 'rtc-step';
    const joinStep1Head = document.createElement('div');
    joinStep1Head.className = 'rtc-step-head';
    joinStep1Head.innerHTML = '<span><b>1</b> Paste host invite code or link</span>';
    const offerIn = document.createElement('textarea');
    offerIn.className = 'rtc-code';
    offerIn.rows = 2;
    offerIn.spellcheck = false;
    offerIn.placeholder = 'Paste gs1:… invite code or link here';
    const connectBtn = document.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'rtc-btn rtc-btn-primary';
    connectBtn.textContent = 'Generate Reply Code';
    joinStep1.append(joinStep1Head, offerIn, connectBtn);

    const joinStep2 = document.createElement('div');
    joinStep2.className = 'rtc-step';
    const joinStep2Head = document.createElement('div');
    joinStep2Head.className = 'rtc-step-head';
    joinStep2Head.innerHTML = '<span><b>2</b> Send this reply back to the host</span>';
    const answerOut = document.createElement('textarea');
    answerOut.className = 'rtc-code';
    answerOut.rows = 2;
    answerOut.readOnly = true;
    answerOut.spellcheck = false;
    answerOut.placeholder = 'Your reply code will appear here…';
    const copyAnswer = document.createElement('button');
    copyAnswer.type = 'button';
    copyAnswer.className = 'rtc-btn rtc-btn-primary';
    copyAnswer.textContent = 'Copy Reply Code';
    copyAnswer.disabled = true;
    joinStep2.append(joinStep2Head, answerOut, copyAnswer);
    joinPane.append(joinStep1, joinStep2);

    // ---- Footer status + peer chips + disconnect ----
    const footer = document.createElement('div');
    footer.className = 'rtc-footer';
    const statusRow = document.createElement('div');
    statusRow.className = 'rtc-status-row';
    const statusDot = document.createElement('span');
    statusDot.className = 'rtc-dot';
    statusDot.dataset.state = 'offline';
    const statusText = document.createElement('span');
    statusText.className = 'rtc-status-text';
    statusText.textContent = 'Offline';
    const disconnectBtn = document.createElement('button');
    disconnectBtn.type = 'button';
    disconnectBtn.className = 'rtc-btn rtc-btn-danger';
    disconnectBtn.textContent = 'Disconnect';
    disconnectBtn.hidden = true;
    statusRow.append(statusDot, statusText, disconnectBtn);

    const peerList = document.createElement('div');
    peerList.className = 'rtc-peers';
    peerList.hidden = true;
    footer.append(statusRow, peerList);

    this.panel.append(header, tabs, hostPane, joinPane, footer);
    document.body.appendChild(this.panel);

    this._ui = {
      hostTab, joinTab, hostPane, joinPane,
      genInvite, inviteOut, copyInvite, copyLink, answerIn, acceptAnswer,
      offerIn, connectBtn, answerOut, copyAnswer,
      statusDot, statusText, peerList, disconnectBtn,
    };

    const setMode = (mode) => {
      this._mode = mode;
      const isHost = mode === 'host';
      hostTab.classList.toggle('is-active', isHost);
      joinTab.classList.toggle('is-active', !isHost);
      hostPane.style.display = isHost ? 'flex' : 'none';
      joinPane.style.display = isHost ? 'none' : 'flex';
    };
    this._setMode = setMode;
    hostTab.addEventListener('click', () => setMode('host'));
    joinTab.addEventListener('click', () => setMode('join'));
    setMode('host');

    // Escape closes modal cleanly without recentering camera
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this._open) {
        this.close();
        e.stopImmediatePropagation();
      }
    }, true);

    // Smart paste routing: pasting an offer switches to Join; pasting an answer switches to Share
    const routePasted = async (text) => {
      const token = extractSignalToken(text);
      if (!token.startsWith(COMPACT_PREFIX) && !token.startsWith(LEGACY_PREFIX)) return;
      try {
        const sig = await decodeSignal(token);
        if (sig.type === 'offer') {
          setMode('join');
          offerIn.value = token;
          this._setStatus('Invite detected — click Generate Reply Code');
        } else if (sig.type === 'answer') {
          setMode('host');
          answerIn.value = token;
          this._setStatus('Guest reply detected — click Accept & Connect');
        }
      } catch { /* ignore invalid paste */ }
    };

    for (const ta of [inviteOut, answerIn, offerIn, answerOut]) {
      ta.addEventListener('paste', (e) => {
        const text = e.clipboardData?.getData('text');
        if (text) setTimeout(() => routePasted(text), 0);
      });
    }

    const flashCopied = (btn, label) => {
      const prev = btn.textContent;
      btn.textContent = label;
      btn.classList.add('is-copied');
      setTimeout(() => {
        btn.textContent = prev;
        btn.classList.remove('is-copied');
      }, 1500);
    };

    const runAsync = async (btn, busyLabel, work) => {
      btn.disabled = true;
      const prev = btn.textContent;
      btn.textContent = busyLabel;
      try {
        await work();
      } catch (err) {
        console.error('[multiplayer]', err);
        this._setStatus(err?.message || 'Connection failed');
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
        this._syncUiState();
      }
    };

    genInvite.addEventListener('click', () => runAsync(genInvite, 'Gathering…', async () => {
      this._setStatus('Gathering WebRTC route…');
      const code = await this.createHostOffer();
      inviteOut.value = code;
      answerIn.value = '';
      inviteOut.classList.add('is-ready');
      inviteOut.select();
    }));

    copyInvite.addEventListener('click', async () => {
      if (!inviteOut.value) return;
      await copyText(inviteOut.value);
      flashCopied(copyInvite, 'Copied ✓');
      this._setStatus('Invite code copied — send to your friend');
    });

    copyLink.addEventListener('click', async () => {
      if (!inviteOut.value) return;
      await copyText(this.buildInviteLink(inviteOut.value));
      flashCopied(copyLink, 'Link Copied ✓');
      this._setStatus('Invite link copied — send to your friend');
    });

    acceptAnswer.addEventListener('click', () => runAsync(acceptAnswer, 'Connecting…', async () => {
      const raw = answerIn.value.trim();
      if (!raw) throw new Error('Paste the guest reply code first');
      this._setStatus('Completing WebRTC handshake…');
      await this.acceptAnswer(raw);
      answerIn.value = '';
      inviteOut.value = '';
      inviteOut.classList.remove('is-ready');
    }));

    connectBtn.addEventListener('click', () => runAsync(connectBtn, 'Building…', async () => {
      const raw = offerIn.value.trim();
      if (!raw) throw new Error('Paste a host invite code or link first');
      this._setStatus('Gathering WebRTC route…');
      const reply = await this.joinWithOffer(raw);
      answerOut.value = reply;
      answerOut.classList.add('is-ready');
      answerOut.select();
    }));

    copyAnswer.addEventListener('click', async () => {
      if (!answerOut.value) return;
      await copyText(answerOut.value);
      flashCopied(copyAnswer, 'Copied ✓');
      this._setStatus('Reply copied — send back to host to go live');
    });

    disconnectBtn.addEventListener('click', () => this.disconnect());
  }
}
