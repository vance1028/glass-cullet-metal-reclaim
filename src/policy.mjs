// 当班唯一隔离罩的决策与联合领取计算。
// 两条互斥路径都用区间保守对账，规则直接来自现场契约：
//  1) 罩在滚筒侧：定量卸出 -> 侧盘实际净重 = 合金可追实收；前次确认合金只计订单进度，
//     不能顶替本次挂片；出口夹杂仍按最坏量挂欠证。
//  2) 罩在出口侧：隔离再次落下的物料 -> 残余最坏夹杂 <= 下一工位界限时，
//     出口净料组可先交；滚筒挂片留在原凭证去向等再试，本轮不办合金净重。
//  两条路径都允许先取独立已有的玻璃 5（参数）与前次已确认合金 3（参数）。

import { I, add, sub, fmt, covers, round3 } from './intervals.mjs';

export function batchQuantities(params) {
  const s = params.staged ?? {};
  const stock = params.stock ?? {};
  const glassNet = sub(I(s.glassGross?.[0] ?? 0, s.glassGross?.[1] ?? 0), I(s.glassTrayTare ?? 0, s.glassTrayTare ?? 0));
  const sideNet = sub(I(s.sideGross?.[0] ?? 0, s.sideGross?.[1] ?? 0), I(s.sideTrayTare ?? 0, s.sideTrayTare ?? 0));
  const risk = I(...(params.capability?.grossRiskBeforeCapture ?? stock.unknownHang ?? [0, 0]));
  return {
    independentGlass: stock.independentGlass ?? 0,
    priorMetal: stock.oldMetalHeld ?? params.prior?.mass ?? 0,
    glassTrayNet: glassNet,                 // 出口实收净重区间（玻璃+夹杂）
    sideRemovalNet: sideNet,                // 滚筒侧定量卸出净重区间
    releaseRisk: risk,                      // 捕获前再次落下片段的最坏质量
    glassMetalMax: params.thresholds?.glassMetalMax ?? Infinity,
    outletTrapMin: params.capability?.outletTrapsAtLeast ?? 0,
    orders: params.orders ?? { glass: { full: 0, partial: 0 }, metal: { full: 0, partial: 0 } },
    coverMinutes: params.cover ?? {},
    claimAt: params.claimAt ?? null,
  };
}

function orderStatus(coveredConservative, quota) {
  if (coveredConservative + 1e-9 >= quota.full) return { level: 'full', quota: quota.full };
  if (coveredConservative + 1e-9 >= quota.partial) return { level: 'partial', quota: quota.partial };
  return { level: 'none', quota: quota.partial };
}

/**
 * 评估两种罩位。纯函数，不写状态。
 * @returns {{options: object[], recommended: string, rationale: string}}
 */
