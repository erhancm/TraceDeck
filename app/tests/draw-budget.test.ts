// The gesture draw budget: fewer points while dragging, full detail when settled.
//
// Why it exists (measured, see tests/e2e/perf-interaction.e2e.mjs — draw bench): stroking
// 15 000 envelope points on a CPU-rastered canvas costs ~115 ms inside one chart update, so
// a drag that redraws every trace every frame cannot hold a frame rate. The budget is the
// knob that trades gesture-time detail for frame rate, and it is tuned from the frames the
// gesture actually produces rather than from a constant picked for one machine.
import { describe, test, expect } from 'vitest';
import {
  createDrawBudget,
  nextDrawBudget,
  interactiveTargetPoints,
  DRAW_BUDGET_MIN,
  DRAW_BUDGET_MAX,
  DRAW_BUDGET_MIN_PER_TRACE,
  DRAW_BUDGET_UNLIMITED,
} from '../src/chart/draw-budget';

describe('gesture draw budget', () => {
  test('a gesture starts at full detail and a healthy frame never reduces it', () => {
    let budget = createDrawBudget();
    expect(budget.points).toBe(DRAW_BUDGET_UNLIMITED);
    expect(interactiveTargetPoints(budget, 61, 2200)).toBe(2200);

    // Ten comfortable frames in a row: still nothing lost.
    for (let i = 0; i < 10; i++) budget = nextDrawBudget(budget, 16.7);
    expect(budget.points).toBe(DRAW_BUDGET_UNLIMITED);
    expect(interactiveTargetPoints(budget, 61, 2200)).toBe(2200);
  });

  test('a slow frame sheds detail, and detail comes back when frames recover', () => {
    let budget = createDrawBudget();
    budget = nextDrawBudget(budget, 120);
    expect(budget.points).toBeLessThan(DRAW_BUDGET_MAX);
    expect(interactiveTargetPoints(budget, 61, 2200)).toBeLessThan(2200);

    for (let i = 0; i < 200; i++) budget = nextDrawBudget(budget, 8);
    expect(budget.points, 'a machine that keeps up gets its full detail back').toBe(DRAW_BUDGET_UNLIMITED);
    expect(interactiveTargetPoints(budget, 61, 2200)).toBe(2200);
  });

  test('a slow gesture converges instead of collapsing', () => {
    let budget = createDrawBudget();
    for (let i = 0; i < 200; i++) budget = nextDrawBudget(budget, 200);
    expect(budget.points).toBe(DRAW_BUDGET_MIN);
  });

  test('a frame on target leaves the budget alone, and junk never breaks it', () => {
    const budget = createDrawBudget(2500);
    expect(nextDrawBudget(budget, 20).points).toBe(2500);
    expect(nextDrawBudget(budget, NaN)).toBe(budget);
    expect(nextDrawBudget(budget, 0)).toBe(budget);
    expect(createDrawBudget(-5).points).toBe(DRAW_BUDGET_MIN);
    expect(createDrawBudget(1e9).points).toBe(DRAW_BUDGET_MAX);
    expect(createDrawBudget(NaN).points).toBe(DRAW_BUDGET_UNLIMITED);
  });

  test('the budget is shared out over the traces that will actually be drawn', () => {
    const budget = createDrawBudget(3000);
    // One trace: never more than the settled window asks for.
    expect(interactiveTargetPoints(budget, 1, 2200)).toBe(2200);
    // Five traces: 3000 / 5 = 600 each.
    expect(interactiveTargetPoints(budget, 5, 2200)).toBe(600);
    // Eighty traces: 3000 / 80 = 37 points each, still a silhouette rather than nothing.
    expect(interactiveTargetPoints(budget, 80, 2200)).toBe(37);
    // Past the floor it stops dividing: a trace is never asked for fewer than the minimum.
    expect(interactiveTargetPoints(budget, 5000, 2200)).toBe(DRAW_BUDGET_MIN_PER_TRACE);
    // No traces counted (nothing loaded yet) must not divide by zero.
    expect(interactiveTargetPoints(budget, 0, 2200)).toBe(2200);
  });

  test('a settled chart is never asked for less detail than a gesture drew', () => {
    const budget = createDrawBudget(DRAW_BUDGET_MAX);
    expect(interactiveTargetPoints(budget, 2, 500)).toBe(500);
  });
});
