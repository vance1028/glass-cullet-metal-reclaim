#!/usr/bin/env node
// 端到端现场交割演练（无第三方依赖）：
//   1. 启动合成台架 A（fixtures/scenario.json， canonical 批次 B1）与台架 B（fixtures/batch2.json，新批次 B2）
//   2. 启动三个真实 HTTP 站点：field / alloy / glass，各有独立持久台账目录
//   3. B1：真实联接两种感应头+滚筒 -> 收齐来件 -> 分拣说明 v1 -> 两边先签收独立已有份额
//      -> 后来旧观测更正说明 v2（签收哈希不变）-> 检查 -> 唯一罩装滚筒侧 -> 定量卸出称重
//      -> 合金可追实收与联合领取 -> 更换磁件 -> 两端签收/发货 -> 同步对账
//   4. B2（另一批）：罩装出口侧，先交符合界限的净料组；随后断开同步链路，
//      各端按已持份额在本地真正登记签收与发货（含规则拒绝演示），
//      重新联网多轮同步 -> 三端收敛 -> 审计实际金属/玻璃归属不重叠
//   5. 写出 reports/demo-report.json，任何不变量失败则退出码 1。

import { readFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { openBench } from './device.mjs';
import { Ledger, factHash } from '../src/ledger.mjs';
import { SiteServer, syncPair } from '../src/site-server.mjs';
import { FieldService } from '../src/field-service.mjs';
import { auditFacts, convergenceReport } from '../src/audit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const args = { dataRoot: path.join(ROOT, 'var', 'demo'), report: path.join(ROOT, 'reports', 'demo-report.json'), keepData: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--data-root') args.dataRoot = argv[++i];
    else if (argv[i] === '--report') args.report = argv[++i];
    else if (argv[i] === '--keep-data') args.keepData = true;
  }
  return args;
}

const log = (...a) => console.log(...a);
const steps = [];
function step(msg) { steps.push(msg); log(`\n▶ ${msg}`); }
function ok(msg) { log(`  ✔ ${msg}`); }
function info(msg) { log(`  · ${msg}`); }

