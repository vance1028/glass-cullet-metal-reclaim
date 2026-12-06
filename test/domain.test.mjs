import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { evaluateCover, buildJointClaim, batchQuantities } from '../src/policy.mjs';
import { correlate } from '../src/correlate.mjs';
import { auditFacts } from '../src/audit.mjs';
import { netInterval } from '../src/intervals.mjs';

const scenario = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));
const batch2 = JSON.parse(await readFile(new URL('../fixtures/batch2.json', import.meta.url)));

function envelopes(fixture) {
  const bootOf = new Map(fixture.devices.map((d) => [d.id, d.boot]));
  const seqOf = new Map();
  return fixture.events.map(([at, device, kind, body]) => {
    const seq = (seqOf.get(device) ?? 0) + 1;
    seqOf.set(device, seq);
    return { device, at, boot: bootOf.get(device), seq, kind, body };
  });
}

test('区间净重：毛重减皮重得到保守区间', () => {
  assert.deepEqual(netInterval([11, 11.2], 2), { lo: 9, hi: 9.2 });
  assert.deepEqual(netInterval([6.2, 6.6], 1), { lo: 5.2, hi: 5.6 });
});

test('B1 滚筒罩路径：前次3 + 实际净重保守下界5.2 = 8.2 保守覆盖金属 full 8', () => {
  const ev = evaluateCover(scenario.parameters);
  const drum = ev.options.find((o) => o.side === 'drum');
  assert.equal(drum.alloy.currentBatchReceipt.bookedConservative, 5.2);
  assert.deepEqual(drum.alloy.currentBatchReceipt.interval, { lo: 5.2, hi: 5.6 });
  assert.equal(drum.alloy.orderCoverageConservative, 8.2);
  assert.equal(drum.alloy.order.level, 'full');
  // 出口未罩隔离：最坏夹杂 6.2 > 界限 1，出口组不能当净料交付。
  assert.equal(drum.glass.outletWorstInclusion, 6.2);
  assert.equal(drum.glass.outletQualified, false);
  assert.equal(drum.glass.deliverableNow, 5); // 只有独立已验玻璃
  assert.equal(drum.glass.order.level, 'partial');
});

test('B1 出口罩路径：残余最坏夹杂 0.7 ≤ 1，净料保守 8.3 + 独立5 = 13.3 达到玻璃 full 13', () => {
  const ev = evaluateCover(scenario.parameters);
  const outlet = ev.options.find((o) => o.side === 'outlet');
  assert.equal(outlet.glass.outletWorstInclusionAfterCapture, 0.7); // 6.2 - trap 5.5
  assert.equal(outlet.glass.meetsNextStationLimit, true);
  assert.equal(outlet.glass.outletCleanConservative, 8.3); // 9.0 - 0.7
  assert.equal(outlet.glass.totalCollectableConservative, 13.3);
  assert.equal(outlet.glass.order.level, 'full');
  // 出口路径不产生本次合金净重；前次3 只能 partial，且挂片仍待再试。
  assert.equal(outlet.alloy.currentBatchReceipt, null);
  assert.equal(outlet.alloy.order.level, 'partial');
});

test('B2 新批次出口罩算术：残余0.5≤1.2，净料7+独立4=11≥full10；滚筒路径合金不足 full6', () => {
  const ev = evaluateCover(batch2.parameters);
  const outlet = ev.options.find((o) => o.side === 'outlet');
  assert.equal(outlet.glass.outletWorstInclusionAfterCapture, 0.5);
  assert.equal(outlet.glass.outletCleanConservative, 7);
  assert.equal(outlet.glass.totalCollectableConservative, 11);
  assert.equal(outlet.glass.order.level, 'full');
  const drum = ev.options.find((o) => o.side === 'drum');
  const q = batchQuantities(batch2.parameters);
  assert.deepEqual(q.sideRemovalNet, { lo: 2.5, hi: 2.9 }); // [3,3.4]-0.5
  assert.equal(drum.alloy.orderCoverageConservative, 4.5); // 2 + 2.5
  assert.equal(drum.alloy.order.level, 'partial');
});

test('关联引擎把槽口弧内相位与 lower 盒关联、弧外出口相位生成跨轮欠证区', () => {
  const corr = correlate(scenario.parameters, envelopes(scenario));
  const slotSegs = corr.segments.filter((s) => s.inSlotArc).map((s) => `${s.source}#${s.phase}`);
  assert.deepEqual(slotSegs.sort(), ['new#32', 'old#28']);
  const outlet = corr.segments.find((s) => s.lane === 'outlet');
  assert.equal(outlet.phase, 2);
  assert.equal(outlet.inSlotArc, false);
  assert.ok(corr.zones.some((z) => z.id === 'U-OUTLET-CROSSTURN'));
  assert.ok(corr.zones.some((z) => z.id === 'U-SLOT-EARLY-REMOVAL'));
  assert.ok(corr.zones.some((z) => z.id === 'U-HANG-CURRENT'));
  const hang = corr.regions.find((r) => r.id === 'R-HANG');
  assert.deepEqual(hang.mass, { lo: 2, hi: 6.2 });
  // 计数器收件被标记为仅收件、晚半轮，不含质量。
  assert.equal(corr.notes[0].intakeOnly, true);
  assert.equal(corr.notes[0].lateHalfTurn, true);
});

