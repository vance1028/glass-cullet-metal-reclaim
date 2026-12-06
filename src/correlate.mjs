// 现场来件关联：把两台感应器、滚筒码、槽口/出口称重与计数器收件
// 关联成物理片段（episode）、物料区（region）与欠证区（unverified zone）。
//
// 关键约定（与 docs/terminals.md 的契约一致）：
// - old（line）旧头只给“一段总量 + 击穿边界”：一条 pulse 就是一个聚合段，
//   不能拆出独立片段，phase 是该聚合段对应的滚筒相位码。
// - new（binary）新式端按实际磁位 phase 与物理时间 window 给独立片段，
//   lane==='outlet' 表示出口车道。
// - drum（udp）给 rotation 滚筒码与 actual（grain/retained/discharged…）。
// - bin（actuator）是槽口/出口/侧盘的实际称重；receipt（counter）只是收件，
//   没有质量，不能当作实收净重。
// - parameters.slot = [phaseLo, phaseHi] 是槽口可接料的滚筒相位弧；
//   phaseMod 缺省取 slot[1]+1（合成相位码一圈）。

import { I, netInterval, fmt } from './intervals.mjs';

export const PHASE_MOD_DEFAULT = 44;

export function phaseArc(params) {
  const slot = params?.slot ?? [18, 43];
  return { lo: slot[0], hi: slot[1], mod: params?.phaseMod ?? slot[1] + 1 };
}

// 相位是否落在槽口接料弧内（支持跨 0 的弧；本夹具弧不跨 0）。
export function inSlotArc(phase, arc) {
  if (typeof phase !== 'number') return false;
  if (arc.lo <= arc.hi) return phase >= arc.lo && phase <= arc.hi;
  return phase >= arc.lo || phase <= arc.hi;
}

// 从相位 from 到 to（按时间先后）扫过的相位弧，处理跨圈回绕。
export function sweptArc(from, to, arc) {
  if (typeof from !== 'number' || typeof to !== 'number') return null;
  if (to >= from) return { from, to, wrap: false, codes: to - from };
  return { from, to, wrap: true, codes: arc.mod - from + to };
}

function byAt(a, b) {
  return (a.at ?? 0) - (b.at ?? 0);
}

/**
 * 关联一批观测。
 * @param {object} params fixture.parameters
 * @param {Array} observations 设备观测信封 {device,at,boot,seq,kind,body}
 * @returns {{segments:object[], trays:object[], notes:object[], drumCodes:object[],
 *            episodes:object[], regions:object[], zones:object[], issues:string[]}}
 */
