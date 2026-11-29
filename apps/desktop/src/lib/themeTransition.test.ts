import { describe, expect, it } from 'vitest';
import {
  CIRCLE_TRANSITION,
  DAWN_TRANSITION,
  SUMMON_TRANSITION,
  TRANSITION_SPECS,
  TransitionPhaseError,
  assertValidTransitionSpec,
  validatePhases,
  validateTransitionSpec,
} from './themeTransition';
import { DARK_THEME, KIROWEEN_THEME, LIGHT_THEME } from './themes';

describe('built-in transition specs', () => {
  it.each(Object.values(TRANSITION_SPECS))('$kind is valid and matches its declared duration', (spec) => {
    expect(validateTransitionSpec(spec)).toEqual({ ok: true, durationMs: spec.durationMs });
  });

  it('uses the durations from the design', () => {
    expect(CIRCLE_TRANSITION.durationMs).toBe(680);
    expect(SUMMON_TRANSITION.durationMs).toBe(1400);
    expect(DAWN_TRANSITION.durationMs).toBeLessThanOrEqual(1000);
  });

  it.each([
    { kind: 'circle', spec: CIRCLE_TRANSITION, order: ['reveal'] },
    { kind: 'summon', spec: SUMMON_TRANSITION, order: ['flicker', 'flight', 'engulf'] },
    { kind: 'dawn', spec: DAWN_TRANSITION, order: ['vanish', 'wipe'] },
  ])('$kind runs its sequential phases in order without overlap, within budget', ({ spec, order }) => {
    const sequential = spec.phases.filter((phase) => !phase.concurrent);
    expect(sequential.map((phase) => phase.name)).toEqual(order);
    for (let i = 1; i < sequential.length; i += 1) {
      expect(sequential[i].start).toBeGreaterThanOrEqual(sequential[i - 1].end);
    }
    const total = Math.max(...spec.phases.map((phase) => phase.end));
    expect(total).toBe(spec.durationMs);
    expect(total).toBeGreaterThanOrEqual(spec.budget.minMs);
    expect(total).toBeLessThanOrEqual(spec.budget.maxMs);
  });

  it('matches the phase timings from the design', () => {
    expect(SUMMON_TRANSITION.phases.find((p) => p.name === 'flicker')).toMatchObject({ start: 0, end: 120 });
    expect(SUMMON_TRANSITION.phases.find((p) => p.name === 'bats')).toMatchObject({ start: 700, end: 1300 });
    expect(DAWN_TRANSITION.phases.find((p) => p.name === 'vanish')).toMatchObject({ start: 0, end: 300 });
    expect(CIRCLE_TRANSITION.budget).toEqual({ minMs: 600, maxMs: 700 });
  });

  it('is referenced by the theme registry', () => {
    expect(LIGHT_THEME.transitionIn).toBe(CIRCLE_TRANSITION);
    expect(DARK_THEME.transitionOut).toBe(CIRCLE_TRANSITION);
    expect(KIROWEEN_THEME.transitionIn).toBe(SUMMON_TRANSITION);
    expect(KIROWEEN_THEME.transitionOut).toBe(DAWN_TRANSITION);
  });
});

describe('validatePhases', () => {
  const dawnBudget = DAWN_TRANSITION.budget;

  it('rejects dawn phases in reverse order (requirement 8.13)', () => {
    const reversed = [...DAWN_TRANSITION.phases].reverse();
    expect(validatePhases(reversed, dawnBudget).ok).toBe(false);
  });

  it('rejects overlapping sequential phases even within the time budget', () => {
    const overlapping = [
      { name: 'vanish', start: 0, end: 400, target: 'fx' as const },
      { name: 'wipe', start: 300, end: 950, target: 'new' as const },
    ];
    expect(validatePhases(overlapping, dawnBudget)).toMatchObject({ ok: false });
  });

  it('allows concurrent phases to overlap', () => {
    expect(validatePhases(SUMMON_TRANSITION.phases, SUMMON_TRANSITION.budget).ok).toBe(true);
  });

  it('rejects totals outside the budget', () => {
    const tooLong = [{ name: 'reveal', start: 0, end: 750, target: 'new' as const }];
    expect(validatePhases(tooLong, CIRCLE_TRANSITION.budget).ok).toBe(false);
  });

  it('rejects empty lists and invalid ranges', () => {
    expect(validatePhases([], dawnBudget).ok).toBe(false);
    expect(validatePhases([{ name: 'x', start: 100, end: 100, target: 'fx' }], dawnBudget).ok).toBe(false);
  });

  it('assertValidTransitionSpec throws TransitionPhaseError for invalid specs', () => {
    const broken = { ...DAWN_TRANSITION, phases: [...DAWN_TRANSITION.phases].reverse() };
    expect(() => assertValidTransitionSpec(broken)).toThrow(TransitionPhaseError);
    expect(() => assertValidTransitionSpec(DAWN_TRANSITION)).not.toThrow();
  });
});