export function evaluateCover(params) {
  const q = batchQuantities(params);

  // ---- 方案 A：罩装滚筒侧 ----
  const drumAlloyBooked = q.sideRemovalNet.lo; // 实际从磁辊取下的净重，保守取下界入账
  const drumAlloyCoverage = q.priorMetal + drumAlloyBooked;
  const drumGlassWc = q.releaseRisk.hi;        // 出口未被罩隔离，最坏夹杂不扣减
  const drumGlassClean = Math.max(0, q.glassTrayNet.lo - drumGlassWc);
  const drum = {
    side: 'drum',
    name: '隔离罩装滚筒侧',
    durationClock: q.coverMinutes.drumMins ?? null,
    actions: [
      '在滚筒侧安装唯一隔离罩',
      `按滚筒侧流程运行至少 ${q.coverMinutes.drumMins ?? '?'} 个场景时间单位定量卸出挂片`,
      `侧盘称重 gross ${fmt(I(...(params.staged?.sideGross ?? [0, 0])))} − 皮重 ${params.staged?.sideTrayTare ?? 0}，`
        + `实际净重区间 ${fmt(q.sideRemovalNet)}`,
      '以实际净重办理本次合金单的可追实收，并更换磁件',
    ],
    alloy: {
      currentBatchReceipt: { interval: q.sideRemovalNet, bookedConservative: round3(drumAlloyBooked), basis: '侧盘实际净重（gross−tare），不使用传感势量' },
      priorHeld: q.priorMetal,
      orderCoverageConservative: round3(drumAlloyCoverage),
      order: orderStatus(drumAlloyCoverage, q.orders.metal),
      traceable: true,
    },
    glass: {
      independentNow: q.independentGlass,
      outletWorstInclusion: round3(drumGlassWc),
      outletCleanConservativeUnverified: round3(drumGlassClean),
      outletQualified: drumGlassWc <= q.glassMetalMax,
      deliverableNow: q.independentGlass, // 出口组未证，不能按净料交付
      order: orderStatus(q.independentGlass, q.orders.glass),
      note: '出口实收仍含同一轮未证位置释放的最坏夹杂；不能用滚筒合金净重抵扣',
    },
    feasible: true,
  };
  if (drumAlloyCoverage >= q.orders.metal.full) drum.fulfills = ['metal-full'];
  else if (drumAlloyCoverage >= q.orders.metal.partial) drum.fulfills = ['metal-partial'];
  else drum.fulfills = ['none'];

  // ---- 方案 B：罩装出口侧 ----
  const capturedLo = Math.min(q.outletTrapMin, q.releaseRisk.hi); // 罩至少 trap 这么多
  const outletResidualWc = Math.max(0, q.releaseRisk.hi - capturedLo); // 过罩后残余最坏夹杂
  const outletGlassClean = Math.max(0, q.glassTrayNet.lo - outletResidualWc);
  const outletGlassTotal = q.independentGlass + outletGlassClean;
  const outlet = {
    side: 'outlet',
    name: '隔离罩装出口侧',
    durationClock: q.coverMinutes.outletMins ?? null,
    actions: [
      '在出口侧安装唯一隔离罩，隔离再次落下的物料',
      `按出口流程运行至少 ${q.coverMinutes.outletMins ?? '?'} 个场景时间单位`,
      `罩捕获能力至少 ${q.outletTrapMin}，捕获风险段区间 ${fmt(q.releaseRisk)}`,
      `过罩后残余最坏夹杂 ${round3(outletResidualWc)} ≤ 下一工位界限 ${q.glassMetalMax}，出口净料组可先交`,
      '滚筒挂片不动，随原凭证明确的合金去向留存，等下轮再试',
    ],
    glass: {
      independentNow: q.independentGlass,
      outletWorstInclusionAfterCapture: round3(outletResidualWc),
      capturedConservative: round3(capturedLo),
      outletCleanConservative: round3(outletGlassClean),
      totalCollectableConservative: round3(outletGlassTotal),
      meetsNextStationLimit: outletResidualWc <= q.glassMetalMax,
      order: orderStatus(outletGlassTotal, q.orders.glass),
      deliverableNow: round3(outletGlassTotal),
    },
    alloy: {
      currentBatchReceipt: null,
      priorHeld: q.priorMetal,
      orderCoverageConservative: q.priorMetal,
      order: orderStatus(q.priorMetal, q.orders.metal),
      traceable: false,
      note: '本次尚挂磁罩的碎片不办净重；前次同规格合金不得顶替；实物留在原凭证去向等再试',
    },
    fulfills: outletGlassTotal >= q.orders.glass.full ? ['glass-full']
      : outletGlassTotal >= q.orders.glass.partial ? ['glass-partial'] : ['none'],
    feasible: outletResidualWc <= q.glassMetalMax,
  };

  // 推荐只做“满单覆盖数”的客观比较；最终罩位是当班人工决定（物理上只有一个罩）。
  const score = (opt) => {
    let s = 0;
    if (opt.alloy?.order?.level === 'full' || opt.glass?.order?.level === 'full') s += 2;
    if (opt.alloy?.order?.level === 'partial' || opt.glass?.order?.level === 'partial') s += 1;
    if (opt.feasible) s += 1;
    return s;
  };
  const recommended = score(drum) >= score(outlet) ? 'drum' : 'outlet';
  return {
    quantities: q,
    options: [drum, outlet],
    recommended,
    decisionRequired: '罩只有一个，placeCover 必须由当班明确选择；服务不会替人把同一罩同时算到两边。',
  };
}

