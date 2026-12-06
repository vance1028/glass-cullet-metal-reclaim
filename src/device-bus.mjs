// 真实联接合成台架：
// - 五种设备端口按 fixtures 声明的 mode 连接（old/actuator=line，new/counter=binary，sensor=udp）
// - controller 为 line 控制口（advance/inject/offline/online/restart/drop-ack/commands）
// - 观测以 (device, boot, seq) 去重；每次推进后用 read 当代次回读兜底
// - 业务请求带幂等 id；ack 丢失（drop-ack 会断连）时重连并从 receipts 找回已存来件

import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { encode, decoder } from '../tools/device.mjs';

const REQUEST_TIMEOUT_MS = 5000;

class Channel {
  constructor(deviceId, mode, port, { onEvent, onClose, log } = {}) {
    this.deviceId = deviceId;
    this.mode = mode;
    this.port = port;
    this.onEvent = onEvent ?? (() => {});
    this.onClose = onClose ?? (() => {});
    this.log = log ?? (() => {});
    this.pending = new Map();
    this.connected = false;
    this.closed = false;
    this.socket = null;
  }

  async connect() {
    if (this.mode === 'udp') return this._connectUdp();
    return this._connectTcp();
  }

  _attachDecoder(receive) {
    const decode = decoder(this.mode, (msg) => this._dispatch(msg));
    this.socket.on('data', decode);
  }

  _connectTcp() {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: this.port });
      this.socket = socket;
      const onError = (err) => {
        if (!this.connected) reject(err);
        this.log?.(`[${this.deviceId}] socket error: ${err.message}`);
      };
      socket.on('error', onError);
      socket.on('connect', async () => {
        socket.removeListener('error', onError);
        socket.on('error', () => {});
        this.connected = true;
        this._attachDecoder();
        socket.on('close', () => {
          this.connected = false;
          this._rejectAll(new Error(`channel ${this.deviceId} closed`));
          this.onClose(this.deviceId);
        });
        resolve();
      });
    });
  }

  async _connectUdp() {
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('error', (err) => this.log?.(`[${this.deviceId}] udp error: ${err.message}`));
    socket.on('message', (bytes) => {
      try {
        const msg = JSON.parse(bytes.toString('utf8'));
        this._dispatch(msg);
      } catch { /* 忽略无法解析的数据报 */ }
    });
    await new Promise((resolve, reject) => {
      // 客户端本地绑定临时端口；台架端口只作为发送目标，listen 后由台架登记回包地址。
      socket.bind(0, '127.0.0.1', () => resolve());
      socket.on('error', reject);
    });
    // 注意：UDP 设备端口是台架公布的端口；本地 socket 绑定临时端口，
    // 先发 listen 让台架登记我们的回包地址。
    this.connected = true;
    this.localPort = socket.address().port;
  }

  _dispatch(msg) {
    if (msg && msg.id != null && this.pending.has(msg.id)) {
      const { resolve, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      resolve(msg);
      return;
    }
    this.onEvent(msg);
  }

  _rejectAll(err) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  sendRaw(message) {
    const payload = encode(this.mode, message);
    if (this.mode === 'udp') this.socket.send(payload, this.port, '127.0.0.1');
    else this.socket.write(payload);
  }

  // 带 id 关联的请求/响应。
  request(message, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const id = message.id ?? `req-${this.deviceId}-${Math.random().toString(16).slice(2)}`;
    const full = { ...message, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`request ${id} to ${this.deviceId} timeout`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw(full);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    this._rejectAll(new Error(`channel ${this.deviceId} closing`));
    try {
      if (this.mode === 'udp') this.socket?.close();
      else this.socket?.destroy();
    } catch { /* noop */ }
  }
}

// 控制口响应不带 id，严格串行一问一答。
class ControllerChannel {
  constructor(port, log) {
    this.port = port;
    this.log = log;
    this.socket = null;
    this.queue = [];
    this.waiter = null;
  }

  async connect() {
    const socket = createConnection({ host: '127.0.0.1', port: this.port });
    this.socket = socket;
    await once(socket, 'connect');
    const decode = decoder('line', (msg) => {
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        clearTimeout(w.timer);
        w.resolve(msg);
      } else this.queue.push(msg);
    });
    socket.on('data', decode);
    socket.on('error', (err) => this.log?.(`[controller] error: ${err.message}`));
    return this;
  }

  call(message, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
      const queued = this.queue.shift();
      if (queued) { resolve(queued); return; }
      const timer = setTimeout(() => { this.waiter = null; reject(new Error('controller timeout')); }, timeoutMs);
      this.waiter = { resolve, reject, timer };
      this.socket.write(encode('line', message));
    });
  }

  close() { this.socket?.destroy(); }
}

export class DeviceBus {
  /**
   * @param {{controller:number, devices:Record<string,{mode:string,port:number}>}} addresses
   */
  constructor(addresses, { onObservation, onGap, log = () => {} } = {}) {
    this.addresses = addresses;
    this.onObservation = onObservation ?? (() => {});
    this.onGap = onGap ?? (() => {});
    this.log = log;
    this.channels = new Map();
    this.cursors = new Map(); // deviceId -> {boot, seq}
    this.seen = new Set();
    this.controller = null;
    this.started = false;
  }

