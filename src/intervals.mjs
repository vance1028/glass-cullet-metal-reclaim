// 区间算术：现场称重与传感势量都是 [lo, hi] 不确定区间。
// 所有保守对账都用区间下界（可保证实收）参与承诺，上界只用于风险。

export const round3 = (n) => {
  if (!Number.isFinite(n)) return n;
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
};

export const I = (lo, hi) => ({ lo: round3(Math.min(lo, hi)), hi: round3(Math.max(lo, hi)) });

export const point = (v) => I(v, v);

export const add = (a, b) => I(a.lo + b.lo, a.hi + b.hi);

// 保守差：a - b 的最小可能值用 a.lo - b.hi，最大用 a.hi - b.lo。
export const sub = (a, b) => I(a.lo - b.hi, a.hi - b.lo);

export const scale = (a, k) => (k >= 0 ? I(a.lo * k, a.hi * k) : I(a.hi * k, a.lo * k));

export const maxI = (a, b) => I(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi));
export const minI = (a, b) => I(Math.min(a.lo, b.lo), Math.min(a.hi, b.hi));
export const clampLo = (a, lo) => I(Math.max(a.lo, lo), Math.max(a.hi, lo));

export const includes = (a, v) => a.lo - 1e-9 <= v && v <= a.hi + 1e-9;

// 区间是否整体满足 >= need（保守承诺成立）。
export const covers = (a, need) => a.lo + 1e-9 >= need;

export const fmt = (a) => `[${round3(a.lo)}, ${round3(a.hi)}]`;

export function sumIntervals(list) {
  return list.reduce((acc, x) => add(acc, x), point(0));
}

// 把若干“读数区间 + 皮重”转成净重区间；皮重缺失时按 0 处理并由调用方标记。
export function netInterval(gross, tare = 0) {
  const g = Array.isArray(gross) ? I(gross[0], gross[1]) : point(gross);
  const t = Array.isArray(tare) ? I(tare[0], tare[1]) : point(tare ?? 0);
  return sub(g, t);
}
