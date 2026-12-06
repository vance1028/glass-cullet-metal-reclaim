// 现场摄取与交割编排器：
//  - 经 DeviceBus 真实联接 old/new 两种感应头、UDP 滚筒码、actuator 槽口称重与 counter
//  - 推进合成时钟、回读代次、关联证据、生成/更正分拣说明
//  - 安排检查、执行唯一隔离罩的两条互斥流程、更换磁件
//  - 落现场台账事实、产出联合领取（可收量/目前位置/欠证区）

import { DeviceBus } from './device-bus.mjs';
import { correlate, makeSortingExplanation } from './correlate.mjs';
import { evaluateCover, buildJointClaim, batchQuantities } from './policy.mjs';
import { fmt, I } from './intervals.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class FieldService {
  /**
   * @param {object} o
   * @param {string} o.batchId
   * @param {object} o.params fixture.parameters
   * @param {object} o.bench openBench() 返回值（含 addresses/close）
   * @param {import('./ledger.mjs').Ledger} o.ledger 现场端台账
   * @param {(msg:string)=>void} [o.log]
   */
  constructor({ batchId, params, bench, ledger, log = () => {} }) {
    this.batchId = batchId;
    this.params = { ...params, __batchId: batchId };
    this.bench = bench;
    this.ledger = ledger;
    this.log = log;
    this.bus = new DeviceBus(bench.addresses, {
      onObservation: (env) => { this._onObservation(env).catch((e) => this.log(`observation persist failed: ${e.message}`)); },
      onGap: (device, res) => {
        this.ledger.append('read-gap', { batchId, device, gap: true, boot: res.boot }, { clock: this.clock }).catch(() => {});
      },
      log,
    });
    this.observations = [];
    this.corr = null;
    this.clock = 0;
    this.coverSide = null;
    this.coverDecision = null;
    this.explanation = null;
    this.lastClaim = null;
    this.settlement = {};
    this.started = false;
  }

  async start() {
    await this.bus.start();
    this.started = true;
    this._reCorrelate();
    await this._persistRegistry('start');
    return this;
  }

  async close() {
    await this.bus.close();
  }

  async _onObservation(env) {
    const key = `${env.device}:${env.boot}:${env.seq}`;
    if (this._obsKeys?.has(key)) return;
    this._obsKeys ??= new Set();
    this._obsKeys.add(key);
    this.observations.push(env);
    await this.ledger.append('observation-ingested', {
      batchId: this.batchId,
      device: env.device, at: env.at, boot: env.boot, seq: env.seq,
      kind: env.kind, body: env.body,
    }, { clock: env.at });
    this._reCorrelate();
  }

  _reCorrelate() {
    this.corr = correlate(this.params, this.observations);
    this._applyWorkflowState();
    return this.corr;
  }

  // 关联会随新观测重建区域；已执行流程的实测结果必须在每次重建后重新盖回，
  // 否则滚筒侧实际净重会被传感势量区间覆盖。
  _applyWorkflowState() {
    const hang = this.corr?.regions.find((r) => r.id === 'R-HANG');
    const net = this.settlement?.alloy?.netInterval;
    if (hang && Array.isArray(net)) {
      hang.measured = I(net[0], net[1]);
      hang.mass = I(net[0], net[1]); // 实际从磁辊取下的净重优先于势量估计
      hang.position.state = 'removed-to-drum-side-tray';
    }
  }

  async _persistRegistry(reason) {
    if (!this.corr) this._reCorrelate();
    const regions = this.corr.regions.map((r) => ({
      id: r.id, identity: r.identity, side: r.side,
      mass: r.mass ?? r.net ?? r.gross ?? null,
      position: r.position ?? null, claimable: !!r.claimable,
    }));
    return this.ledger.append('batch-registry', { batchId: this.batchId, reason, regions }, { clock: this.clock });
  }

  // 推进时钟并把截至 to 的夹具来件全部收齐（bus 内做当代次回读）。
  async driveTo(to) {
    const res = await this.bus.advance(to);
    this.clock = Number.isInteger(res?.at) ? res.at : Math.trunc(to);
    await sleep(15); // 让广播泵/异步落账收尾
    this._reCorrelate();
    return { clock: this.clock, corr: this.corr };
  }

  // 在指定场景时刻注入一条物理观察（台架契约：操作员提供物理观察）。
  async injectAt(at, device, kind, body) {
    if (at > this.clock) await this.driveTo(at);
    const res = await this.bus.inject(device, kind, body);
    this.clock = res?.seq != null ? this.clock : this.clock;
    await sleep(15);
    this._reCorrelate();
    return this.corr;
  }

  // 初始分拣说明 v1（可被后来旧观测更正为 v2）。
  async initialExplanation() {
    this._reCorrelate();
    this.explanation = makeSortingExplanation(this.corr, 1, null, 'initial');
    const fact = await this.ledger.append('sorting-explanation', { batchId: this.batchId, explanation: this.explanation }, { clock: this.clock });
    return { explanation: this.explanation, factId: fact.id };
  }

  // 后来一条旧头观测 -> 更正分拣说明；只新增修订事实，不动任何签收。
  async correctWithLateOld({ at, phase, window, strength = [0.8, 1.6], reason = 'late-old-aggregate-boundary' } = {}) {
    await this.injectAt(at ?? this.clock + 2, 'old', 'pulse', { sensor: 'old', phase, window, strength });
    const prevId = this.explanation?.id ?? null;
    this.explanation = makeSortingExplanation(this.corr, (this.explanation?.revision ?? 1) + 1, prevId, reason);
    const fact = await this.ledger.append('sorting-explanation', { batchId: this.batchId, explanation: this.explanation }, { clock: this.clock });
    return { explanation: this.explanation, factId: fact.id };
  }

  // 安排检查：向 actuator 发工单命令（台架 commands 可查），并注入检查物理观察。
  async recordInspection({ at, finding, workOrderId = `INSP-${this.batchId}-${Date.now()}` } = {}) {
    const t = at ?? this.clock;
    if (t > this.clock) await this.driveTo(t);
    const command = await this.bus.sendDeviceRequest('actuator', {
      op: 'command', command: 'inspect', batchId: this.batchId, workOrderId,
    });
    await this.injectAt(this.clock, 'sensor', 'inspection', {
      workOrderId, finding: finding ?? 'weak-magnetic-flake-and-early-slot-box',
      coverAvailable: this.params.cover?.one ?? 1,
      positions: ['drum', 'outlet'],
    });
    const fact = await this.ledger.append('inspection', {
      batchId: this.batchId, workOrderId, finding: finding ?? null,
      equipmentAckId: command?.id ?? null,
    }, { clock: this.clock });
    await this._persistRegistry('inspection');
    return { workOrderId, factId: fact.id, clock: this.clock };
  }

  evaluateCover() {
    this._reCorrelate();
    return evaluateCover(this.params);
  }

  // 当班决定并执行唯一罩位。
  async placeCover(side, { decisionBy = 'shift-lead', reason = '' } = {}) {
    if (side !== 'drum' && side !== 'outlet') throw new Error(`罩位必须是 drum|outlet，收到 ${side}`);
    const evaluation = this.evaluateCover();
    const option = evaluation.options.find((o) => o.side === side);
    if (!option) throw new Error(`评估中没有罩位 ${side}`);
    this.coverSide = side;
    this.coverDecision = { side, decisionBy, reason, at: this.clock, evaluated: evaluation.recommended };

    await this.ledger.append('cover-placed', {
      batchId: this.batchId, side, one: this.params.cover?.one ?? 1, decisionBy, reason,
      recommendedByEngine: evaluation.recommended,
    }, { clock: this.clock });
    await this.bus.sendDeviceRequest('actuator', {
      op: 'command', command: 'place-cover', batchId: this.batchId, side,
    });

    const q = batchQuantities(this.params);
    const mins = side === 'drum' ? q.coverMinutes.drumMins : q.coverMinutes.outletMins;
    if (Number.isInteger(mins)) await this.driveTo(this.clock + mins);

    let procedure = null;
    if (side === 'drum') {
      // 滚筒侧定量卸出：侧盘实际称重（操作员物理观察经 actuator bin 来件）。
      const sp = this.params.staged ?? {};
      await this.bus.inject('actuator', 'bin', {
        location: 'side', gross: sp.sideGross, tare: sp.sideTrayTare, stage: 'weighed',
        note: '隔离罩在滚筒侧，定量卸出弱磁挂片后侧盘称重',
      });
      await sleep(15);
      const nextRotation = Math.max(0, ...this.corr.drumCodes.map((d) => d.rotation ?? 0)) + 1;
      await this.bus.inject('sensor', 'drum', { rotation: nextRotation, direction: 1, actual: 'discharged', material: 'metal' });
      await sleep(15);
      this._reCorrelate();

      const sideTray = [...this.corr.trays].reverse().find((t) => t.location === 'side');
      const net = sideTray?.net ?? q.sideRemovalNet;
      const booked = net.lo; // 合金按实际净重的保守下界办理
      const recovered = await this.ledger.append('alloy-recovered', {
        batchId: this.batchId,
        regionId: 'R-HANG',
        lotId: `LOT-ALLOY-${this.batchId}-DRUM`,
        bookedMass: booked,
        netInterval: [net.lo, net.hi],
        weighingRef: sideTray?.evidenceKey ?? null,
        weighing: { location: 'side', gross: [sideTray?.gross.lo ?? sp.sideGross[0], sideTray?.gross.hi ?? sp.sideGross[1]], tare: sp.sideTrayTare ?? 0, net: [net.lo, net.hi] },
        removedFromDrum: true,
        coverSide: 'drum',
      }, { clock: this.clock });
      // 实际称重回填挂片区：此后以实际净重为准，传感势量不再用于合金入账。
      const hang = this.corr.regions.find((r) => r.id === 'R-HANG');
      if (hang) { hang.measured = net; hang.mass = net; hang.position.state = 'removed-to-drum-side-tray'; }
      procedure = { kind: 'drum-quantitative-discharge', netInterval: [net.lo, net.hi], bookedConservative: booked, recoveredFactId: recovered.id };
      this.settlement.alloy = { ...procedure };
    } else {
      // 出口侧隔离再次落下的物料：罩捕获称重 + 残余最坏夹杂核算。
      const risk = q.releaseRisk;
      await this.bus.inject('actuator', 'bin', {
        location: 'outlet-cover',
        gross: [Math.min(q.outletTrapMin, risk.hi), risk.hi],
        stage: 'captured',
        note: '出口隔离罩捕获再次落下的物料',
      });
      await sleep(15);
      this._reCorrelate();
      const residualWc = Math.max(0, risk.hi - Math.min(q.outletTrapMin, risk.hi));
      const clean = Math.max(0, q.glassTrayNet.lo - residualWc);
      procedure = {
        kind: 'outlet-cover-isolation',
        capturedConservative: Math.min(q.outletTrapMin, risk.hi),
        residualWorstMetal: Math.round(residualWc * 1000) / 1000,
        cleanGlassConservative: Math.round(clean * 1000) / 1000,
        meetsLimit: residualWc <= q.glassMetalMax,
      };
      this.settlement.glassOutlet = procedure;
    }

    await this.ledger.append('cover-procedure', { batchId: this.batchId, side, procedure }, { clock: this.clock });
    await this._persistRegistry(`cover-${side}`);
    return { side, clock: this.clock, option, procedure };
  }

  // 更换磁件（磁券/磁罩元件）。碎片归属与凭证不随零件更换改变。
  async replaceMagnet({ oldPartId = 'MAG-COUPON-01', newPartId = 'MAG-COUPON-02', reason = '当班拆检后更换弱磁元件' } = {}) {
    await this.bus.sendDeviceRequest('actuator', {
      op: 'command', command: 'replace-magnet', batchId: this.batchId, oldPartId, newPartId,
    });
    await this.bus.inject('actuator', 'maintenance', {
      action: 'replace-magnetic-coupon', oldPartId, newPartId,
      coverSide: this.coverSide,
      retainedRegionId: this.coverSide === 'outlet' ? 'R-HANG' : null,
      note: reason,
    });
    await sleep(15);
    const fact = await this.ledger.append('magnet-replaced', {
      batchId: this.batchId, oldPartId, newPartId, reason,
      coverSide: this.coverSide,
      // 出口罩路径：旧磁件连同仍挂碎片转入原凭证明确的合金去向等待再试；
      // 滚筒罩路径：碎片已定量卸出，旧磁件清空后更换。
      oldPartMaterialDisposition: this.coverSide === 'outlet'
        ? 'with-retained-fragment-to-alloy-voucher-hold-await-retest'
        : 'empty-after-quantitative-discharge',
      attributionUnchanged: true,
    }, { clock: this.clock });
    return { factId: fact.id, oldPartId, newPartId };
  }

  // 一条新的联合领取：可收量、目前位置、欠证区缺一不可。
  async jointClaim() {
    if (!this.coverSide) throw new Error('联合领取前必须先明确唯一隔离罩的罩位并执行对应流程');
    this._reCorrelate();
    const report = buildJointClaim(this.params, this.corr, this.coverSide, this.settlement);
    const fact = await this.ledger.append('joint-claim', { batchId: this.batchId, report }, { clock: this.clock });
    this.lastClaim = { ...report, factId: fact.id };
    await this._persistRegistry('joint-claim');
    return this.lastClaim;
  }

  async ingestNow() {
    await this.bus.syncReads();
    this._reCorrelate();
    await this._persistRegistry('manual-ingest');
    return this.snapshot();
  }

  snapshot() {
    return {
      batchId: this.batchId,
      clock: this.clock,
      coverSide: this.coverSide,
      observationCount: this.observations.length,
      segmentCount: this.corr?.segments.length ?? 0,
      regionCount: this.corr?.regions.length ?? 0,
      zoneCount: this.corr?.zones.length ?? 0,
      zones: this.corr?.zones ?? [],
      lastClaim: this.lastClaim,
    };
  }

  // 台架收到的设备命令（用于证明动作真正发到了设备）。
  async benchCommands() {
    const res = await this.bus.commands();
    return res.commands ?? [];
  }
}

export { fmt };
