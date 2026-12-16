import * as T from "three";
import { spring, type ResponseField } from "./response.js";
import { falloff, Frame, steel, dark, rail, yellow } from "./parts.js";

export function hall(site: Frame) {
  const deck = site.child();
  deck.box(0x5b5854, 0, -0.08, -4.75, 32, 0.18, 10);
  deck.metal(0x53483b, 0, 4, -9.3, 31.8, 8, 0.22);
  for (let i = -15.7; i < 16; i += 0.36) deck.metal(steel, i, 4.0, -9.17, 0.06, 8, 0.12);
  for (let k = -14; k <= 14; k += 2) {
    deck.box(0x655448, k, 2.1, -8.4, 1.88, 4.2, 1.4);
    for (let j = 0; j < 4; j++) {
      deck.box(dark, k, 1.18 + j * 0.72, -7.68, 0.8, 0.56, 0.05);
      for (let l = 0; l < 3; l++)
        deck.light(
          l === 1 ? 0xff8b36 : 0xbee1cf,
          k - 0.25 + l * 0.2,
          1.28 + j * 0.72,
          -7.63,
          0.08,
          0.07,
          0.02,
        );
    }
    deck.metal(steel, k - 1, 3.9, -7.5, 0.14, 7.8, 0.18);
    deck.metal(yellow, k, 3.9, -6.3, 0.045, 1.3, 0.05);
  }
  deck.metal(dark, 0, 3.36, -6.98, 31, 0.26, 1.7);
  for (const y of [3.65, 4.1, 4.55]) deck.metal(yellow, 0, y, -6.31, 31, 0.06, 0.06);
  for (const y of [4.5, 4.96, 5.35, 6.05, 6.48]) {
    deck.cylinder(y === 5.35 ? yellow : rail, 0, y, -8.38, 0.155, 31, "x");
    for (let k = -14; k <= 14; k += 4) deck.cylinder(steel, k, y, -8.38, 0.205, 0.15, "x");
  }
  for (let i = -3; i <= 3; i++) {
    const x = i * 4.6;
    deck.metal(steel, x, 6.55, -3.91, 0.21, 0.18, 8.7);
    for (const z of [-3.5, -6.5]) {
      deck.box(0x3d3831, x, 6.44, z, 3.6, 0.16, 0.4);
      deck.light(0xffe0ac, x, 6.35, z, 3.5, 0.065, 0.39);
      deck.lamp(x, 6.27, z, 1.8, 0xffa953);
    }
  }
  for (const x of [-11, -5, 0, 5, 11]) {
    const spot = new T.PointLight(0xffc17d, 105, 12);
    spot.position.set(x, 5.94, -1.56);
    site.add(spot);
    deck.footprint(x, 0.026, -2, 10, 11, 0x9a5a2d);
  }
  for (const x of [-15.7, 15.7]) {
    deck.metal(dark, x, 3.9, 0, 0.26, 7.8, 0.37);
    for (const z of [-0.2, 0.2]) deck.metal(steel, x, 3.9, z, 0.44, 7.8, 0.07);
    deck.box(yellow, x, 0.71, 0, 0.52, 1.4, 0.57);
    for (const y of [0.3, 0.7, 1.1]) deck.box(dark, x, y, 0, 0.53, 0.14, 0.59);
  }
  for (const side of [-1, 1]) {
    const x = 14.1 * side;
    // Open passage for the belt, enclosed on the outside and above.
    deck.box(0x33404b, x, 3.18, -2.6, 3.1, 1.32, 4.4);
    deck.box(0x33404b, x, 1.26, -3.7, 3.1, 2.52, 2.2);
    deck.box(0x33404b, x, 1.26, -0.61, 3.1, 2.52, 0.42);
    deck.box(dark, x + side * 1.5, 1.27, -1.65, 0.1, 2.54, 1.96);
    deck.box(0x33404b, x, 0.37, -1.65, 3.1, 0.74, 2.1);
    deck.light(0xffcb88, x - side * 1.49, 2.51, -1.65, 0.08, 0.06, 1.68);
    deck.box(0xa09986, x, 2.07, -0.39, 2.94, 3.35, 0.06);
    deck.box(0x2a3034, x, 2.34, -0.32, 2.5, 1.72, 0.12);
    for (let i = 0; i < 10; i++) deck.metal(steel, x, 1.59 + i * 0.16, -0.25, 2.35, 0.04, 0.09);
    deck.light(0x8dffad, x, 3.46, -0.33, 0.32, 0.1, 0.09);
    deck.metal(steel, x, 4.15, -2.3, 1.55, 0.64, 2);
    for (let i = 0; i < 4; i++) {
      const pipe = side * (11.9 + 0.43 * i);
      deck.cylinder(rail, pipe, 3.4, -4, 0.15, 6);
      deck.cylinder(steel, pipe, 4.6, -4, 0.2, 0.19);
    }
  }
  // Lattice girders, ribbed roof and service equipment.
  const roof = site.child();
  roof.metal(0x232b34, 0, 7.69, -4.35, 32.9, 0.46, 10.1);
  for (let i = -16; i < 16; i += 0.48) roof.metal(0x526069, i, 7.94, -4.35, 0.052, 0.092, 10);
  for (const y of [6.84, 7.48, 7.88]) roof.metal(steel, 0, y, 0.76, 33, 0.15, 0.26);
  for (let i = -16; i < 16; i++) {
    roof.rod(
      steel,
      [i, i % 2 ? 6.84 : 7.47, 0.74],
      [i + 1, i % 2 ? 7.47 : 6.84, 0.74],
      0.092,
      false,
    );
  }
  for (const x of [-12, -8, 9, 13]) {
    roof.metal(0x515c60, x, 8.51, -5, 3, 1.18, 2.75);
    for (let j = 0; j < 6; j++) roof.metal(dark, x, 8.16 + j * 0.142, -3.6, 2.6, 0.09, 0.08);
    for (const dx of [-0.65, 0.65]) roof.cylinder(dark, x + dx, 9.16, -5, 0.57, 0.17);
  }
  for (let i = 0; i < 3; i++) {
    roof.cylinder(steel, 0, 8.29, -1.6 - i * 0.52, 0.17, 30, "x");
    for (let x = -14; x <= 14; x += 3)
      roof.cylinder(steel, x, 8.29, -1.6 - i * 0.52, 0.21, 0.18, "x");
  }
  // Hinged vents along the near roof edge. The handle follows the lid
  // and the opening reveals the warm light of the line underneath.
  const vents = Array.from({ length: 12 }, (_, i) => {
    const x = (i - 5.5) * 2.53;
    roof.light(0xe6a359, x, 8.015, -0.4, 2.28, 0.01, 1.49);
    const hinge = roof.child(x, 8.08, -1.22);
    hinge.metal(0x2d3841, 0, 0, 0.84, 2.43, 0.12, 1.68);
    hinge.metal(0x81888a, 0, 0, 1.64, 2.43, 0.15, 0.08);
    for (const dx of [-1.12, -0.56, 0, 0.56, 1.12])
      hinge.metal(steel, dx, 0.068, 0.84, 0.055, 0.045, 1.66);
    const motor = spring();
    return (field: ResponseField, dt: number) => {
      const proximity = field.near(x, 8.53, -0.32, 0.148, 0.105);
      hinge.rotation.x = -motor.step(proximity * 1.08, dt, proximity > 0.14 ? 12 : 5);
    };
  });
  const stacks = [-5.9, -5, 5.7];
  for (const x of stacks) {
    roof.cylinder(steel, x, 9.3, -6, 0.31, 3.2);
    roof.cylinder(dark, x, 10.81, -6, 0.35, 0.16);
    roof.cylinder(steel, x, 8.44, -6, 0.48, 1);
  }
  // Water vapour drifts with the same crosswind over all three stacks.
  const count = 18;
  const cloud = new T.InstancedMesh(
    new T.PlaneGeometry(),
    new T.MeshBasicMaterial({
      map: falloff,
      depthWrite: false,
      transparent: true,
      opacity: 0.16,
      toneMapped: false,
    }),
    stacks.length * count,
  );
  cloud.frustumCulled = false;
  site.add(cloud);
  const matrix = new T.Matrix4(),
    colour = new T.Color();
  // Each puff retains lateral momentum until it dissipates or is recycled.
  const offsets = new Float32Array(cloud.count);
  const speeds = new Float32Array(cloud.count);
  const gust = (x: number, dx: number) => {
    if (!dx) return;
    for (let id = 0; id < cloud.count; id++) {
      const source = stacks[Math.floor(id / count)]! + offsets[id]!;
      const distance = Math.abs(source - (x - dx * 0.5));
      const force = Math.exp((-distance * distance) / 46) * 0.82 * dx;
      speeds[id] = T.MathUtils.clamp(speeds[id]! + force, -6, 6);
    }
  };
  const pressure = stacks.map(() => spring());
  const steam = (seconds: number, dt: number, field: ResponseField) => {
    for (const vent of vents) vent(field, dt);
    stacks.forEach((x, index) => {
      const rush = pressure[index]!.step(field.near(x, 11.4, -6, 0.26, 0.17), dt, 6);
      for (let i = 0; i < count; i++) {
        const id = index * count + i;
        const age = (seconds * 0.27 + i / count + index * 0.21) % 1;
        if (age < dt * 0.27) {
          offsets[id] = 0;
          speeds[id] = 0;
        }
        speeds[id] = speeds[id]! * Math.exp(-1.8 * dt);
        offsets[id] = offsets[id]! + speeds[id]! * dt;
        const scale = 0.64 + age * (2.8 + rush * 1.8);
        const drift = age * (2.6 * age + 0.36 * Math.sin(id * 3.4 + age * 11));
        matrix
          .makeScale(scale, scale * 0.89, 1)
          .setPosition(x + drift + offsets[id]!, 10.9 + age * (4 + 2 * rush), -6);
        cloud.setMatrixAt(id, matrix);
        cloud.setColorAt(id, colour.setScalar((1 - age) ** 2 * (0.49 + 0.55 * rush)));
      }
    });
    cloud.instanceMatrix.needsUpdate = true;
    cloud.instanceColor!.needsUpdate = true;
  };
  return { roof, steam, gust };
}
