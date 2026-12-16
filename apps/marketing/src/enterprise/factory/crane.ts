import { Frame, steel, rail, dark, yellow } from "./parts.js";
import { type Dispatch, dockZ } from "./dispatch.js";
import { beltZ, cartonHeight } from "./motion.js";
import { cableTop } from "./suspension.js";
import { carton } from "./line.js";

export function crane(site: Frame) {
  // Bridge rolls along X. Its trolley traverses from the belt to the loading bay.
  for (const z of [beltZ, dockZ]) {
    site.metal(steel, 0, 6.41, z, 31.5, 0.2, 0.23);
    site.metal(rail, 0, 6.54, z, 31.5, 0.05, 0.31);
    for (const x of [-15.7, 15.7]) site.rod(steel, [x, 6.32, z], [x, 6.35, 0], 0.19, false);
  }
  const bridge = site.child();
  for (const x of [-0.56, 0.56]) {
    bridge.metal(steel, x, 6.06, 0, 0.17, 0.22, 4.32);
    for (const z of [beltZ, dockZ]) bridge.cylinder(dark, x, 6.14, z, 0.18, 0.24, "z");
  }
  bridge.box(yellow, 0, 6.25, 1.83, 2.06, 0.51, 0.41);
  for (let x = -0.77; x < 0.95; x += 0.36)
    bridge.rod(dark, [x - 0.1, 6.07, 2.042], [x + 0.1, 6.43, 2.042], 0.146, false);
  const trolley = bridge.child();
  trolley.box(dark, 0, 5.84, 0, 1.47, 0.34, 0.92);
  trolley.box(yellow, 0, 5.88, 0, 1.57, 0.16, 1);
  const indicator = trolley.child();
  indicator.light(0xffe4a6, 0, 5.81, 0.54, 0.9, 0.12, 0.07);
  const suspension = trolley.child();
  const head = trolley.child();
  for (const x of [-0.49, 0.49])
    for (const z of [-0.27, 0.27]) {
      suspension.cylinder(rail, x, -0.5, z, 0.044, 1);
      head.cylinder(dark, x, 0.067, z, 0.109, 0.134);
    }
  head.metal(steel, 0, 0.24, 0, 1.42, 0.26, 0.92);
  head.box(yellow, 0, 0.25, 0, 1.44, 0.13, 0.96);
  const cargo = head.child();
  carton(cargo, 0, -cartonHeight, 0, true);
  return (state: Dispatch) => {
    const pose = state.pose;
    bridge.position.x = pose.x;
    trolley.position.z = pose.z;
    const length = cableTop - pose.y;
    suspension.position.y = cableTop + 0.3;
    suspension.scale.y = length;
    suspension.rotation.z = pose.angle;
    head.position.set(length * Math.sin(pose.angle), cableTop - length * Math.cos(pose.angle), 0);
    indicator.visible = !!state.job;
    cargo.visible = pose.loaded;
  };
}
