import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const host = '127.0.0.1';
const maxBytes = 8192;

export function encode(mode, message) {
  const bytes = Buffer.from(JSON.stringify(message), 'utf8');
  if (bytes.length > maxBytes) throw new RangeError('报文过长');
  if (mode === 'udp') return bytes;
  if (mode === 'line') return Buffer.concat([bytes, Buffer.from('\n')]);
  const head = Buffer.alloc(2);
  head.writeUInt16BE(bytes.length);
  return Buffer.concat([head, bytes]);
}

export function decoder(mode, receive) {
  if (mode === 'udp') return (bytes) => receive(JSON.parse(bytes.toString('utf8')));
  let pending = Buffer.alloc(0);
  return (data) => {
    pending = Buffer.concat([pending, data]);
    while (pending.length) {
      if (mode === 'binary' && pending.length < 2) return;
      const start = mode === 'binary' ? 2 : 0;
      const end = start ? start + pending.readUInt16BE(0) : pending.indexOf(10);
      if (end > maxBytes + start || (end < 0 && pending.length > maxBytes)) {
        throw new RangeError('报文过长');
      }
      if (end < 0 || pending.length < end + (start ? 0 : 1)) return;
      if (end > start) receive(JSON.parse(pending.subarray(start, end).toString('utf8')));
      pending = pending.subarray(end + (start ? 0 : 1));
    }
  };
}

async function transport(mode, receive) {
  if (mode === 'udp') {
    const socket = createSocket('udp4');
    const ports = new Set();
    socket.on('message', (bytes, peer) => {
      if (peer.address !== host) return;
      try {
        const message = JSON.parse(bytes.toString('utf8'));
        if (message.op === 'listen') ports.add(peer.port);
        receive(message, (response) => socket.send(encode(mode, response), peer.port, host),
          () => ports.delete(peer.port));
      } catch {
        // 忽略不能解析的本机数据报。
      }
    });
    socket.bind(0, host);
    await once(socket, 'listening');
    return {
      port: socket.address().port,
      broadcast(message) {
        for (const port of ports) socket.send(encode(mode, message), port, host);
      },
      disconnect() { ports.clear(); },
      close() { return new Promise((resolve) => socket.close(resolve)); },
    };
  }
  const peers = new Set();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => peers.delete(socket));
    const decode = decoder(mode, (message) =>
      receive(message, (response) => socket.write(encode(mode, response)), () => socket.destroy()));
    socket.on('data', (bytes) => {
      try { decode(bytes); } catch { socket.destroy(); }
    });
  });
  server.listen(0, host);
  await once(server, 'listening');
  return {
    port: server.address().port,
    broadcast(message) {
      for (const peer of peers) peer.write(encode(mode, message));
    },
    disconnect() { for (const peer of peers) peer.destroy(); },
    close() {
      this.disconnect();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function openBench(fixture) {
  let now = 0;
  let cursor = 0;
  const ports = new Map();
  const commandLog = [];

  for (const profile of fixture.devices) {
    const state = { boot: profile.boot, seq: 0, events: [], accepted: new Map(), online: true, loseAck: false };
    const port = await transport(profile.mode, (request, send, close) => {
      if (!state.online) {
        close();
        return;
      }
      const envelope = { id: request.id ?? null, device: profile.id, boot: state.boot };
      if (request.op === 'hello' || request.op === 'listen') {
        send({ ...envelope, type: 'hello', history: profile.history });
        return;
      }
      if (request.op === 'read') {
        const after = request.after ?? 0;
        const sameBoot = (request.boot ?? state.boot) === state.boot;
        const earliest = state.events[0]?.seq ?? state.seq + 1;
        send({ ...envelope, type: 'read', gap: !sameBoot || after + 1 < earliest,
          observations: sameBoot ? state.events.filter((event) => event.seq > after) : [],
          receipts: sameBoot ? [...state.accepted.values()] : [] });
        return;
      }
      if (typeof request.id !== 'string' || !request.id || typeof request.op !== 'string') {
        send({ ...envelope, type: 'invalid' });
        return;
      }
      if (state.accepted.has(request.id)) {
        send(state.accepted.get(request.id));
        return;
      }
      const accepted = { ...envelope, type: 'received', at: now };
      state.accepted.set(request.id, accepted);
      if (state.accepted.size > profile.receiptDepth) state.accepted.delete(state.accepted.keys().next().value);
      commandLog.push({ ...envelope, at: now, request });
      if (state.loseAck) {
        state.loseAck = false;
        close();
      } else {
        send(accepted);
      }
    });
    ports.set(profile.id, { state, port, profile });
  }

  function emit(at, device, kind, body) {
    const { state, port, profile } = ports.get(device);
    const event = { device, at, boot: state.boot, seq: ++state.seq, kind, body };
    state.events.push(event);
    if (state.events.length > profile.history) state.events.shift();
    if (state.online) port.broadcast(event);
  }

  const control = await transport('line', (message, send) => {
    const { op, device } = message;
    if (op === 'advance' && Number.isInteger(message.to) && message.to >= now) {
      while (cursor < fixture.events.length && fixture.events[cursor][0] <= message.to) emit(...fixture.events[cursor++]);
      now = message.to;
      send({ type: 'advanced', at: now });
      return;
    }
    if (op === 'commands') {
      send({ type: 'commands', commands: commandLog });
      return;
    }
    const endpoint = ports.get(device);
    if (!endpoint) {
      send({ type: 'unknown-device' });
      return;
    }
    const { state, port } = endpoint;
    switch (op) {
      case 'inject':
        if (typeof message.kind !== 'string' || !message.body || typeof message.body !== 'object') {
          send({ type: 'invalid' });
          return;
        }
        emit(now, device, message.kind, message.body);
        break;
      case 'drop-ack': state.loseAck = true; break;
      case 'offline': state.online = false; port.disconnect(); break;
      case 'online': state.online = true; break;
      case 'restart':
        state.boot += 1;
        state.seq = 0;
        state.events.length = 0;
        state.accepted.clear();
        state.loseAck = false;
        port.disconnect();
        break;
      default: send({ type: 'invalid' }); return;
    }
    send({ type: 'controlled', op, boot: state.boot, seq: state.seq });
  });

  return {
    addresses: { controller: control.port, devices: Object.fromEntries([...ports].map(
      ([id, endpoint]) => [id, { mode: endpoint.profile.mode, port: endpoint.port.port }])) },
    async close() {
      await control.close();
      await Promise.all([...ports.values()].map(({ port }) => port.close()));
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const input = process.argv[2] ?? new URL('../fixtures/scenario.json', import.meta.url);
  const bench = await openBench(JSON.parse(await readFile(input, 'utf8')));
  process.stdout.write(JSON.stringify(bench.addresses) + '\n');
  const stop = () => bench.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

