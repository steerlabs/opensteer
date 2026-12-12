import { describe, expect, it } from "vitest";
import { corners, HALF, HOME, RADIUS, stackLayout } from "./cloud-stack.js";

const pose = { angle: HOME, tilt: 0.278, lower: 1, upper: 1, light: 0, power: 0 };

describe("Cloud Computer", () => {
  it("keeps the layers in order through compression and spring overshoot", () => {
    for (const upper of [-0.12, 0, 0.5, 1, 1.12]) {
      for (const lower of [-0.12, 0, 0.5, 1, 1.12]) {
        const frame = stackLayout({ ...pose, lower, upper });
        expect(frame.lid + frame.lidHeight).toBeLessThan(frame.middle);
        expect(frame.middle + frame.bodyHeight).toBeLessThan(frame.base);
        expect(frame.lid).toBeCloseTo(-frame.base - frame.baseHeight);
      }
    }
  });
  it("projects a continuous front rim through the four side views, in either direction", () => {
    for (let i = -32; i <= 32; i++) {
      const angle = (i * Math.PI) / 16;
      const { width } = stackLayout({ ...pose, angle });
      const arcs = corners(angle, pose.tilt);
      expect(arcs[0]!.x + RADIUS).toBeCloseTo(width);
      expect(arcs.at(-1)!.x - RADIUS).toBeCloseTo(-width);
      expect(arcs.reduce((sum, a) => sum + a.end - a.start, 0)).toBeCloseTo(Math.PI);
      if (i % 8 === 0) expect(width).toBeCloseTo(HALF);
    }
  });
});