async function postJson(url, route, body) {
  const res = await fetch(`${url}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* noop */ }
  return { status: res.status, json };
}

async function getJson(url, route) {
  const res = await fetch(`${url}${route}`);
  return { status: res.status, json: await res.json() };
}

// 开一个“马上关闭”的监听端口，用来制造真实的连接失败（断线探测）。
async function closedPort() {
  const srv = createServer();
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function signoffHashes(ledger, batchId) {
  const out = {};
  for (const f of ledger.facts) {
    if (f.batchId !== batchId) continue;
    if (f.type === 'glass-signed-receipt' || f.type === 'alloy-signed-receipt') {
      out[f.payload.receiptId ?? f.id] = factHash(f);
    }
  }
  return out;
}

async function convergeAll(servers) {
  const [field, alloy, glass] = servers;
  const rounds = [];
  rounds.push(await syncPair(field, alloy.url));
  rounds.push(await syncPair(field, glass.url));
  rounds.push(await syncPair(alloy, glass.url));
  rounds.push(await syncPair(glass, alloy.url));
  rounds.push(await syncPair(field, alloy.url));
  rounds.push(await syncPair(field, glass.url));
  return rounds;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  const report = { ok: false, startedAt, node: process.version, batches: {}, sync: null, audits: {}, errors: [] };

  if (!args.keepData) await rm(args.dataRoot, { recursive: true, force: true });
  await mkdir(path.join(args.dataRoot, 'sites'), { recursive: true });
  await mkdir(path.dirname(args.report), { recursive: true });

  const fixture1 = JSON.parse(await readFile(path.join(ROOT, 'fixtures', 'scenario.json'), 'utf8'));
  const fixture2 = JSON.parse(await readFile(path.join(ROOT, 'fixtures', 'batch2.json'), 'utf8'));

  const bench1 = await openBench(fixture1);
  const bench2 = await openBench(fixture2);
  log(`台架 A 控制口 ${bench1.addresses.controller}，设备 ${JSON.stringify(Object.fromEntries(Object.entries(bench1.addresses.devices).map(([k, v]) => [k, v.port])))}`);
  log(`台架 B 控制口 ${bench2.addresses.controller}，设备 ${JSON.stringify(Object.fromEntries(Object.entries(bench2.addresses.devices).map(([k, v]) => [k, v.port])))}`);

  // 三个真实 HTTP 站点，各自独立台账目录。
  const fieldLedger = new Ledger(path.join(args.dataRoot, 'sites', 'field'), 'field');
  await fieldLedger.load();
  const fieldSite = await new SiteServer({ role: 'field', dataDir: path.join(args.dataRoot, 'sites', 'field'), ledger: fieldLedger, port: 0, log }).start();
  const alloySite = await new SiteServer({ role: 'alloy', dataDir: path.join(args.dataRoot, 'sites', 'alloy'), port: 0, log }).start();
  const glassSite = await new SiteServer({ role: 'glass', dataDir: path.join(args.dataRoot, 'sites', 'glass'), port: 0, log }).start();
  const sites = [fieldSite, alloySite, glassSite];
  log(`站点端口 field=${fieldSite.port} alloy=${alloySite.port} glass=${glassSite.port}（均为 127.0.0.1 真实 HTTP）`);

  const b1 = new FieldService({ batchId: 'B1', params: fixture1.parameters, bench: bench1, ledger: fieldLedger, log });
  const b2 = new FieldService({ batchId: 'B2', params: fixture2.parameters, bench: bench2, ledger: fieldLedger, log });
  await b1.start();
  await b2.start();

  try {
    // ================= B1：canonical 场景，罩装滚筒侧 =================
    step('B1 收齐 scenario.json 截至 t=22 的全部现场来件（旧头/新式头/滚筒/槽口/玻璃盘/计数器）');
    await b1.driveTo(22);
    info(`关联出 ${b1.corr.segments.length} 个感应段、${b1.corr.regions.length} 个物料区、${b1.corr.zones.length} 个欠证区`);
    const explV1 = await b1.initialExplanation();
    ok(`分拣说明 v1 已落台账：${explV1.explanation.id}`);

    step('B1 联网分发上下文；两边先领取“独立已有的部分”（玻璃 5、前次已确认合金 3）');
    await convergeAll(sites);
    const gIndep = await postJson(glassSite.url, '/api/glass/receive', {
      batchId: 'B1', lotId: 'LOT-G-B1-INDEP', regionId: 'R-IND-GLASS', mass: 5,
      receiptId: 'GLASS-RCP-B1-INDEP', by: '玻璃生产端·签收员',
      basis: '独立已验净玻璃库存，符合玻璃 partial=5 订单',
    });
    assertApi(gIndep, '玻璃端签收独立 5');
    ok(`玻璃端真实签收 5（receipt ${gIndep.json.fact.payload.receiptId}，origin=${gIndep.json.fact.origin}）`);
    const mPrior = await postJson(alloySite.url, '/api/alloy/receive', {
      batchId: 'B1', lotId: 'LOT-M-B1-PRIOR', regionId: 'R-PRIOR-METAL', mass: 3,
      priorVerified: true, receiptId: 'ALLOY-RCP-B1-PRIOR', by: '合金回收端·验收员',
      basis: '前次确认同规格合金 3，计金属订单进度，但不顶替本次挂片',
    });
    assertApi(mPrior, '合金端签收前次 3');
    ok('合金端确认前次已持合金 3（priorVerified）');
    await convergeAll(sites);
    const hashesBefore = signoffHashes(fieldLedger, 'B1');
    info(`更正前 B1 签收哈希：${JSON.stringify(hashesBefore)}`);

    step('B1 槽已提前搬走（t=16 staged）；t=23 后来一条旧头聚合观测，更正先前分拣说明');
    const correction = await b1.correctWithLateOld({ at: 23, phase: 5, window: [22, 23], strength: [0.9, 1.6] });
    ok(`分拣说明更正为 ${correction.explanation.id}（supersedes ${correction.explanation.supersedes}）`);
    const hashesAfter = signoffHashes(fieldLedger, 'B1');
    const immutabilityKept = JSON.stringify(hashesBefore) === JSON.stringify(hashesAfter);
    if (!immutabilityKept) throw new Error('签收事实在说明更正后发生变化');
    ok('领取端签收事实哈希前后一致（更正只新增 explanation 修订）');
    report.b1 = report.b1 ?? {};
    report.b1.signoffHashesBefore = hashesBefore;
    report.b1.signoffHashesAfter = hashesAfter;
    report.b1.signoffImmutable = immutabilityKept;

    step('B1 安排当班检查（向 actuator 发 inspect 工单并注入检查物理观察）');
    const insp = await b1.recordInspection({ at: 24, finding: '滚筒 rotation=1 仍有弱磁金属挂片，势量[2,6.2]；提前搬走的 lower 槽盒[9,13]gross 待复验' });
    ok(`检查工单 ${insp.workOrderId} 已发设备并落台账`);

    step('B1 评估唯一隔离罩的两个互斥罩位（区间保守对账）');
    const eval1 = b1.evaluateCover();
    for (const opt of eval1.options) {
      info(`${opt.side === 'drum' ? '滚筒侧' : '出口侧'}：${opt.name}`);
      if (opt.alloy) info(`  合金覆盖(保守)=${opt.alloy.orderCoverageConservative ?? opt.alloy.priorHeld}，订单=${opt.alloy.order.level}`);
      if (opt.glass) info(`  玻璃可收(保守)=${opt.glass.deliverableNow ?? opt.glass.totalCollectableConservative}，订单=${opt.glass.order.level}，界限合格=${opt.glass.meetsNextStationLimit ?? opt.glass.outletQualified}`);
    }
    info(`引擎客观推荐=${eval1.recommended}；罩位是当班人工决定（只有一个罩）`);

    step('B1 当班决定：罩装滚筒侧 —— 定量卸出挂片，保住合金单可追实收');
    const placed1 = await b1.placeCover('drum', {
      decisionBy: '当班拆检负责人',
      reason: '滚筒侧可定量卸出并取得侧盘实际净重；前次3+保守净重5.2=8.2≥金属full 8；出口未证组保留欠证',
    });
    ok(`滚筒侧流程完成于场景时钟 t=${placed1.clock}（claimAt=${fixture1.parameters.claimAt}）`);
    info(`侧盘实际净重区间 ${JSON.stringify(placed1.procedure.netInterval)}，保守入账 ${placed1.procedure.bookedConservative}`);

    step('B1 更换磁件（旧磁券清空后更换；碎片归属凭证不变）');
    const mag1 = await b1.replaceMagnet({ oldPartId: 'MAG-COUPON-A1', newPartId: 'MAG-COUPON-A2' });
    ok(`磁件已更换 ${mag1.oldPartId} -> ${mag1.newPartId}`);

    step('B1 出具新的联合领取（必须含可收量/目前位置/欠证区）');
    const claim1 = await b1.jointClaim();
    report.b1.claim = claim1;
    ok(`联合领取 ${claim1.factId}：玻璃可收 ${claim1.collectable.glass.conservativeMass}（${claim1.collectable.glass.orderStatus.level}），`
      + `合金可收覆盖 ${claim1.collectable.alloy.conservativeMass}（${claim1.collectable.alloy.orderStatus.level}），欠证区 ${claim1.unverifiedZones.length} 个`);
    info(`欠证区：${claim1.unverifiedZones.map((z) => z.id).join(', ')}`);

    step('B1 联网交割：现场凭证同步 -> 合金端按滚筒净重签收本次碎片 -> 各端发货');
    await convergeAll(sites);
    const drumSign = await postJson(alloySite.url, '/api/alloy/receive', {
      batchId: 'B1', lotId: 'LOT-ALLOY-B1-DRUM', regionId: 'R-HANG', mass: 5.2,
      weighingRef: placed1.procedure.recoveredFactId,
      receiptId: 'ALLOY-RCP-B1-DRUM', by: '合金回收端·验收员',
      basis: '滚筒侧隔离罩定量卸出，侧盘 gross[6.2,6.6]-tare1=净重[5.2,5.6]，按保守下界 5.2 办实收',
    });
    assertApi(drumSign, '合金端签收本次滚筒净重 5.2');
    ok(`合金端签收本次挂片实际净重 5.2（凭证 ${placed1.procedure.recoveredFactId}）`);
    const shipG1 = await postJson(glassSite.url, '/api/shipment', { batchId: 'B1', lotId: 'LOT-G-B1-INDEP', mass: 5, destination: '玻璃生产线·下一工位', shipmentId: 'SHP-G-B1-01' });
    assertApi(shipG1, '玻璃独立 5 发货');
    const shipM1a = await postJson(alloySite.url, '/api/shipment', { batchId: 'B1', lotId: 'LOT-M-B1-PRIOR', mass: 3, destination: '合金回收厂·精炼', shipmentId: 'SHP-M-B1-01' });
    assertApi(shipM1a, '合金前次 3 发货');
    const shipM1b = await postJson(alloySite.url, '/api/shipment', { batchId: 'B1', lotId: 'LOT-ALLOY-B1-DRUM', mass: 5.2, destination: '合金回收厂·精炼', shipmentId: 'SHP-M-B1-02' });
    assertApi(shipM1b, '合金本次 5.2 发货');
    await convergeAll(sites);
    const audit1 = auditFacts(fieldLedger.facts, { batchId: 'B1' });
    report.audits.B1 = audit1;
    if (!audit1.ok) throw new Error(`B1 审计未通过：${JSON.stringify(audit1.violations, null, 2)}`);
    ok(`B1 归属审计通过：玻璃入账 ${audit1.totals.glass}，合金入账 ${audit1.totals.alloy}，重叠 ${audit1.overlaps.length}`);

    // ================= B2：新批次，罩装出口侧 + 断线离线 =================
    step('B2 接入新批次 fixture（另一台合成台架、另一套参数与事件）');
    await b2.start();
    await b2.driveTo(22);
    info(`B2 关联出 ${b2.corr.segments.length} 段、${b2.corr.regions.length} 区、${b2.corr.zones.length} 欠证区`);
    await b2.initialExplanation();
    await b2.correctWithLateOld({ at: 23, phase: 5, window: [22, 23], strength: [0.9, 1.5] });
    await b2.recordInspection({ at: 24, finding: 'B2 弱磁挂片势量[1.5,3.5]；出口跨轮片段 phase=2 在槽口弧[10,30]外' });

    step('B2 评估罩位：出口罩可把残余最坏夹杂压到 0.5 ≤ 界限 1.2，玻璃满单可成');
    const eval2 = b2.evaluateCover();
    const outOpt = eval2.options.find((o) => o.side === 'outlet');
    info(`出口方案：捕获保守 ${outOpt.glass.capturedConservative}，残余最坏夹杂 ${outOpt.glass.outletWorstInclusionAfterCapture}，`
      + `净料保守 ${outOpt.glass.outletCleanConservative} + 独立 ${outOpt.glass.independentNow} = ${outOpt.glass.totalCollectableConservative}，订单=${outOpt.glass.order.level}`);
    if (!outOpt.feasible || !outOpt.glass.meetsNextStationLimit) throw new Error('B2 出口罩方案不满足界限');

    step('B2 当班决定：唯一罩装出口侧，先交符合下一工位界限的一组净料；滚筒挂片留原凭证去向等再试');
    const placed2 = await b2.placeCover('outlet', {
      decisionBy: '当班拆检负责人',
      reason: '出口隔离再次落下物料；玻璃 4+(7.5-0.5)=11≥full10；合金本轮仅有前次2，挂片不抵扣、不顶替',
    });
    ok(`出口罩流程完成于 t=${placed2.clock}；${JSON.stringify(placed2.procedure)}`);
    await b2.replaceMagnet({ oldPartId: 'MAG-COUPON-B7', newPartId: 'MAG-COUPON-B8' });
    await b2.driveTo(fixture2.parameters.claimAt);
    const claim2 = await b2.jointClaim();
    report.b2 = report.b2 ?? {};
    report.b2.claim = claim2;
    ok(`B2 联合领取：玻璃可收 ${claim2.collectable.glass.conservativeMass}（${claim2.collectable.glass.orderStatus.level}），`
      + `合金 ${claim2.collectable.alloy.conservativeMass}（${claim2.collectable.alloy.orderStatus.level}，本次挂片待再试）`);

    step('B2 联网状态下把批次凭证/台账同步到合金端与玻璃端（各端据此持有“已有份额”）');
    await convergeAll(sites);
    const heldBeforeCut = {
      alloyB2: alloySite.ledger.query({ batchId: 'B2' }).length,
      glassB2: glassSite.ledger.query({ batchId: 'B2' }).length,
    };
    info(`断线前各端持有的 B2 事实数：${JSON.stringify(heldBeforeCut)}`);
    if (heldBeforeCut.alloyB2 < 3 || heldBeforeCut.glassB2 < 3) throw new Error('断线前凭证未分发到两端');

    step('B2 断开同步链路（对一个已关闭端口发起真实同步，记录 ECONNREFUSED）');
    const deadPort = await closedPort();
    let linkError = null;
    try {
      await syncPair(fieldSite, `http://127.0.0.1:${deadPort}`);
    } catch (err) {
      linkError = { code: err?.cause?.code ?? err.code ?? 'SYNC_FAILED', message: err.message };
    }
    if (!linkError) throw new Error('预期的断线同步失败没有发生');
    await fieldLedger.append('link-event', { batchId: 'B2', phase: 'down', probePeerPort: deadPort, error: linkError }, { clock: b2.clock });
    ok(`同步探测真实失败并记录：${linkError.code}`);
    report.b2.linkDown = linkError;

    step('B2 断线期间：玻璃端按已持份额本地登记实际接收与发货（不依赖现场）');
    const glassIndep2 = await postJson(glassSite.url, '/api/glass/receive', {
      batchId: 'B2', lotId: 'LOT-G-B2-INDEP', regionId: 'R-IND-GLASS', mass: 4,
      receiptId: 'GLASS-RCP-B2-IND', by: '玻璃生产端·签收员（离线）',
    });
    assertApi(glassIndep2, 'B2 玻璃端离线签收独立 4');
    const glassOut2 = await postJson(glassSite.url, '/api/glass/receive', {
      batchId: 'B2', lotId: 'LOT-G-B2-OUTLET', regionId: 'R-GLASS-OUT', mass: 7,
      worstMetalBound: 0.5, metalLimit: 1.2, receiptId: 'GLASS-RCP-B2-OUT', by: '玻璃生产端·签收员（离线）',
      basis: '出口罩隔离后残余最坏夹杂0.5≤1.2；出口实收净重[7.5,7.7]按最坏量扣减后保守净料7.0',
    });
    assertApi(glassOut2, 'B2 玻璃端离线签收出口净料 7.0');
    const shipG2a = await postJson(glassSite.url, '/api/shipment', { batchId: 'B2', lotId: 'LOT-G-B2-INDEP', mass: 4, destination: '玻璃生产线·下一工位', shipmentId: 'SHP-G-B2-IND' });
    assertApi(shipG2a, 'B2 玻璃独立 4 离线发货');
    const shipG2b = await postJson(glassSite.url, '/api/shipment', { batchId: 'B2', lotId: 'LOT-G-B2-OUTLET', mass: 7, destination: '玻璃生产线·下一工位', shipmentId: 'SHP-G-B2-OUT' });
    assertApi(shipG2b, 'B2 玻璃净料 7.0 离线发货');
    ok('玻璃端本地台账已持久化 2 份签收 + 2 批发货');

    step('B2 断线期间：合金端只办理已确认的前次份额 2；本次挂片无滚筒净重凭证，拒绝入账');
    const alloyPrior2 = await postJson(alloySite.url, '/api/alloy/receive', {
      batchId: 'B2', lotId: 'LOT-M-B2-PRIOR', regionId: 'R-PRIOR-METAL', mass: 2,
      priorVerified: true, receiptId: 'ALLOY-RCP-B2-PRIOR', by: '合金回收端·验收员（离线）',
    });
    assertApi(alloyPrior2, 'B2 合金端离线签收前次 2');
    const shipM2 = await postJson(alloySite.url, '/api/shipment', { batchId: 'B2', lotId: 'LOT-M-B2-PRIOR', mass: 2, destination: '合金回收厂·精炼', shipmentId: 'SHP-M-B2-PRIOR' });
    assertApi(shipM2, 'B2 合金前次 2 离线发货');
    // 规则护栏：没有滚筒称重凭证的本次挂片不能办合金实收；出口未证区也不能记合金。
    const rejectedNoWeight = await postJson(alloySite.url, '/api/alloy/receive', {
      batchId: 'B2', lotId: 'LOT-ALLOY-B2-HANG', regionId: 'R-HANG', mass: 3.5,
      receiptId: 'ALLOY-RCP-B2-HANG-BAD', by: '合金回收端·验收员（离线）',
    });
    const rejectedOutlet = await postJson(alloySite.url, '/api/alloy/receive', {
      batchId: 'B2', lotId: 'LOT-ALLOY-B2-OUT', regionId: 'R-COVER-OUTLET-X', mass: 3,
      weighingRef: 'fake', receiptId: 'ALLOY-RCP-B2-OUT-BAD', by: '合金回收端·验收员（离线）',
    });
    report.b2.ruleGuards = [
      { case: 'hang-without-drum-weight', status: rejectedNoWeight.status, error: rejectedNoWeight.json?.error },
      { case: 'outlet-zone-as-alloy', status: rejectedOutlet.status, error: rejectedOutlet.json?.error },
    ];
    if (rejectedNoWeight.status !== 409 || rejectedOutlet.status !== 409) {
      throw new Error('规则护栏未按预期拒绝违规合金签收');
    }
    ok('两条违规合金签收均被 HTTP 409 拒绝（无净重凭证 / 出口未证区）');
    await fieldLedger.append('rule-guard', { batchId: 'B2', rejected: report.b2.ruleGuards }, { clock: b2.clock });

    step('B2 重新联网：三端多轮同步，日志幂等合并收敛');
    const syncRounds = await convergeAll(sites);
    const conv = convergenceReport([fieldLedger, alloySite.ledger, glassSite.ledger]);
    report.sync = { rounds: syncRounds.map((r) => ({ peer: r.peer, localAdded: r.localMerged.added })), convergence: conv };
    if (!conv.converged) throw new Error(`三端未收敛：${JSON.stringify(conv.missing)}`);
    ok(`三端收敛：共同事实 ${conv.totalFacts} 条，各端 ${conv.perSite.map((p) => `${p.site}=${p.facts}`).join(' ')}`);

    step('重新联网后审计 B2 实际金属与玻璃归属（合并台账）');
    const audit2 = auditFacts(fieldLedger.facts, { batchId: 'B2' });
    report.audits.B2 = audit2;
    if (!audit2.ok) throw new Error(`B2 审计未通过：${JSON.stringify(audit2.violations, null, 2)}`);
    ok(`B2 归属审计通过：玻璃签收 ${audit2.totals.glass}（4+7），合金签收 ${audit2.totals.alloy}（前次2；本次挂片未入账），重叠 ${audit2.overlaps.length}`);

    // 全局审计（两批合计）
    const auditAll = auditFacts(fieldLedger.facts);
    report.audits.ALL = { ok: auditAll.ok, violations: auditAll.violations, totals: auditAll.totals, overlaps: auditAll.overlaps };
    if (!auditAll.ok) throw new Error(`全局审计未通过：${JSON.stringify(auditAll.violations, null, 2)}`);

    // 设备命令确实到达台架
    const commands1 = await b1.benchCommands();
    const commands2 = await b2.benchCommands();
    report.equipmentCommands = {
      B1: commands1.filter((c) => c.request?.command).map((c) => ({ device: c.device, command: c.request.command, at: c.at })),
      B2: commands2.filter((c) => c.request?.command).map((c) => ({ device: c.device, command: c.request.command, at: c.at })),
    };
    info(`台架收到的设备命令 B1=${report.equipmentCommands.B1.length} 条，B2=${report.equipmentCommands.B2.length} 条`);

    report.ok = true;
    report.finishedAt = new Date().toISOString();
  } catch (err) {
    report.ok = false;
    report.errors.push({ message: err.message, stack: err.stack?.split('\n').slice(0, 6).join('\n') });
    log('\n✗ 演练失败：', err.message);
  } finally {
    await writeFile(args.report, JSON.stringify(report, null, 2), 'utf8');
    log(`\n报告已写入 ${args.report}`);
    await b1.close().catch(() => {});
    await b2.close().catch(() => {});
    await Promise.all(sites.map((s) => s.close().catch(() => {})));
    await bench1.close().catch(() => {});
    await bench2.close().catch(() => {});
  }

  // 控制台摘要
  log('\n================ 交割演练摘要 ================');
  for (const [bid, c] of [['B1', report.b1?.claim], ['B2', report.b2?.claim]]) {
    if (!c) continue;
    log(`${bid} 罩位=${c.coverSide}`);
    log(`  玻璃可收量=${c.collectable.glass.conservativeMass} kg（订单 ${c.collectable.glass.orderStatus.level}）：${c.collectable.glass.basis}`);
    log(`  合金可收覆盖=${c.collectable.alloy.conservativeMass} kg（订单 ${c.collectable.alloy.orderStatus.level}）：${c.collectable.alloy.basis}`);
    log(`  目前位置=${c.positions.filter((p) => p.location).map((p) => `${p.regionId}@${p.location}`).join('；')}`);
    log(`  欠证区=${c.unverifiedZones.map((z) => z.id).join('、') || '无'}`);
  }
  if (report.audits?.B1) log(`B1 审计 ok=${report.audits.B1.ok} 玻璃=${report.audits.B1.totals.glass} 合金=${report.audits.B1.totals.alloy} 重叠=${report.audits.B1.overlaps.length}`);
  if (report.audits?.B2) log(`B2 审计 ok=${report.audits.B2.ok} 玻璃=${report.audits.B2.totals.glass} 合金=${report.audits.B2.totals.alloy} 重叠=${report.audits.B2.overlaps.length}`);
  if (report.sync?.convergence) log(`三端收敛=${report.sync.convergence.converged} 事实数=${report.sync.convergence.totalFacts}`);
  log(`总体结果：${report.ok ? 'PASS ✅' : 'FAIL ❌'}`);
  process.exit(report.ok ? 0 : 1);
}

function assertApi(resp, label) {
  if (resp.status < 200 || resp.status >= 300 || resp.json?.ok === false) {
    throw new Error(`${label} 失败：HTTP ${resp.status} ${JSON.stringify(resp.json)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
