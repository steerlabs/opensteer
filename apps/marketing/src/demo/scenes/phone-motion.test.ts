import { describe, expect, it } from "vitest";
import { resist } from "./phone-motion.js";
import { Spring } from "./spring.js";

describe("phone motion", () => {
  it("reaches the same point with the same momentum at different frame rates", () => {
    const sample = (fps: number) => {
      const spring = new Spring();
      for (let frame = 0; frame < fps / 2; frame++) {
        spring.step(1, 1 / fps, 5.25, 0.81);
      }
      return spring;
    };
    const slow = sample(30);
    const fast = sample(120);
    expect(fast.position).toBeCloseTo(slow.position, 9);
    expect(fast.velocity).toBeCloseTo(slow.velocity, 9);
  });

  it("coasts through a reversal and settles on the newly selected phone", () => {
    const focus = new Spring();
    const before = focus.step(1, 0.2, 5.25);
    expect(focus.step(0, 1 / 60, 5.25)).toBeGreaterThan(before);
    for (let frame = 0; frame < 180; frame++) focus.step(0, 1 / 60, 5.25);
    expect(focus.position).toBe(0);
    expect(focus.velocity).toBe(0);
  });

  it("limits a fast flick without changing positions between the two phones", () => {
    expect(resist(0.42)).toBe(0.42);
    expect(resist(-0.3)).toBeGreaterThan(-0.045);
    expect(resist(-0.3)).toBeLessThan(0);
    expect(resist(1.3)).toBeGreaterThan(1);
    expect(resist(1.3)).toBeLessThan(1.045);
  });

  it("lands on the selected still immediately when motion is paused", () => {
    const focus = new Spring();
    focus.step(1, 0.1, 19);
    expect(focus.step(0, Infinity, 5.25)).toBe(0);
    expect(focus.velocity).toBe(0);
  });
});
