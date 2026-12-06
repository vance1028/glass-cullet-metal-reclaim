#!/usr/bin/env node
// 独立站点进程：
//   node tools/site.mjs --role alloy --port 8801 --data var/alloy
//   node tools/site.mjs --role glass --port 8802 --data var/glass
//   node tools/site.mjs --role field --port 8800 --data var/field \
//        --fixture fixtures/scenario.json
// field 角色带 --fixture 时会同时启动合成台架并挂接 FieldService 的现场工作流 HTTP 路由。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SiteServer } from '../src/site-server.mjs';
import { Ledger } from '../src/ledger.mjs';
import { FieldService } from '../src/field-service.mjs';
import { openBench } from './device.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function args(argv) {
  const a = { role: 'field', port: 0, data: null, fixture: null, attach: null, batchId: 'B1' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--role') a.role = argv[++i];
    else if (argv[i] === '--port') a.port = Number(argv[++i]);
    else if (argv[i] === '--data') a.data = argv[++i];
    else if (argv[i] === '--fixture') a.fixture = argv[++i];
    else if (argv[i] === '--attach') a.attach = argv[++i];
    else if (argv[i] === '--batch') a.batchId = argv[++i];
  }
  if (!['field', 'alloy', 'glass'].includes(a.role)) throw new Error(`未知 role: ${a.role}`);
  if (a.attach && a.role !== 'field') throw new Error('--attach 只用于 field 角色');
  a.data = a.data ?? path.join(ROOT, 'var', a.role);
  return a;
}

async function main() {
  const a = args(process.argv.slice(2));
  const ledger = new Ledger(a.data, a.role);
  let bench = null;
  let field = null;
  if (a.role === 'field' && a.fixture) {
    const fixturePath = path.isAbsolute(a.fixture) ? a.fixture : path.join(ROOT, a.fixture);
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
    bench = await openBench(fixture);
    field = new FieldService({ batchId: a.batchId, params: fixture.parameters, bench, ledger, log: (m) => console.error(`[field] ${m}`) });
    await field.start();
  } else if (a.role === 'field' && a.attach) {
    // 联接单独启动的 `npm run fixture`：把它首行公布的地址 JSON 存成文件后 --attach 读入。
    const bannerText = await readFile(path.isAbsolute(a.attach) ? a.attach : path.join(ROOT, a.attach), 'utf8');
    const addresses = JSON.parse(bannerText.trim().split('\n')[0]);
    bench = { addresses, close: async () => {} };
    // 外部台架没有 parameters 文件时，用 scenario.json 的参数作为业务配置（设备地址以 banner 为准）。
    const scenario = JSON.parse(await readFile(path.join(ROOT, 'fixtures', 'scenario.json'), 'utf8'));
    field = new FieldService({ batchId: a.batchId, params: scenario.parameters, bench, ledger, log: (m) => console.error(`[field] ${m}`) });
    await field.start();
  }
  const server = await new SiteServer({ role: a.role, dataDir: a.data, port: a.port, ledger, field, log: (m) => console.error(`[site:${a.role}] ${m}`) }).start();
  const banner = {
    role: a.role,
    url: server.url,
    port: server.port,
    dataDir: a.data,
    ...(bench ? { bench: bench.addresses } : {}),
    routes: ['GET /api/health', 'GET /api/ledger', 'GET /api/audit', 'POST /api/sync',
      'POST /api/glass/receive', 'POST /api/alloy/receive', 'POST /api/shipment',
      ...(field ? ['POST /api/field/advance', 'POST /api/field/inspect', 'POST /api/field/cover/evaluate',
        'POST /api/field/cover/place', 'POST /api/field/magnet/replace', 'POST /api/field/joint-claim'] : [])],
  };
  process.stdout.write(JSON.stringify(banner) + '\n');
  const stop = async () => {
    await server.close().catch(() => {});
    await field?.close().catch(() => {});
    await bench?.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => { console.error(err); process.exit(1); });