/**
 * 生成一条新的联合领取说明：必须真正给出 可收量 / 目前位置 / 欠证区。
 * @param {object} params 批次参数
 * @param {object} corr correlate() 结果
 * @param {string} coverSide 已执行的罩位 'drum'|'outlet'
 * @param {object} [settlement] workflow 回填的实际称重/签收
 */
export function buildJointClaim(params, corr, coverSide, settlement = {}) {
  const ev = evaluateCover(params);
  const opt = ev.options.find((o) => o.side === coverSide);
  if (!opt) throw new Error(`未知罩位: ${coverSide}`);
  const q = ev.quantities;

  const collectable = {
    glass: {
      unit: 'kg',
      orderQuota: q.orders.glass,
      ...(coverSide === 'outlet'
        ? {
            conservativeMass: opt.glass.deliverableNow,
            fromIndependentStock: q.independentGlass,
            fromOutletCleanGroup: opt.glass.outletCleanConservative,
            worstMetalBound: opt.glass.outletWorstInclusionAfterCapture,
            meetsNextStationLimit: opt.glass.meetsNextStationLimit,
            orderStatus: opt.glass.order,
          }
        : {
            conservativeMass: opt.glass.deliverableNow,
            fromIndependentStock: q.independentGlass,
            fromOutletCleanGroup: 0,
            outletHeldCleanLowerBound: opt.glass.outletCleanConservativeUnverified,
            worstMetalBound: opt.glass.outletWorstInclusion,
            meetsNextStationLimit: false,
            orderStatus: opt.glass.order,
          }),
      basis: coverSide === 'outlet'
        ? '独立已验玻璃 + 出口罩隔离后满足界限的净料组（出口实收减残余最坏夹杂）'
        : '仅独立已验玻璃可签收；出口实收组在欠证区，按最坏夹杂挂起',
    },
    alloy: {
      unit: 'kg',
      orderQuota: q.orders.metal,
      ...(coverSide === 'drum'
        ? {
            conservativeMass: round3(opt.alloy.orderCoverageConservative),
            fromPriorConfirmed: q.priorMetal,
            fromCurrentDrumRemoval: opt.alloy.currentBatchReceipt.bookedConservative,
            currentReceiptInterval: opt.alloy.currentBatchReceipt.interval,
            orderStatus: opt.alloy.order,
            traceableReceipt: true,
          }
        : {
            conservativeMass: q.priorMetal,
            fromPriorConfirmed: q.priorMetal,
            fromCurrentDrumRemoval: 0,
            currentFragment: 'still-hung-await-retest',
            orderStatus: opt.alloy.order,
            traceableReceipt: false,
          }),
      basis: coverSide === 'drum'
        ? '前次已确认合金计订单进度 + 本次滚筒侧实际取下净重（侧盘称重，可追实收）'
        : '只有前次已确认合金可办理；本次挂片未取下，不得用旧同规格合金顶替',
    },
  };

  const positions = corr.regions.map((r) => ({
    regionId: r.id,
    material: r.identity,
    side: r.side,
    location: r.position?.where ?? null,
    state: r.position?.state ?? null,
    mass: r.mass ? fmt(r.mass) : (r.net ? fmt(r.net) : (r.gross ? `gross ${fmt(r.gross)}` : null)),
    claimable: !!r.claimable,
  }));
  if (settlement.addedPositions) positions.push(...settlement.addedPositions);

  return {
    type: 'joint-claim',
    batchId: params.__batchId,
    at: params.claimAt ?? null,
    coverSide,
    coverOne: params.cover?.one ?? 1,
    collectable,
    positions,
    unverifiedZones: corr.zones.map((z) => ({ id: z.id, kind: z.kind, reason: z.reason, massRisk: z.massRisk ? fmt(z.massRisk) : null })),
    rules: [
      '同一物理片段不得同时记到玻璃与合金两边',
      '未证位置的同轮释放不得用合金净重抵扣玻璃夹杂',
      '合金按滚筒实际取下净重办理；玻璃按出口实收最坏夹杂办理',
      '前次同规格合金不替代本次尚挂磁件的碎片',
      '领取端真实签收事实不受后续分拣说明更正影响',
    ],
  };
}
