// 归属审计：从合并后的台账事实重放，检查实际金属/玻璃归属不重叠、
// 合金必须有滚筒称重凭证、玻璃满足界限、发货不超过签收、签收事实不可改写。
//
// 记账口径（与现场契约一致）：
// - 现场的 alloy-recovered / glass 结算只是“凭证/证据”，证明实物从哪里来、净重多少；
// - 领取端的 *-signed-receipt 才是真正的交割归属事实（签收保留，不可更正）；
// - shipment 只能引用本端已签收的 lot。
// 因此同一批交割在多端合并后不会被重复计为两边归属。

import { factHash } from './ledger.mjs';

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function round(n) { return Math.round((n + Number.EPSILON) * 1000) / 1000; }

/**
 * @param {Array} facts 合并后的全部事实
 * @param {object} [opts]
 * @param {string} [opts.batchId]
 */
export function auditFacts(facts, opts = {}) {
  const list = opts.batchId ? facts.filter((f) => f.batchId === opts.batchId || !f.batchId) : facts;
  const violations = [];
  const checks = [];
  const addCheck = (id, ok, detail) => checks.push({ id, ok: !!ok, detail });

  // 批次区域容量：取 batch-registry / regions-defined 登记中的最新区间。
  const regionCapacity = new Map(); // `${batchId}:${regionId}` -> {lo,hi,identity}
  for (const f of list) {
    if (f.type !== 'batch-registry' && f.type !== 'regions-defined') continue;
    for (const r of f.payload.regions ?? []) {
      const mass = r.mass ?? r.net ?? r.gross ?? null;
      const lo = mass?.lo ?? num(r.massLo) ?? null;
      const hi = mass?.hi ?? num(r.massHi) ?? lo;
      if (r.id && lo != null) regionCapacity.set(`${f.batchId ?? ''}:${r.id}`, { lo, hi, identity: r.identity ?? r.side ?? 'unknown' });
    }
  }

  const lotAlloc = new Map(); // lotId -> {glass, alloy, regionId, batchId, refs}
  const sideTotals = { glass: 0, alloy: 0 };
  const signoffHashes = new Map(); // receiptId -> hash
  const signoffSeen = new Set(); // 已计入归属的 receiptId（同一签收只算一次）
  const shippedByLot = new Map();
  const signedByLot = new Map(); // lotId -> signed mass total
  const recoveredByLot = new Map(); // field alloy-recovered voucher
  const glassVoucherByLot = new Map();

  const noteSigned = (lotId, side, mass, ref, regionId, batchId) => {
    if (!lotId) return;
    if (!lotAlloc.has(lotId)) lotAlloc.set(lotId, { glass: 0, alloy: 0, regionId: regionId ?? null, batchId: batchId ?? null, refs: [] });
    const a = lotAlloc.get(lotId);
    if (regionId && !a.regionId) a.regionId = regionId;
    if (batchId && !a.batchId) a.batchId = batchId;
    a[side] += mass;
    a.refs.push(ref);
    sideTotals[side] += mass;
    signedByLot.set(lotId, (signedByLot.get(lotId) ?? 0) + mass);
  };

  for (const f of list) {
    const p = f.payload ?? {};

    // 领取端真实签收：归属的唯一权威来源；按 receiptId 校验内容不可变。
    if (f.type === 'glass-signed-receipt' || f.type === 'alloy-signed-receipt') {
      const receiptId = p.receiptId ?? f.id;
      const h = factHash(f);
      if (signoffHashes.has(receiptId) && signoffHashes.get(receiptId) !== h) {
        violations.push({ code: 'SIGNOFF_MUTATED', receiptId, detail: `签收 ${receiptId} 内容被改写` });
      }
      signoffHashes.set(receiptId, h);
      // 同一 receiptId 的重复/篡改副本不再重复计归属；只认首份签收。
      if (signoffSeen.has(receiptId)) continue;
      signoffSeen.add(receiptId);

      const side = f.type === 'glass-signed-receipt' ? 'glass' : 'alloy';
      const mass = num(p.mass) ?? 0;
      const lotId = p.lotId ?? p.regionId ?? receiptId;
      noteSigned(lotId, side, mass, { factId: f.id, receiptId, by: p.by ?? f.origin, origin: f.origin }, p.regionId ?? null, f.batchId);

      if (side === 'alloy') {
        const hasDrumWeighing = !!p.weighingRef || !!p.drumRemovalRef || p.source === 'drum-removal';
        const priorVerified = p.priorVerified === true || p.source === 'prior-confirmed';
        const fromUnverifiedOutlet = String(p.regionId ?? '').startsWith('R-COVER') || p.fromOutletZone === true;
        if (fromUnverifiedOutlet) {
          violations.push({ code: 'ALLOY_FROM_UNVERIFIED_OUTLET', factId: f.id, detail: `合金签收 ${receiptId} 把出口未证区物料记成合金` });
        }
        if (!hasDrumWeighing && !priorVerified) {
          violations.push({ code: 'ALLOY_WITHOUT_ACTUAL_NET_WEIGHT', factId: f.id, detail: `合金签收 ${receiptId} 缺少滚筒取下净重凭证，也不是前次确认库存` });
        }
        if (p.replacesCurrentHang === true) {
          violations.push({ code: 'PRIOR_ALLOY_SUBSTITUTES_HANG', factId: f.id, detail: `签收 ${receiptId} 试图用前次同规格合金顶替本次尚挂碎片` });
        }
      } else if (num(p.worstMetalBound) != null && num(p.metalLimit) != null && p.worstMetalBound > p.metalLimit + 1e-9) {
        violations.push({ code: 'GLASS_OVER_LIMIT', factId: f.id, detail: `玻璃夹杂最坏量 ${p.worstMetalBound} 超过界限 ${p.metalLimit}` });
      }
      continue;
    }

    // 现场凭证：合金实际从磁辊取下的净重（必须带称重区间）。
    if (f.type === 'alloy-recovered') {
      const mass = num(p.bookedMass) ?? 0;
      const lotId = p.lotId ?? p.regionId ?? f.id;
      recoveredByLot.set(lotId, { mass, netInterval: p.netInterval ?? p.weighing?.netInterval ?? null, factId: f.id });
      if (!p.weighingRef && !(p.weighing?.netInterval)) {
        violations.push({ code: 'ALLOY_RECOVERED_NO_WEIGHING', factId: f.id, detail: '合金回收缺少侧盘净重区间/凭证' });
      }
      continue;
    }

    if (f.type === 'glass-received') {
      const mass = num(p.cleanBookedMass ?? p.mass) ?? 0;
      const lotId = p.lotId ?? p.regionId ?? f.id;
      glassVoucherByLot.set(lotId, { mass, worstMetalBound: p.worstMetalBound ?? null, metalLimit: p.metalLimit ?? null, factId: f.id });
      if (num(p.worstMetalBound) != null && num(p.metalLimit) != null && p.worstMetalBound > p.metalLimit + 1e-9) {
        violations.push({ code: 'GLASS_OVER_LIMIT', factId: f.id, detail: `玻璃凭证夹杂最坏量 ${p.worstMetalBound} 超过界限 ${p.metalLimit}` });
      }
      continue;
    }

    if (f.type === 'shipment') {
      const lotId = p.lotId ?? f.id;
      shippedByLot.set(lotId, (shippedByLot.get(lotId) ?? 0) + (num(p.mass) ?? 0));
    }
  }

  // 逐条 lot 做归属与容量检查。
  const overlaps = [];
  for (const [lotId, a] of lotAlloc) {
    if (a.glass > 1e-9 && a.alloy > 1e-9) {
      overlaps.push({ lotId, glass: round(a.glass), alloy: round(a.alloy), refs: a.refs });
      violations.push({ code: 'ATTRIBUTION_OVERLAP', lotId, detail: `同一材料 ${lotId} 同时记玻璃 ${round(a.glass)} 与合金 ${round(a.alloy)}` });
    }
    const cap = regionCapacity.get(`${a.batchId ?? ''}:${a.regionId ?? lotId}`)
      ?? regionCapacity.get(`${a.batchId ?? ''}:${lotId}`);
    if (cap) {
      const total = a.glass + a.alloy;
      if (total > cap.lo + 1e-6) {
        violations.push({ code: 'ALLOCATION_EXCEEDS_REGION', lotId, allocated: round(total), capacityLo: cap.lo, detail: `${lotId} 签收 ${round(total)} 超过区域保守容量 ${cap.lo}` });
      }
    }
    const shipped = shippedByLot.get(lotId) ?? 0;
    const signed = signedByLot.get(lotId) ?? 0;
    if (shipped > signed + 1e-6) {
      violations.push({ code: 'SHIPMENT_EXCEEDS_RECEIPT', lotId, shipped: round(shipped), signed: round(signed), detail: `${lotId} 发货 ${round(shipped)} 超过已签收 ${round(signed)}` });
    }
    // 领取端签收不得超过现场合金凭证的保守实收。
    const voucher = recoveredByLot.get(lotId);
    if (voucher && a.alloy > voucher.mass + 1e-6) {
      violations.push({ code: 'SIGNOFF_EXCEEDS_VOUCHER', lotId, signedAlloy: round(a.alloy), voucherBooked: voucher.mass, detail: `合金签收 ${round(a.alloy)} 超过滚筒净重凭证 ${voucher.mass}` });
    }
  }

  // 发货汇总（含尚未形成签收映射的异常由上面覆盖）。
  for (const [lotId, shipped] of shippedByLot) {
    if (!signedByLot.has(lotId) && shipped > 0) {
      violations.push({ code: 'SHIPMENT_WITHOUT_SIGNOFF', lotId, shipped: round(shipped), detail: `lot ${lotId} 有发货但没有领取端签收` });
    }
  }

  addCheck('no-attribution-overlap', overlaps.length === 0, `重叠 lot ${overlaps.length} 个`);
  addCheck('alloy-traceable', !violations.some((v) => v.code.startsWith('ALLOY_') || v.code === 'SIGNOFF_EXCEEDS_VOUCHER'), '合金交割均有滚筒净重/前次凭证且签收不超凭证');
  addCheck('glass-limit', !violations.some((v) => v.code === 'GLASS_OVER_LIMIT'), '玻璃交付满足下一工位界限');
  addCheck('shipment-covered', !violations.some((v) => ['SHIPMENT_EXCEEDS_RECEIPT', 'SHIPMENT_WITHOUT_SIGNOFF'].includes(v.code)), '发货不超过签收且必有签收');
  addCheck('signoff-immutable', !violations.some((v) => v.code === 'SIGNOFF_MUTATED'), `签收凭证 ${signoffHashes.size} 份哈希一致`);
  addCheck('region-capacity', !violations.some((v) => v.code === 'ALLOCATION_EXCEEDS_REGION'), '各 lot 签收量不超过区域保守容量');

  return {
    ok: violations.length === 0,
    violations,
    checks,
    overlaps,
    totals: { glass: round(sideTotals.glass), alloy: round(sideTotals.alloy) },
    signoffCount: signoffHashes.size,
    lotAllocation: Object.fromEntries([...lotAlloc.entries()].map(([k, v]) => [k, { glass: round(v.glass), alloy: round(v.alloy) }])),
  };
}

// 多端日志收敛检查：每个 fact id 在各端都存在。
export function convergenceReport(siteLedgers) {
  const idSets = siteLedgers.map((l) => new Set(l.facts.map((f) => f.id)));
  const union = new Set(idSets.flatMap((s) => [...s]));
  const missing = siteLedgers.map((l, i) => {
    const miss = [...union].filter((id) => !idSets[i].has(id));
    return { site: l.siteId, missing: miss.length, ids: miss.slice(0, 20) };
  });
  return { converged: missing.every((m) => m.missing === 0), totalFacts: union.size, perSite: siteLedgers.map((l) => ({ site: l.siteId, facts: l.facts.length })), missing };
}
