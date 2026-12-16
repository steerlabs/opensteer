// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import markup from "../../enterprise.html?raw";
import {
  beltY,
  beltZ,
  robotZ,
  hubY,
  upper,
  forearm,
  cartonHeight,
  toolLength,
  station,
  stagger,
  grip,
  joints,
  packageAt,
} from "./factory/motion.js";
import { suspension, homeHeight, reachLimit } from "./factory/suspension.js";
import { mountCampus } from "./campus.js";
import { makeCamera, targeting } from "./factory/camera.js";
import { Vector3 } from "three";
import { response } from "./factory/response.js";
import {
  cranePose,
  dispatch,
  dockZ,
  jobFor,
  palletY,
  positionInLine,
  slots,
} from "./factory/dispatch.js";

describe("enterprise factory scene", () => {
  it("keeps the image visible without a canvas and leaves the picture clear of controls", () => {
    const page = new DOMParser().parseFromString(markup, "text/html");
    const campus = page.querySelector(".campus")!;
    expect(campus.querySelector("img")?.getAttribute("alt")).toBeTruthy();
    expect(campus.querySelector("canvas")?.getAttribute("aria-hidden")).toBe("true");
    expect(campus.querySelector("button, a, [role=button]")).toBeNull();
    expect(page.querySelector(".intro dialog, .intro [role=status], .factoryNote")).toBeNull();
    const target = page.querySelector(".actions a")!.getAttribute("href")!;
    expect(page.querySelector(target)).toBe(page.querySelector(".outcomes"));
  });

  it("leaves the panorama and normal scrolling intact without WebGL", async () => {
    const page = new DOMParser().parseFromString(markup, "text/html");
    const campus = page.querySelector<HTMLElement>(".campus")!;
    const canvas = campus.querySelector("canvas")!;
    Object.defineProperty(canvas, "getContext", { value: () => null });
    await mountCampus(campus);
    expect(canvas.style.opacity).not.toBe("1");
    expect(campus.hasAttribute("tabindex")).toBe(false);
    expect(campus.dataset.view).toBeUndefined();
  });

  it("keeps the suction cups on the same carton at both stations", () => {
    for (let step = 0; step <= 100; step++) {
      const t = step / 200;
      const { base, shoulder, elbow } = joints(t);
      const extension = upper * Math.sin(shoulder) + forearm * Math.sin(shoulder + elbow);
      const y =
        hubY + upper * Math.cos(shoulder) + forearm * Math.cos(shoulder + elbow) - toolLength;
      for (const [offset, x] of [
        [0, -station],
        [stagger, station],
      ] as const) {
        const box = packageAt(t + offset);
        expect(x + extension * Math.sin(base)).toBeCloseTo(box.x, 6);
        expect(y).toBeCloseTo(beltY + box.y + cartonHeight, 6);
        expect(robotZ + extension * Math.cos(base)).toBeCloseTo(box.z, 6);
      }
    }
  });

  it("keeps the box on the rollers between stations with no jump at a handoff", () => {
    for (const t of [0, 0.5, stagger, stagger + 0.5]) {
      const a = packageAt(t - 0.000001),
        b = packageAt(t + 0.000001);
      expect(a.x).toBeCloseTo(b.x, 4);
      expect(a.y).toBeCloseTo(0, 6);
      expect(b.y).toBeCloseTo(0, 6);
      expect(a.z).toBeCloseTo(beltZ, 6);
      expect(b.z).toBeCloseTo(beltZ, 6);
    }
    expect(packageAt((stagger + 0.5) / 2).x).toBeCloseTo(0);
    expect(grip(1)).toEqual(grip(0));
  });

  it("keeps the framing locked and selects cartons at both desktop and phone widths", () => {
    for (const width of [390, 1365]) {
      const view = makeCamera();
      view.resize(width, width === 390 ? 330 : 487);
      const start = view.camera.matrixWorld.clone();
      const state = dispatch();
      for (let frame = 0; frame < 135; frame++) {
        const boxes = Array.from({ length: slots }, (_, i) => {
          const { age } = positionInLine(state.clock, i);
          const p = packageAt(age);
          return { position: new Vector3(p.x, p.y + beltY, p.z) };
        });
        const pick = targeting(view, boxes, []);
        for (const [i, box] of boxes.entries()) {
          if (!state.available(i)) continue;
          const { x, y, z } = box.position;
          const { u, v } = view.project(x, y + cartonHeight / 2, z);
          expect(pick.hit(u, v, state.pose.x, state.available)).toEqual({
            kind: "carton",
            index: i,
          });
        }
        state.step(1 / 30);
      }
      view.camera.updateMatrixWorld();
      expect(view.camera.matrixWorld.equals(start)).toBe(true);
    }
  });

  it("matches the pickup to the selected carton and places it on the pallet", () => {
    for (let t = 0; t < 40; t += 0.13) {
      for (let i = 0; i < slots; i++) {
        const job = jobFor(t, i, -4);
        if (!job) continue;
        const { age, ticket } = positionInLine(job.stop, i);
        expect(ticket).toBe(job.ticket);
        const box = packageAt(age);
        const pick = cranePose({ ...job, elapsed: job.pickup });
        expect(pick.x).toBeCloseTo(box.x, 6);
        expect(pick.z).toBeCloseTo(box.z, 6);
        expect(pick.y).toBeCloseTo(beltY + box.y + cartonHeight, 6);
        const place = cranePose({ ...job, elapsed: job.release });
        expect(place.x).toBeCloseTo(0);
        expect(place.z).toBeCloseTo(dockZ);
        expect(place.y).toBeCloseTo(palletY + cartonHeight);
      }
    }
  });

  it("removes only the selected cartons and reuses their meshes on the next pass", () => {
    const state = dispatch();
    state.select(4);
    state.select(5);
    expect(state.queued).toBe(5);
    for (let i = 0; i < 350; i++) state.step(1 / 30);
    expect(state.removed).toEqual(new Set([4, 5]));
    expect(state.delivered).toBe(2);
    expect(state.job).toBeUndefined();
    for (let i = 0; i < 1250; i++) state.step(1 / 30);
    expect(state.removed.size).toBe(0);
    expect(state.delivered).toBe(2);
  });
});

