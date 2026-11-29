import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DAWN_TRANSITION,
  TRANSITION_SPECS,
  validatePhases,
  validateTransitionSpec,
  type TransitionBudget,
  type TransitionPhase,
  type TransitionTarget,
} from './themeTransition';

const NUM_RUNS = 200;

/**
 * 独立 oracle：按设计文档的规格定义判断阶段列表是否合法，不复用实现的扫描逻辑。
 * - 列表非空，预算本身合法（0 ≤ minMs ≤ maxMs）；
 * - 每个阶段的时间区间合法：有限数、start ≥ 0、end > start；
 * - 按声明顺序，任意 i < j 都满足 start_i ≤ start_j；
 * - 每个顺序阶段（非 concurrent）在它之前最近的顺序阶段结束后才开始；
 * - 总时长 = 最晚结束时间，落在 [minMs, maxMs]。
 * 返回合法时的总时长，不合法时返回 null。
 */
function oracle(phases: readonly TransitionPhase[], budget: TransitionBudget): number | null {
  if (phases.length === 0) return null;
  if (!(budget.minMs >= 0 && budget.maxMs >= budget.minMs)) return null;
  const rangesValid = phases.every(
    (p) => Number.isFinite(p.start) && Number.isFinite(p.end) && p.start >= 0 && p.end > p.start,
  );
  if (!rangesValid) return null;
  for (let i = 0; i < phases.length; i += 1) {
    for (let j = i + 1; j < phases.length; j += 1) {
      if (phases[i].start > phases[j].start) return null;
    }
  }
  const sequential = phases.filter((p) => !p.concurrent);
  for (let k = 1; k < sequential.length; k += 1) {
    if (sequential[k].start < sequential[k - 1].end) return null;
  }
  const total = Math.max(...phases.map((p) => p.end));
  return total >= budget.minMs && total <= budget.maxMs ? total : null;
}

const targetArb: fc.Arbitrary<TransitionTarget> = fc.constantFrom('old', 'new', 'fx');

/** 时间取自 50 ms 网格并混入少量非法值，使相等、相邻与重叠的边界情况经常出现。 */
const timeArb = fc.oneof(
  { weight: 12, arbitrary: fc.integer({ min: 0, max: 30 }).map((n) => n * 50) },
  { weight: 1, arbitrary: fc.constantFrom(-50, -1, Number.NaN, Number.POSITIVE_INFINITY) },
);

/** 完全随机的阶段列表：大多会被拒绝。 */
const randomPhasesArb: fc.Arbitrary<TransitionPhase[]> = fc.array(
  fc.record({
    name: fc.constantFrom('a', 'b', 'c', 'd'),
    start: timeArb,
    end: timeArb,
    target: targetArb,
    concurrent: fc.option(fc.boolean(), { nil: undefined }),
  }),
  { minLength: 0, maxLength: 6 },
);

/**
 * 构造性生成的合法候选：顺序阶段首尾相接（可留间隔），并发阶段从上一个顺序阶段的起点开始。
 * 之后以一定概率做一次小扰动（提前起点、缩短区间、交换相邻项），制造接近合法的拒绝样例。
 */
const nearValidPhasesArb: fc.Arbitrary<TransitionPhase[]> = fc
  .record({
    steps: fc.array(
      fc.record({
        concurrent: fc.boolean(),
        gap: fc.integer({ min: 0, max: 3 }).map((n) => n * 50),
        length: fc.integer({ min: 1, max: 8 }).map((n) => n * 50),
        target: targetArb,
      }),
      { minLength: 1, maxLength: 5 },
    ),
    mutation: fc.option(
      fc.record({
        kind: fc.constantFrom('earlier', 'collapse', 'swap', 'negative'),
        index: fc.nat(),
        amount: fc.integer({ min: 1, max: 4 }).map((n) => n * 50),
      }),
      { nil: undefined, freq: 2 },
    ),
  })
  .map(({ steps, mutation }) => {
    const phases: TransitionPhase[] = [];
    let cursor = 0;
    let lastSequentialStart = 0;
    steps.forEach((step, i) => {
      if (step.concurrent && phases.length > 0) {
        phases.push({ name: `p${i}`, start: lastSequentialStart, end: lastSequentialStart + step.length, target: step.target, concurrent: true });
      } else {
        const start = cursor + step.gap;
        phases.push({ name: `p${i}`, start, end: start + step.length, target: step.target });
        lastSequentialStart = start;
        cursor = start + step.length;
      }
    });
    if (mutation) {
      const i = mutation.index % phases.length;
      const p = phases[i];
      switch (mutation.kind) {
        case 'earlier':
          phases[i] = { ...p, start: Math.max(0, p.start - mutation.amount) };
          break;
        case 'collapse':
          phases[i] = { ...p, end: p.start };
          break;
        case 'negative':
          phases[i] = { ...p, start: -mutation.amount };
          break;
        case 'swap':
          if (i + 1 < phases.length) [phases[i], phases[i + 1]] = [phases[i + 1], phases[i]];
          break;
      }
    }
    return phases;
  });