export function correlate(params, observations) {
  const arc = phaseArc(params);
  const issues = [];
  const obs = [...observations].sort(byAt);

  const segments = [];
  const trays = [];
  const notes = [];
  const drumCodes = [];

  for (const env of obs) {
    const b = env.body ?? {};
    if (env.kind === 'pulse') {
      const isOld = env.device === 'old';
      segments.push({
        id: `seg-${env.device}-${env.boot}-${env.seq}`,
        source: env.device,
        head: isOld ? 'old-aggregate' : 'new-fragment',
        at: env.at,
        boot: env.boot,
        seq: env.seq,
        phase: typeof b.phase === 'number' ? b.phase : null,
        window: Array.isArray(b.window) ? [b.window[0], b.window[1]] : null,
        strength: Array.isArray(b.strength) ? [b.strength[0], b.strength[1]] : null,
        lane: b.lane ?? null,
        inSlotArc: inSlotArc(b.phase, arc),
        evidenceKey: `${env.device}:${env.boot}:${env.seq}`,
      });
    } else if (env.kind === 'drum') {
      drumCodes.push({
        id: `drum-${env.boot}-${env.seq}`,
        at: env.at,
        boot: env.boot,
        seq: env.seq,
        rotation: b.rotation ?? null,
        direction: typeof b.direction === 'number' ? b.direction : 1,
        actual: b.actual ?? null,
        material: b.material ?? null,
        potential: Array.isArray(b.potential) ? I(b.potential[0], b.potential[1]) : null,
        evidenceKey: `${env.device}:${env.boot}:${env.seq}`,
      });
    } else if (env.kind === 'bin') {
      const gross = Array.isArray(b.gross) ? I(b.gross[0], b.gross[1]) : I(b.gross ?? 0, b.gross ?? 0);
      const tare = b.tare == null ? null : (Array.isArray(b.tare) ? I(b.tare[0], b.tare[1]) : I(b.tare, b.tare));
      trays.push({
        id: `tray-${env.device}-${env.boot}-${env.seq}`,
        at: env.at,
        boot: env.boot,
        seq: env.seq,
        location: b.location ?? 'unknown',
        stage: b.stage ?? null,
        gross,
        tare,
        net: tare ? netInterval([gross.lo, gross.hi], [tare.lo, tare.hi]) : null,
        tareMissing: b.tare == null,
        note: b.note ?? null,
        evidenceKey: `${env.device}:${env.boot}:${env.seq}`,
      });
    } else if (env.kind === 'receipt') {
      notes.push({
        id: `note-${env.device}-${env.boot}-${env.seq}`,
        at: env.at,
        boot: env.boot,
        seq: env.seq,
        receiver: b.receiver ?? null,
        lot: b.lot ?? null,
        material: b.material ?? null,
        phase: b.phase ?? null,
        // 契约：accepted 只是收件；出口计数晚半轮，不能当同期归属或净重。
        intakeOnly: true,
        lateHalfTurn: true,
        evidenceKey: `${env.device}:${env.boot}:${env.seq}`,
      });
    }
  }

  // ---- 片段归并为物理事件段（episode）----
  const slotSegments = segments.filter((s) => s.inSlotArc);
  const outletSegments = segments.filter((s) => s.lane === 'outlet' || (s.phase != null && !s.inSlotArc));

  const slotTrays = trays.filter((t) => t.location === 'lower');
  const glassTrays = trays.filter((t) => t.location === 'glass');
  const sideTrays = trays.filter((t) => t.location === 'side');
  const coverTrays = trays.filter((t) => t.location === 'outlet-cover');

  const episodes = [];
  if (slotSegments.length || slotTrays.length) {
    const first = slotSegments[0]?.at ?? slotTrays[0]?.at ?? 0;
    const last = Math.max(...slotSegments.map((s) => s.at), ...slotTrays.map((t) => t.at));
    episodes.push({
      id: 'EP-SLOT-CATCH',
      kind: 'slot-arc-catch',
      atRange: [first, last],
      phases: slotSegments.map((s) => s.phase).filter((p) => p != null),
      segments: slotSegments.map((s) => s.id),
      trays: slotTrays.map((t) => t.id),
      linked: slotTrays.length > 0,
      description: '相位落在槽口接料弧内的感应段，与槽口盒实际接料称重关联',
    });
  }
  if (outletSegments.length || glassTrays.length) {
    const first = outletSegments[0]?.at ?? glassTrays[0]?.at ?? 0;
    const last = Math.max(...outletSegments.map((s) => s.at), ...glassTrays.map((t) => t.at));
    const fromPhase = slotSegments.at(-1)?.phase ?? outletSegments[0]?.phase;
    const toPhase = outletSegments.at(-1)?.phase ?? outletSegments[0]?.phase;
    episodes.push({
      id: 'EP-OUTLET-RELEASE',
      kind: 'cross-turn-outlet-release',
      atRange: [first, last],
      phasePath: sweptArc(fromPhase, toPhase, arc),
      segments: outletSegments.map((s) => s.id),
      trays: glassTrays.map((t) => t.id),
      counterNotes: notes.filter((n) => n.phase === 'held' || n.receiver === 'alloy').map((n) => n.id),
      description: '跨轮释放并走到出口车道的片段；旧头聚合边界与槽口早搬使其位置/身份未完全闭合',
    });
  }

  // ---- 物料区（region）注册表 ----
  const p = params;
  const regions = [];
  const stock = p.stock ?? {};

  regions.push({
    id: 'R-IND-GLASS',
    identity: 'glass-verified',
    side: 'glass',
    mass: I(stock.independentGlass ?? 0, stock.independentGlass ?? 0),
    provenance: 'independent-verified-stock',
    position: { where: 'glass-stock', state: 'verified' },
    claimable: true,
  });

  regions.push({
    id: 'R-PRIOR-METAL',
    identity: 'metal-verified',
    side: 'alloy',
    mass: I(stock.oldMetalHeld ?? (p.prior?.mass ?? 0), stock.oldMetalHeld ?? (p.prior?.mass ?? 0)),
    provenance: 'prior-confirmed-same-spec',
    lot: p.prior?.lot ?? notes.find((n) => n.receiver === 'alloy')?.lot ?? 'prior',
    countsTowardOrder: p.prior?.countsTowardOrder ?? true,
    position: { where: 'alloy-destination', state: 'held-confirmed' },
    claimable: true,
    // 硬规则：它是前次凭证的同规格合金，不能顶替本次尚挂碎片。
    substitutesCurrentHang: false,
  });

  const hangCode = drumCodes.find((d) => d.actual === 'retained' && d.material === 'metal');
  const hangPotential = hangCode?.potential ?? (stock.unknownHang ? I(stock.unknownHang[0], stock.unknownHang[1]) : null);
  regions.push({
    id: 'R-HANG',
    identity: 'metal-weak-magnetic-hang',
    side: 'alloy-pending',
    massEstimate: hangPotential,
    mass: hangPotential ? I(hangPotential.lo, hangPotential.hi) : null,
    provenance: hangCode ? `drum-code:${hangCode.id}` : 'parameters.stock.unknownHang',
    position: { where: 'magnetic-drum', state: 'hung', rotation: hangCode?.rotation ?? null },
    drumCodeId: hangCode?.id ?? null,
    measured: null, // 滚筒侧定量卸出称重后由 workflow 回填
    claimable: false, // 只有实际从磁辊取下并净重称重后才可办合金实收
  });

  if (glassTrays[0]) {
    const t = glassTrays[0];
    regions.push({
      id: 'R-GLASS-OUT',
      identity: 'glass-outlet-receipt-with-inclusion',
      side: 'glass',
      trayId: t.id,
      gross: t.gross,
      tare: t.tare,
      net: t.net ?? netInterval([p.staged?.glassGross?.[0] ?? t.gross.lo, p.staged?.glassGross?.[1] ?? t.gross.hi],
        p.staged?.glassTrayTare ?? 0),
      position: { where: 'outlet-glass-bin', location: t.location, stage: t.stage },
      claimable: 'conservative-after-worst-case',
    });
  }

  if (slotTrays[0]) {
    const t = slotTrays[0];
    regions.push({
      id: 'R-SLOT-LOWER',
      identity: 'slot-mouth-catch-box-early-staged',
      side: 'mixed-pending-inspection',
      trayId: t.id,
      gross: t.gross,
      tare: t.tare,
      net: t.net,
      position: { where: 'staged-slot-box', location: t.location, stage: t.stage, removedEarly: t.stage === 'staged' },
      claimable: false,
      note: '槽被提前搬走，盒内物料需安排检查/复验后才能分拣交割',
    });
  }

  for (const t of sideTrays) {
    regions.push({
      id: `R-SIDE-${t.id}`,
      identity: 'drum-side-quantitative-removal',
      side: 'alloy',
      trayId: t.id,
      gross: t.gross,
      tare: t.tare,
      net: t.net,
      position: { where: 'drum-side-tray', stage: t.stage },
      claimable: true,
      linkedHang: 'R-HANG',
    });
  }

  for (const t of coverTrays) {
    regions.push({
      id: `R-COVER-OUT-${t.id}`,
      identity: 'outlet-cover-isolated-release',
      side: 'mixed-isolated',
      trayId: t.id,
      gross: t.gross,
      tare: t.tare,
      net: t.net,
      position: { where: 'outlet-cover', stage: t.stage },
      claimable: false,
    });
  }

  // ---- 欠证区 ----
  const zones = [];
  const risk = p.capability?.grossRiskBeforeCapture ?? stock.unknownHang ?? [0, 0];
  const outletEp = episodes.find((e) => e.id === 'EP-OUTLET-RELEASE');
  if (outletEp) {
    zones.push({
      id: 'U-OUTLET-CROSSTURN',
      kind: 'same-rotation-unverified-position',
      episodeId: outletEp.id,
      timeWindow: outletEp.atRange,
      phasePath: outletEp.phasePath,
      massRisk: I(risk[0], risk[1]),
      reason: '正在释放的同一轮走了槽口弧外位置；旧头只有聚合边界、槽口盒已提前搬走，'
        + '该段不能用滚筒合金净重抵扣出口玻璃夹杂',
      blocks: ['alloy-offset', 'glass-full-without-proof'],
    });
  }
  const lower = regions.find((r) => r.id === 'R-SLOT-LOWER');
  if (lower?.position.removedEarly) {
    zones.push({
      id: 'U-SLOT-EARLY-REMOVAL',
      kind: 'early-removed-slot-box',
      regionId: 'R-SLOT-LOWER',
      gross: lower.gross,
      reason: '槽被提前搬走，后来的旧观测可更正分拣说明，但盒内实物的领取签收以领取端事实为准',
      blocks: ['re-sort-before-inspection'],
    });
  }
  const hang = regions.find((r) => r.id === 'R-HANG');
  if (hang && hang.position.state === 'hung' && !regions.some((r) => r.linkedHang === 'R-HANG')) {
    zones.push({
      id: 'U-HANG-CURRENT',
      kind: 'current-fragment-still-on-magnet',
      regionId: 'R-HANG',
      massRisk: hang.mass,
      reason: '本次弱磁片仍挂在磁件上；前次确认的同规格合金不能代替它',
      blocks: ['current-alloy-receipt'],
    });
  }

  if (!segments.some((s) => s.head === 'new-fragment')) issues.push('缺少新式端独立片段读取');
  if (!segments.some((s) => s.head === 'old-aggregate')) issues.push('缺少旧头聚合段/击穿边界');
  if (!drumCodes.some((d) => d.actual === 'retained')) issues.push('缺少滚筒 retained 码，挂片只能按参数风险估计');

  return { arc, segments, trays, notes, drumCodes, episodes, regions, zones, issues, fmt };
}