describe("suspended crane", () => {
  it("lags the trolley, swings past it on braking and settles", () => {
    const rig = suspension();
    rig.aim(0, 2.8);
    rig.step(1, false);
    rig.aim(6, 2.8);
    rig.step(0.15, false);
    expect(rig.pose.x).toBeGreaterThan(0);
    expect(rig.pose.x).toBeLessThan(6);
    expect(rig.pose.angle).toBeLessThan(0);
    rig.step(0.65, false);
    expect(rig.pose.angle).toBeGreaterThan(0);
    rig.aim(0, homeHeight);
    rig.step(4, false);
    expect(rig.parked).toBe(true);
  });

  it("keeps the cable taut and the carriage on its rails across rapid reversals", () => {
    for (const fps of [15, 30, 60, 120]) {
      const rig = suspension();
      for (let i = 0; i < fps * 6; i++) {
        rig.aim(Math.sin((i / fps) * 6) * 40, 3.6 + Math.cos((i / fps) * 8) * 2);
        rig.step(1 / fps, true);
        expect(Math.abs(rig.pose.x)).toBeLessThanOrEqual(reachLimit);
        expect(Math.abs(rig.pose.angle)).toBeLessThan(1);
        expect(rig.pose.y).toBeLessThanOrEqual(homeHeight);
        expect(rig.pose.y).toBeGreaterThan(2);
      }
    }
  });

  it("takes over a lifted carton and settles back over the cart on release", () => {
    const state = dispatch();
    state.select(4);
    for (let i = 0; i < 240; i++) {
      state.steer(7, 3.4);
      state.step(1 / 60);
    }
    expect(state.pose.loaded).toBe(true);
    expect(state.pose.x).toBeCloseTo(7, 1);
    state.steer(-9, 4);
    for (let i = 0; i < 20; i++) state.step(1 / 60);
    state.leave();
    for (let i = 0; i < 420; i++) {
      const before = state.pose;
      state.step(1 / 60);
      if (before.loaded && !state.pose.loaded) {
        expect(before.x).toBeCloseTo(0, 2);
        expect(before.z).toBeCloseTo(dockZ, 2);
        expect(before.y).toBeCloseTo(palletY + cartonHeight, 2);
      }
    }
    expect(state.delivered).toBe(1);
    expect(state.job).toBeUndefined();
  });
});

describe("campus pointer response", () => {
  it("selects individual trucks in screen space at either end of a camera move", () => {
    const view = makeCamera();
    const field = response(view);
    for (const [width, height] of [
      [1415, 505],
      [709, 350],
      [390, 330],
    ] as const) {
      view.resize(width, height);
      field.update(3, { u: 1, v: 0.7 });
      const cab = view.project(21.6, 1.86, -7.47);
      expect(cab.u).toBeLessThan(1);
      field.update(0, cab);
      expect(field.near(21.6, 1.86, -7.47, 0.135, 0.16)).toBeCloseTo(1);
      expect(field.near(27.3, 1.86, -7.47, 0.135, 0.16)).toBeLessThan(0.24);
      field.update(3, { u: 0, v: 0.3 });
      const lift = view.project(-21.33, 5.79, -9);
      expect(lift.u).toBeGreaterThan(0);
      field.update(0, lift);
      expect(field.near(-21.33, 5.79, -9, 0.39, 0.205)).toBeCloseTo(1);
    }
  });
  it("keeps the water under the cursor and returns to the exact opening camera after leaving", () => {
    const view = makeCamera();
    const field = response(view);
    const start = view.camera.position.clone();
    for (let i = 0; i < 45; i++) field.update(1 / 60, { u: 0.8, v: 0.77 });
    const road = view.project(11, 0, 12);
    field.update(0, road);
    expect(field.ground!.x).toBeCloseTo(11);
    expect(field.ground!.z).toBeCloseTo(12);
    expect(view.worldX(road.u, road.v, 12)).toBeCloseTo(11);
    expect(view.camera.position.distanceTo(start)).toBeGreaterThan(1);
    for (let i = 0; i < 90; i++) field.update(1 / 30);
    expect(view.camera.position.distanceTo(start)).toBeLessThan(0.001);
    expect(field.ground).toBeUndefined();
  });
});