/** 预算：一半围绕列表的实际总时长生成（容易命中边界），一半完全随机（含非法预算）。 */
function withBudget(phasesArb: fc.Arbitrary<TransitionPhase[]>) {
  return phasesArb.chain((phases) => {
    const finiteEnds = phases.map((p) => p.end).filter(Number.isFinite);
    const total = finiteEnds.length > 0 ? Math.max(...finiteEnds) : 0;
    const around = fc
      .record({
        below: fc.integer({ min: -2, max: 6 }).map((n) => n * 50),
        above: fc.integer({ min: -2, max: 6 }).map((n) => n * 50),
      })
      .map(({ below, above }) => ({ minMs: Math.max(0, total - below), maxMs: total + above }));
    const random = fc.record({
      minMs: fc.integer({ min: -100, max: 1600 }),
      maxMs: fc.integer({ min: -100, max: 1600 }),
    });
    return fc.tuple(fc.constant(phases), fc.oneof({ weight: 3, arbitrary: around }, { weight: 1, arbitrary: random }));
  });
}

const casesArb = withBudget(fc.oneof({ weight: 3, arbitrary: nearValidPhasesArb }, { weight: 1, arbitrary: randomPhasesArb }));

describe('Property 10: 编排校验', () => {
  // Feature: theme-system-and-motion-redesign, Property 10: 任意阶段列表被接受当且仅当各阶段按声明顺序排列、
  // 不存在禁止的重叠且总时长在预算内；内置 circle / summon / dawn 列表均合法，dawn 阶段的任何非原顺序排列都被拒绝。
  // **Validates: Requirements 8.2, 8.3, 8.4, 8.13**

  it('validatePhases accepts a phase list exactly when the spec-level oracle does', () => {
    let accepted = 0;
    let rejected = 0;
    fc.assert(
      fc.property(casesArb, ([phases, budget]) => {
        const expected = oracle(phases, budget);
        const actual = validatePhases(phases, budget);
        if (expected === null) {
          rejected += 1;
          expect(actual.ok).toBe(false);
        } else {
          accepted += 1;
          expect(actual).toEqual({ ok: true, durationMs: expected });
        }
      }),
      { numRuns: NUM_RUNS },
    );
    // 生成器需要让两类结果都经常出现，否则属性形同虚设。
    expect(accepted).toBeGreaterThan(NUM_RUNS / 10);
    expect(rejected).toBeGreaterThan(NUM_RUNS / 10);
  });

  it('accepts every built-in transition spec', () => {
    fc.assert(
      fc.property(fc.constantFrom(...Object.values(TRANSITION_SPECS)), (spec) => {
        expect(oracle(spec.phases, spec.budget)).toBe(spec.durationMs);
        expect(validateTransitionSpec(spec)).toEqual({ ok: true, durationMs: spec.durationMs });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects any non-original ordering of the dawn phases', () => {
    const original = DAWN_TRANSITION.phases;
    const n = original.length;
    fc.assert(
      fc.property(
        fc
          .shuffledSubarray([...original], { minLength: n, maxLength: n })
          .filter((perm) => perm.some((phase, i) => phase !== original[i])),
        (perm) => {
          expect(validatePhases(perm, DAWN_TRANSITION.budget).ok).toBe(false);
          expect(validateTransitionSpec({ ...DAWN_TRANSITION, phases: perm }).ok).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