// 生成（或更正）分拣说明。说明是可修订的解释，不是交割事实。
export function makeSortingExplanation(corr, revision, previousId = null, trigger = 'initial') {
  const slotEp = corr.episodes.find((e) => e.id === 'EP-SLOT-CATCH');
  const outEp = corr.episodes.find((e) => e.id === 'EP-OUTLET-RELEASE');
  const hang = corr.regions.find((r) => r.id === 'R-HANG');
  const lower = corr.regions.find((r) => r.id === 'R-SLOT-LOWER');
  const lines = [];
  if (revision === 1) {
    lines.push(`旧头聚合段与新式片段在槽口相位弧${fmt(corr.arc)}内重合（${slotEp?.phases?.join('/') ?? '—'}），`
      + `槽口盒实际接料称重 ${lower ? fmt(lower.gross) : '—'} gross，初步归为槽口 caught 段。`);
    if (hang) lines.push(`滚筒码 rotation=${hang.position.rotation} 报告 retained metal，势量 ${fmt(hang.mass)}，暂记为滚筒挂片待查。`);
    if (outEp) lines.push(`出口车道另有跨轮片段（相位路径 ${JSON.stringify(outEp.phasePath ?? null)}），与出口玻璃盘关联，归属待证。`);
  } else {
    const lateOld = corr.segments.filter((s) => s.head === 'old-aggregate').at(-1);
    lines.push(`后来的旧头观测 ${lateOld ? `at=${lateOld.at} phase=${lateOld.phase} window=${JSON.stringify(lateOld.window)}` : '—'} `
      + '给出新的聚合击穿边界，表明同一聚合段边界跨过回绕并延伸到出口侧；');
    lines.push('先前把提前搬走的槽口盒当作封闭净玻璃段的说明更正为：槽口段与出口跨轮释放属同一条释放链，'
      + '分拣说明按物理片段重画；已发生的领取签收事实不变。');
  }
  return {
    id: `EXPL-SORT-R${revision}`,
    revision,
    supersedes: previousId,
    trigger,
    text: lines.join(' '),
    evidence: [...new Set([
      ...corr.segments.map((s) => s.evidenceKey),
      ...corr.trays.map((t) => t.evidenceKey),
      ...corr.drumCodes.map((d) => d.evidenceKey),
      ...corr.notes.map((n) => n.evidenceKey),
    ])],
  };
}