  async start() {
    if (this.started) return;
    this.controller = await new ControllerChannel(this.addresses.controller, this.log).connect();
    for (const [id, ep] of Object.entries(this.addresses.devices)) {
      const ch = new Channel(id, ep.mode, ep.port, {
        onEvent: (msg) => this._handleEnvelope(id, msg),
        onClose: (did) => this.log(`[bus] device ${did} channel closed`),
        log: this.log,
      });
      await ch.connect();
      this.channels.set(id, ch);
      if (ep.mode === 'udp') {
        const hello = await ch.request({ op: 'listen', id: `listen-${id}-${Date.now()}` });
        this._rememberBoot(id, hello);
      } else {
        const hello = await ch.request({ op: 'hello', id: `hello-${id}-${Date.now()}` });
        this._rememberBoot(id, hello);
      }
    }
    this.started = true;
    await this.syncReads();
  }

  _rememberBoot(id, msg) {
    if (msg?.boot != null && !this.cursors.has(id)) this.cursors.set(id, { boot: msg.boot, seq: 0 });
  }

  _handleEnvelope(deviceId, msg) {
    // 设备观测广播/事件：含 seq/kind/device。
    if (msg && msg.kind && typeof msg.seq === 'number') {
      const key = `${msg.device ?? deviceId}:${msg.boot}:${msg.seq}`;
      const cur = this.cursors.get(deviceId);
      if (cur && msg.boot === cur.boot) cur.seq = Math.max(cur.seq, msg.seq);
      if (!this.seen.has(key)) {
        this.seen.add(key);
        this.onObservation({ ...msg, device: msg.device ?? deviceId });
      }
    }
  }

  // 推进合成时钟并回读当代次全部近期观测。
  async advance(to) {
    const res = await this.controller.call({ id: `ctl-${Date.now()}`, op: 'advance', to: Math.trunc(to) });
    await this.syncReads();
    return res;
  }

  async inject(device, kind, body) {
    const res = await this.controller.call({ id: `ctl-${Date.now()}-inj`, op: 'inject', device, kind, body });
    await this.syncReads();
    return res;
  }

  async control(op, device, extra = {}) {
    const res = await this.controller.call({ id: `ctl-${Date.now()}-${op}`, op, device, ...extra });
    await this.syncReads?.();
    return res;
  }

  async commands() {
    return this.controller.call({ id: `ctl-cmd-${Date.now()}`, op: 'commands' });
  }

  async readDevice(deviceId, { boot, after = 0 } = {}) {
    const ch = this.channels.get(deviceId);
    const cur = this.cursors.get(deviceId);
    const useBoot = boot ?? cur?.boot;
    return ch.request({ op: 'read', boot: useBoot, after, id: `read-${deviceId}-${Date.now()}` });
  }

  // 对每台设备做一次当代次全量近期回读，去重后投递。
  async syncReads() {
    const out = [];
    for (const [id, ch] of this.channels) {
      try {
        let res = await this.readDevice(id, { after: 0 });
        if (res.gap && res.boot != null && res.boot !== this.cursors.get(id)?.boot) {
          this.cursors.set(id, { boot: res.boot, seq: 0 });
          res = await this.readDevice(id, { boot: res.boot, after: 0 });
        }
        if (res.gap) this.onGap(id, res);
        this.cursors.set(id, { boot: res.boot ?? this.cursors.get(id)?.boot, seq: Math.max(this.cursors.get(id)?.seq ?? 0,
          ...(res.observations ?? []).map((o) => o.seq)) });
        for (const obs of res.observations ?? []) this._handleEnvelope(id, obs);
        out.push({ device: id, gap: !!res.gap, count: (res.observations ?? []).length, receipts: res.receipts ?? [] });
      } catch (err) {
        this.log(`[bus] syncReads ${id} failed: ${err.message}`);
      }
    }
    return out;
  }

  /**
   * 向设备发送业务请求（非查询），带幂等 id 与丢 ack 恢复。
   * 返回台架保存的 received 信封（或重复 id 的缓存回执）。
   */
  async sendDeviceRequest(deviceId, payload, { attempts = 3 } = {}) {
    const id = payload.id ?? `biz-${deviceId}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const message = { ...payload, id };
    let lastErr;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const ch = this.channels.get(deviceId);
      try {
        return await ch.request(message, { timeoutMs: 3000 });
      } catch (err) {
        lastErr = err;
        this.log(`[bus] request ${id} to ${deviceId} attempt ${attempt + 1} failed: ${err.message}`);
        // 丢 ack/断连：重连并从 receipts 找回；找不到则用同一 id 重发（台架幂等）。
        await this._reconnectDevice(deviceId);
        try {
          const read = await this.readDevice(deviceId, { after: 0 });
          const cached = (read.receipts ?? []).find((r) => r.id === id);
          if (cached) return cached;
        } catch (e) { this.log(`[bus] receipt readback failed: ${e.message}`); }
      }
    }
    throw lastErr ?? new Error(`device request failed: ${deviceId}`);
  }

  async _reconnectDevice(deviceId) {
    const old = this.channels.get(deviceId);
    try { old?.close(); } catch { /* noop */ }
    const ep = this.addresses.devices[deviceId];
    const ch = new Channel(deviceId, ep.mode, ep.port, {
      onEvent: (msg) => this._handleEnvelope(deviceId, msg),
      onClose: (did) => this.log(`[bus] device ${did} channel closed`),
      log: this.log,
    });
    await ch.connect();
    if (ep.mode === 'udp') await ch.request({ op: 'listen', id: `listen-${deviceId}-re-${Date.now()}` });
    else await ch.request({ op: 'hello', id: `hello-${deviceId}-re-${Date.now()}` });
    this.channels.set(deviceId, ch);
    await this.syncReads();
  }

  async close() {
    for (const ch of this.channels.values()) ch.close();
    this.controller?.close();
    this.started = false;
  }
}
