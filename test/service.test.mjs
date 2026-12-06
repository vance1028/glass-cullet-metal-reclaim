import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { openBench } from '../tools/device.mjs';
import { DeviceBus } from '../src/device-bus.mjs';
import { Ledger } from '../src/ledger.mjs';
import { SiteServer, syncPair } from '../src/site-server.mjs';
import { FieldService } from '../src/field-service.mjs';
import { auditFacts, convergenceReport } from '../src/audit.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));

async function postJson(url, route, body) {
  const res = await fetch(`${url}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* noop */ }
  return { status: res.status, json };
}

test('DeviceBus 真实联接五设备；drop-ack 丢件后可重连并从 receipts 幂等找回', async () => {
  const bench = await openBench(fixture);
  const bus = new DeviceBus(bench.addresses, { log: () => {} });
  try {
    await bus.start();
    // 普通业务请求到达 line 型 actuator，台架保存 received 并记录命令。
    const ack = await bus.sendDeviceRequest('actuator', { id: 'bus-ping-1', op: 'command', command: 'ping' });
    assert.equal(ack.type, 'received');
    assert.equal(ack.id, 'bus-ping-1');

    // 让下一条发往 binary 型 new 的业务请求丢 ack 并断连。
    await bus.controller.call({ id: 'ctl-drop-1', op: 'drop-ack', device: 'new' });
    const recovered = await bus.sendDeviceRequest('new', { id: 'recover-ack-1', op: 'observe', probe: true });
    assert.equal(recovered.type, 'received');
    assert.equal(recovered.id, 'recover-ack-1');

    const cmds = await bus.commands();
    assert.ok(cmds.commands.some((c) => c.request?.id === 'bus-ping-1'));
  } finally {
    await bus.close();
    await bench.close();
  }
});

test('Ledger JSONL 持久化：重启回放且合并幂等', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ledger-'));
  try {
    const l1 = new Ledger(dir, 'alloy');
    await l1.load();
    const f = await l1.append('alloy-signed-receipt', { batchId: 'X', mass: 1 });
    const l2 = new Ledger(dir, 'alloy');
    await l2.load();
    assert.equal(l2.facts.length, 1);
    assert.equal(l2.facts[0].id, f.id);

    const otherDir = await mkdtemp(path.join(tmpdir(), 'ledger-other-'));
    const g = new Ledger(otherDir, 'glass');
    await g.load();
    await g.append('glass-signed-receipt', { batchId: 'X', mass: 4 });
    const merged = await l2.merge(g.facts);
    assert.equal(merged.added, 1);
    const again = await l2.merge(g.facts);
    assert.equal(again.added, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('现场编排器 + 三站点 HTTP：滚筒罩流程、规则护栏、同步后审计无重叠', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'svc-'));
  const dataRoot = path.join(dir, 'sites');
  const bench = await openBench(fixture);
  const fieldLedger = new Ledger(path.join(dataRoot, 'field'), 'field');
  await fieldLedger.load();
  const fieldSite = await new SiteServer({ role: 'field', dataDir: path.join(dataRoot, 'field'), ledger: fieldLedger, port: 0 }).start();
  const alloySite = await new SiteServer({ role: 'alloy', dataDir: path.join(dataRoot, 'alloy'), port: 0 }).start();
  const glassSite = await new SiteServer({ role: 'glass', dataDir: path.join(dataRoot, 'glass'), port: 0 }).start();
  const svc = new FieldService({ batchId: 'T1', params: fixture.parameters, bench, ledger: fieldLedger, log: () => {} });
  try {
    await svc.start();
    await svc.driveTo(22);
    await svc.initialExplanation();
    const placed = await svc.placeCover('drum', { decisionBy: 'test' });
    assert.deepEqual(placed.procedure.netInterval, [5.2, 5.6]);
    const claim = await svc.jointClaim();
    assert.equal(claim.collectable.alloy.conservativeMass, 8.2);
    assert.equal(claim.collectable.glass.conservativeMass, 5);
    assert.ok(claim.unverifiedZones.length >= 2);

    await syncPair(fieldSite, alloySite.url);
    await syncPair(fieldSite, glassSite.url);

    const g = await postJson(glassSite.url, '/api/glass/receive', {
      batchId: 'T1', lotId: 'LOT-G-T1', regionId: 'R-IND-GLASS', mass: 5, receiptId: 'G-T1',
    });
    assert.equal(g.status, 200);

    const bad = await postJson(alloySite.url, '/api/alloy/receive', {
      batchId: 'T1', lotId: 'LOT-BAD', regionId: 'R-HANG', mass: 5, receiptId: 'A-BAD',
    });
    assert.equal(bad.status, 409);
    assert.match(bad.json.error, /滚筒实际净重凭证/);

    const a = await postJson(alloySite.url, '/api/alloy/receive', {
      batchId: 'T1', lotId: 'LOT-ALLOY-T1-DRUM', regionId: 'R-HANG', mass: 5.2,
      weighingRef: placed.procedure.recoveredFactId, receiptId: 'A-T1-DRUM',
    });
    assert.equal(a.status, 200);

    const shipG = await postJson(glassSite.url, '/api/shipment', { batchId: 'T1', lotId: 'LOT-G-T1', mass: 5, shipmentId: 'S-G1' });
    assert.equal(shipG.status, 200);
    const shipA = await postJson(alloySite.url, '/api/shipment', { batchId: 'T1', lotId: 'LOT-ALLOY-T1-DRUM', mass: 5.2, shipmentId: 'S-A1' });
    assert.equal(shipA.status, 200);
    // 超发必须被本端台账拒绝。
    const over = await postJson(glassSite.url, '/api/shipment', { batchId: 'T1', lotId: 'LOT-G-T1', mass: 9, shipmentId: 'S-G2' });
    assert.equal(over.status, 409);

    // 端上事实回同步到现场台账，并做完整两两收敛。
    await syncPair(alloySite, fieldSite.url);
    await syncPair(glassSite, fieldSite.url);
    await syncPair(alloySite, glassSite.url);
    await syncPair(glassSite, alloySite.url);
    await syncPair(fieldSite, alloySite.url);
    await syncPair(fieldSite, glassSite.url);
    const conv = convergenceReport([fieldLedger, alloySite.ledger, glassSite.ledger]);
    assert.ok(conv.converged, JSON.stringify(conv.missing));

    const audit = auditFacts(fieldLedger.facts, { batchId: 'T1' });
    assert.deepEqual(audit.violations, [], JSON.stringify(audit.violations));
    assert.equal(audit.ok, true);
    assert.deepEqual(audit.totals, { glass: 5, alloy: 5.2 });
    assert.equal(audit.overlaps.length, 0);

    const health = await fetch(`${alloySite.url}/api/health`).then((r) => r.json());
    assert.equal(health.role, 'alloy');
  } finally {
    await svc.close();
    await Promise.all([fieldSite.close(), alloySite.close(), glassSite.close()]);
    await bench.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('tools/site.mjs 可作为独立合金端进程启动并提供健康与签收 API', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'site-cli-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'site.mjs'), '--role', 'alloy', '--port', '0', '--data', path.join(dir, 'alloy')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let banner = null;
  try {
    const bannerLine = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('site.mjs 启动超时')), 10000);
      child.stdout.once('data', (chunk) => { clearTimeout(timer); resolve(chunk.toString().trim().split('\n')[0]); });
      child.stderr.on('data', () => {});
      child.on('exit', (code) => reject(new Error(`site.mjs 提前退出 code=${code}`)));
    });
    banner = JSON.parse(bannerLine);
    assert.equal(banner.role, 'alloy');
    const health = await fetch(`${banner.url}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    const r = await postJson(banner.url, '/api/alloy/receive', {
      batchId: 'CLI', lotId: 'LOT-CLI-PRIOR', regionId: 'R-PRIOR-METAL', mass: 2, priorVerified: true, receiptId: 'CLI-1',
    });
    assert.equal(r.status, 200);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit').catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('端到端 demo 子进程：两批演练+断线重连+归属审计全部通过并写出报告', { timeout: 180000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'demo-e2e-'));
  const reportPath = path.join(dir, 'report.json');
  const child = spawn(process.execPath, [
    path.join(ROOT, 'tools', 'demo.mjs'),
    '--data-root', path.join(dir, 'data'),
    '--report', reportPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString(); });
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('demo 超时\n' + stdout.slice(-2000) + stderr.slice(-2000))); }, 150000);
    child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.equal(code, 0, `demo 退出码 ${code}\nSTDOUT tail:\n${stdout.slice(-3000)}\nSTDERR:\n${stderr.slice(-2000)}`);
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.audits.B1.ok, true);
  assert.equal(report.audits.B2.ok, true);
  assert.equal(report.sync.convergence.converged, true);
  assert.equal(report.audits.B2.totals.glass, 11);
  assert.equal(report.audits.B2.totals.alloy, 2);
  assert.deepEqual(report.audits.B1.totals, { glass: 5, alloy: 8.2 });
  await rm(dir, { recursive: true, force: true });
});
