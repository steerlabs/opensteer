import { describe, it, expect } from "vitest";
import {
  fleet,
  route,
  doorXs,
  lane,
  heading,
  turnaround,
  type TruckPose,
} from "./factory/routes.js";

// Check the entire oriented footprint including the cab throughout a turn.
function overlaps(a: TruckPose, b: TruckPose) {
  const dx = b.x - a.x,
    dz = b.z - a.z;
  if (dx * dx + dz * dz > 64) return false;
  for (const d of [a.angle, b.angle, a.angle + Math.PI / 2, b.angle + Math.PI / 2]) {
    const length = (p: TruckPose) =>
      p.scale * (5.2 * Math.abs(Math.cos(d - p.angle)) + 1.25 * Math.abs(Math.sin(d - p.angle)));
    if (Math.abs(dx * Math.cos(d) + dz * Math.sin(d)) > length(a) + length(b)) return false;
  }
  return true;
}

describe("factory traffic", () => {
  it("steers into the outbound lane with a continuous heading and clears passing traffic", () => {
    for (const x of doorXs) {
      for (const size of [0.57, 0.66]) {
        const path = route(x, size);
        const parked = path.pose(0);
        const road = path.pose(path.turnEnd);
        expect(road.angle).toBeCloseTo(Math.PI);
        expect(road.z).toBeCloseTo(lane);
        expect(parked.angle).toBeCloseTo(heading);
        expect(path.pose(4).z).toBeGreaterThan(parked.z);
        expect(path.pose(7).steer).toBeGreaterThan(0.2);
        let nose = 0,
          largestStep = 0,
          turn = 0;
        for (let s = 0; s < path.turnEnd + 1; s += 0.08) {
          const p = path.pose(s),
            q = path.pose(s + 0.08);
          largestStep = Math.max(largestStep, Math.hypot(q.x - p.x, q.z - p.z));
          turn = Math.max(turn, Math.abs(q.angle - p.angle));
          nose = Math.max(
            nose,
            p.z + size * (5.1 * Math.sin(p.angle) + 1.25 * Math.abs(Math.cos(p.angle))),
          );
        }
        expect(largestStep).toBeLessThan(0.09);
        expect(turn).toBeLessThan(0.01);
        expect(nose).toBeLessThan(11.27 - 1.3);
      }
    }
  });
  it("a single hover sends a truck across the road and a different truck emerges from behind the door", () => {
    for (const fps of [15, 30, 60, 120]) {
      const yard = fleet();
      const hover = () => yard.visit((p) => (p.x < 23 ? 1 : 0));
      hover();
      yard.step(1 / fps);
      yard.visit(() => 0);
      let last = 0,
        seen = false,
        backwards = false;
      for (let i = 1; i < fps * 19; i++) {
        hover();
        yard.step(1 / fps);
        const outgoing = yard.pose(0, 0);
        if (outgoing) {
          if (outgoing.distance < last) backwards = true;
          last = outgoing.distance;
          if (outgoing.x < -30) seen = true;
        }
      }
      expect(backwards).toBe(false);
      expect(seen).toBe(true);
      expect(yard.pose(0, 0)).toBeUndefined();
      expect(yard.pose(0, 1)?.distance).toBe(0);
      expect(yard.bays[1]?.parked).toBe(0);
      yard.visit(() => 0);
      hover();
      yard.step(0.05);
      expect(yard.bays[0]?.leaving).toBe(1);
    }
  });
  it("separates converging trucks for sweeps in both directions, including rapid reversals", () => {
    for (const order of [
      [0, 1, 2, 3, 4],
      [4, 3, 2, 1, 0],
      [2, 0, 4, 1, 3],
    ]) {
      const yard = fleet();
      for (const i of order) yard.request(i);
      for (let tick = 0; tick < 1300; tick++) {
        yard.step(1 / 30);
        const vehicles = yard.bays
          .flatMap((_, i) => [yard.pose(i, 0), yard.pose(i, 1)])
          .filter((v): v is TruckPose => !!v);
        for (const [i, a] of vehicles.entries()) {
          for (const b of vehicles.slice(i + 1)) {
            if (overlaps(a, b)) throw new Error(JSON.stringify({ tick, order, a, b }));
          }
        }
      }
      expect(yard.bays.map((b) => b.parked)).toEqual([1, 1, 1, 1, 1]);
    }
  });
  it("carts round the end of the aisle instead of driving across the truck turning area", () => {
    const start = turnaround(52),
      mid = turnaround(57.06),
      finish = turnaround(62);
    expect(mid.x).toBeGreaterThan(start.x);
    expect(finish.x).toBeLessThan(mid.x);
    expect(finish.angle).toBeCloseTo(Math.PI);
    expect(finish.z).toBeLessThan(start.z);
  });
});