test('联合领取必须给出可收量、目前位置与欠证区', () => {
  const corr = correlate(scenario.parameters, envelopes(scenario));
  const params = { ...scenario.parameters, __batchId: 'B1' };
  const claim = buildJointClaim(params, corr, 'drum', {});
  assert.equal(claim.coverSide, 'drum');
  assert.ok(claim.collectable.glass.conservativeMass > 0);
  assert.ok(claim.collectable.alloy.conservativeMass > 0);
  assert.ok(Array.isArray(claim.positions) && claim.positions.length >= 5);
  assert.ok(claim.unverifiedZones.length >= 2);
  assert.throws(() => buildJointClaim(params, corr, 'top'), /未知罩位/);
});

function signedFact(type, overrides = {}) {
  return { id: `f-${Math.random()}`, origin: 'glass', seq: 1, batchId: 'B1', type, payload: { ...overrides } };
}

test('审计：同一 lot 两边签收判重叠', () => {
  const facts = [
    signedFact('glass-signed-receipt', { batchId: 'B1', receiptId: 'G1', lotId: 'LOT-X', regionId: 'R-G', mass: 4, by: 'g' }),
    signedFact('alloy-signed-receipt', { batchId: 'B1', receiptId: 'A1', lotId: 'LOT-X', regionId: 'R-H', mass: 3, priorVerified: true, by: 'a' }),
  ];
  const audit = auditFacts(facts, { batchId: 'B1' });
  assert.equal(audit.ok, false);
  assert.ok(audit.violations.some((v) => v.code === 'ATTRIBUTION_OVERLAP'));
});

test('审计：合金无滚筒净重凭证且非前次库存 -> 违规；出口未证区记合金 -> 违规', () => {
  const facts = [
    signedFact('alloy-signed-receipt', { receiptId: 'A-BAD1', lotId: 'LOT-BAD1', regionId: 'R-HANG', mass: 2 }),
    signedFact('alloy-signed-receipt', { receiptId: 'A-BAD2', lotId: 'LOT-BAD2', regionId: 'R-COVER-OUT-x', mass: 3, weighingRef: 'x' }),
  ];
  const audit = auditFacts(facts);
  assert.ok(audit.violations.some((v) => v.code === 'ALLOY_WITHOUT_ACTUAL_NET_WEIGHT'));
  assert.ok(audit.violations.some((v) => v.code === 'ALLOY_FROM_UNVERIFIED_OUTLET'));
});

test('审计：签收事实同 receiptId 内容变化 -> SIGNOFF_MUTATED；发货超签收 -> 违规', () => {
  const facts = [
    signedFact('glass-signed-receipt', { receiptId: 'G1', lotId: 'LOT-G1', regionId: 'R-IND-GLASS', mass: 5 }),
    { ...signedFact('glass-signed-receipt', { receiptId: 'G1', lotId: 'LOT-G1', regionId: 'R-IND-GLASS', mass: 6 }), id: 'f-dup' },
    signedFact('shipment', { lotId: 'LOT-G1', mass: 9 }),
  ];
  const audit = auditFacts(facts);
  assert.ok(audit.violations.some((v) => v.code === 'SIGNOFF_MUTATED'));
  assert.ok(audit.violations.some((v) => v.code === 'SHIPMENT_EXCEEDS_RECEIPT'));
});

test('审计：合法的双端份额与发货全部通过且无重叠', () => {
  const facts = [
    { id: 'reg', origin: 'field', seq: 1, batchId: 'B1', type: 'batch-registry', payload: { regions: [
      { id: 'R-IND-GLASS', mass: { lo: 5, hi: 5 } },
      { id: 'R-PRIOR-METAL', mass: { lo: 3, hi: 3 } },
      { id: 'R-HANG', mass: { lo: 5.2, hi: 5.6 } },
      { id: 'R-GLASS-OUT', mass: { lo: 9, hi: 9.2 } },
    ] } },
    signedFact('glass-signed-receipt', { receiptId: 'G1', lotId: 'LOT-G-INDEP', regionId: 'R-IND-GLASS', mass: 5, by: 'glass' }),
    signedFact('alloy-signed-receipt', { receiptId: 'A1', lotId: 'LOT-M-PRIOR', regionId: 'R-PRIOR-METAL', mass: 3, priorVerified: true }),
    { ...signedFact('alloy-signed-receipt', { receiptId: 'A2', lotId: 'LOT-M-DRUM', regionId: 'R-HANG', mass: 5.2, weighingRef: 'f-rec' }), id: 'a2' },
    signedFact('shipment', { lotId: 'LOT-G-INDEP', mass: 5 }),
    signedFact('shipment', { lotId: 'LOT-M-PRIOR', mass: 3 }),
    { ...signedFact('shipment', { lotId: 'LOT-M-DRUM', mass: 5.2 }), id: 's3' },
  ];
  const audit = auditFacts(facts, { batchId: 'B1' });
  assert.deepEqual(audit.violations, [], JSON.stringify(audit.violations));
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.totals, { glass: 5, alloy: 8.2 });
});
