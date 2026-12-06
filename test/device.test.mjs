import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { decoder, encode, openBench } from '../tools/device.mjs';

const host = '127.0.0.1';
const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));
async function connect({ mode, port }) {
  const udp = mode === 'udp';
  const socket = udp ? createSocket('udp4') : createConnection({ host, port });
  const queue = [];
  socket.on(udp ? 'message' : 'data', decoder(mode, (message) => queue.push(message)));
  if (!udp) await once(socket, 'connect');
  return {
    socket,
    send(message) {
      const payload = encode(mode, message);
      if (udp) socket.send(payload, port, host);
      else {
        socket.write(payload.subarray(0, 1));
        socket.write(payload.subarray(1));
      }
    },
    async next() {
      const deadline = Date.now() + 1700;
      while (!queue.length && Date.now() < deadline) await new Promise((done) => setTimeout(done, 8));
      assert.ok(queue.length, '未收到台架反馈');
      return queue.shift();
    },
    close() { if (udp) socket.close(); else socket.destroy(); },
  };
}

test('现场设备资料可逐条用真实公布格式读写', () => {
  const modes = new Map(fixture.devices.map((endpoint) => [endpoint.id, endpoint.mode]));
  let previous = -1;
  for (const record of fixture.events) {
    assert.ok(record[0] >= previous && modes.has(record[1]));
    previous = record[0];
    const mode = modes.get(record[1]);
    const data = encode(mode, record);
    const actual = [];
    const read = decoder(mode, (message) => actual.push(message));
    if (mode === 'udp') read(data);
    else for (let i = 0; i < data.length; i += 7) read(data.subarray(i, i + 7));
    assert.deepEqual(actual, [record]);
  }
  assert.equal(typeof fixture.parameters, 'object');
});

test('收件丢失后可按代次回读，独立观察端能接收新事实', async () => {
  const bench = await openBench(fixture);
  const controls = await connect({ mode: 'line', port: bench.addresses.controller });
  const profile = fixture.devices.find(({ mode }) => mode === 'binary');
  const radio = fixture.devices.find(({ mode }) => mode === 'udp');
  const datagram = await connect(bench.addresses.devices[radio.id]);
  const openTarget = () => connect(bench.addresses.devices[profile.id]);
  let target = await openTarget();
  try {
    datagram.send({ op: 'listen', id: 'observe' });
    assert.equal((await datagram.next()).type, 'hello');
    controls.send({ op: 'drop-ack', device: profile.id });
    assert.equal((await controls.next()).type, 'controlled');
    const lost = once(target.socket, 'close');
    target.send({ id: 'onsite-16', op: 'observe' });
    await lost;
    target = await openTarget();
    target.send({ id: 'retained', op: 'read', boot: profile.boot });
    assert.equal((await target.next()).receipts[0].id, 'onsite-16');
    controls.send({ op: 'inject', device: radio.id, kind: 'measurement', body: { value: 81 } });
    assert.equal((await controls.next()).type, 'controlled');
    assert.deepEqual((await datagram.next()).body, { value: 81 });
    const boot = once(target.socket, 'close');
    controls.send({ op: 'restart', device: profile.id });
    assert.equal((await controls.next()).boot, profile.boot + 1);
    await boot;
    target = await openTarget();
    target.send({ id: 'old', op: 'read', boot: profile.boot });
    const response = await target.next();
    assert.equal(response.gap, true);
    assert.deepEqual(response.receipts, []);
  } finally {
    target.close();
    datagram.close();
    controls.close();
    await bench.close();
  }
});

