import * as T from "three";
import { dark, steel, type Frame } from "./parts.js";
import { spring, type ResponseField } from "./response.js";

export function office(site: Frame) {
  // Follow the slight slope of the two ribbon windows. Each bank of slats
  // retracts independently, like a row of motorised exterior sun shades.
  const z = -10.88;
  const panels = Array.from({ length: 22 }, (_, i) => {
    const column = i % 11;
    const x = -35.28 + column * 1.56;
    const y = 6.32 + 0.036 * column - Math.floor(i / 11) * 2.38;
    const drop = 0.74 + 0.5 * (1 + Math.cos(i * 2.75));
    return { x, y, drop, motor: spring(drop), open: false, inside: false };
  });
  const slats = 10;
  const blinds = new T.InstancedMesh(
    new T.BoxGeometry(1.54, 0.056, 0.09),
    new T.MeshStandardMaterial({ color: 0x77583c, metalness: 0.32, roughness: 0.62 }),
    panels.length * slats,
  );
  blinds.frustumCulled = false;
  site.add(blinds);
  const m = new T.Matrix4();
  // A glass lift runs along the outside of the office between the floors.
  const x = -21.33;
  const shaft = site.child(x, 0, -9.95);
  shaft.metal(steel, 0, 7.18, 0, 2.19, 0.24, 1.9);
  shaft.box(dark, 0, 3.61, -0.7, 1.91, 7.12, 0.15);
  for (const side of [-1, 1]) {
    shaft.metal(steel, 0.94 * side, 3.55, 0, 0.12, 7.1, 1.57);
    shaft.metal(0x959186, 0.51 * side, 3.55, -0.46, 0.038, 7.1, 0.044);
    shaft.metal(steel, 0.71 * side, 3.55, 0.84, 0.044, 7.1, 0.053);
  }
  for (const y of [0.4, 2.43, 4.62, 6.93]) shaft.metal(steel, 0, y, 0.86, 2, 0.084, 0.08);
  const lift = shaft.child();
  lift.box(0x96714b, 0, 0, 0, 1.75, 1.95, 1.23);
  lift.light(0xc68f54, 0, 0.05, 0.64, 1.56, 1.57, 0.03);
  lift.light(0xffebbf, 0, 0.81, 0.65, 1.52, 0.107, 0.07);
  lift.metal(dark, 0, 0, 0.66, 0.045, 1.82, 0.07);
  lift.metal(steel, 0, -0.36, 0.67, 1.64, 0.053, 0.08);
  const elevation = spring(1.45);
  let floor = 1.45;
  return (field: ResponseField, dt: number) => {
    panels.forEach((panel, i) => {
      const { x, y, drop, motor } = panel;
      const near = field.near(x, y - 0.67, z, 0.137, 0.139);
      // A sweep toggles the shades it crosses. A second pass draws them.
      if (!panel.inside && near > 0.48) {
        panel.inside = true;
        panel.open = !panel.open;
      } else if (near < 0.16) panel.inside = false;
      const height = motor.step(panel.open ? 0.05 : drop, dt, panel.open ? 10 : 6);
      for (let j = 0; j < slats; j++) {
        m.makeTranslation(x, y - (j * height) / slats, z);
        blinds.setMatrixAt(i * slats + j, m);
      }
    });
    blinds.instanceMatrix.needsUpdate = true;
    const upper = field.near(x, 5.8, -9, 0.39, 0.205);
    const middle = field.near(x, 3.45, -9, 0.39, 0.13);
    const lower = field.near(x, 1.45, -9, 0.35, 0.115);
    if (upper > 0.4 && upper >= middle) floor = 5.79;
    else if (middle > 0.36 && middle > lower) floor = 3.55;
    else if (lower > 0.34) floor = 1.45;
    lift.position.y = elevation.step(floor, dt, 3.85);
  };
}
