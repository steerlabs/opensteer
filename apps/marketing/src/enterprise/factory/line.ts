import { Frame, steel, dark, rail, yellow } from "./parts.js";
import {
  beltY,
  beltZ,
  robotZ,
  hubY,
  upper,
  forearm,
  cartonHeight,
  toolLength,
  cycle,
  station,
  stagger,
  reach,
  joints,
  packageAt,
} from "./motion.js";

import { type Dispatch, slots, positionInLine } from "./dispatch.js";

const orange = 0xf36a0b;
function link(g: Frame, length: number, width: number) {
  g.box(orange, 0, length / 2, 0, width, length, width * 0.93);
  g.box(orange, 0, length * 0.43, 0, width * 1.13, length * 0.7, width * 1.1);
  for (const side of [-1, 1]) {
    g.metal(dark, side * width * 0.55, length * 0.53, 0, 0.045, length * 0.48, width * 0.5);
    g.rod(
      steel,
      [side * width * 0.48, 0.22, -width * 0.61],
      [side * width * 0.48, length - 0.14, -width * 0.61],
      0.095,
    );
    g.rod(
      dark,
      [side * width * 0.48, 0.22, -width * 0.61],
      [side * width * 0.48, length * 0.56, -width * 0.61],
      0.16,
    );
  }
  // Cable loop and clamps on the back of each arm.
  for (let i = 0; i < 10; i++) {
    const t = i / 10;
    const depth = (u: number) => -width * (0.51 + Math.sin(u * Math.PI) * 0.72);
    g.rod(
      dark,
      [0, 0.21 + t * length, depth(t)],
      [0, 0.21 + (t + 0.1) * length, depth(t + 0.1)],
      0.1,
    );
  }
  g.cylinder(orange, 0, length, 0, width * 0.82, width * 1.56, "x");
  g.cylinder(dark, 0, length, 0, width * 0.58, width * 1.68, "x");
  g.cylinder(steel, 0, length, 0, width * 0.39, width * 1.79, "x");
}
function arm(site: Frame, x: number) {
  site.footprint(x, 0.025, robotZ, 5, 4.4);
  site.metal(steel, x, 0.13, robotZ, 1.85, 0.22, 1.85);
  site.cylinder(dark, x, 0.45, robotZ, 0.8, 0.57);
  site.cylinder(rail, x, 0.76, robotZ, 0.73, 0.09);
  const rotary = site.child(x, 0, robotZ);
  rotary.cylinder(orange, 0, 0.93, 0, 0.69, 0.28);
  rotary.box(orange, 0, 1.38, 0, 1.05, 0.66, 0.96);
  rotary.cylinder(orange, 0, hubY, 0, 0.62, 1.24, "x");
  rotary.cylinder(dark, 0, hubY, 0, 0.48, 1.36, "x");
  rotary.cylinder(rail, 0, hubY, 0, 0.24, 1.43, "x");
  const shoulder = rotary.child(0, hubY, 0);
  link(shoulder, upper, 0.57);
  const elbow = shoulder.child(0, upper, 0);
  link(elbow, forearm, 0.42);
  elbow.box(dark, 0, -0.45, 0, 0.58, 0.72, 0.57);
  elbow.box(orange, 0, -0.45, 0, 0.61, 0.24, 0.61);
  const wrist = elbow.child(0, forearm, 0);
  wrist.cylinder(dark, 0, -0.28, 0, 0.215, 0.33);
  wrist.cylinder(rail, 0, -0.415, 0, 0.29, 0.1);
  wrist.metal(yellow, 0, -0.49, 0, 1.1, 0.09, 0.9);
  for (const dx of [-0.39, 0.39])
    for (const dz of [-0.31, 0.31]) {
      wrist.cylinder(dark, dx, -toolLength + 0.05, dz, 0.11, 0.1);
    }
  return (phase: number) => {
    const a = joints(phase);
    rotary.rotation.y = a.base;
    shoulder.rotation.x = a.shoulder;
    elbow.rotation.x = a.elbow;
    wrist.rotation.x = -a.elbow - a.shoulder;
    // Counter rotate the tool so the box stays square with the rollers.
    wrist.rotation.order = "XYZ";
    wrist.rotation.y = -a.base;
  };
}

function priority(group: Frame, x: number, y: number, z: number) {
  group.box(0xeb5c19, x, y + 0.47, z, 1.405, 0.95, 1.06);
  for (const dx of [-0.52, 0.52]) group.light(0xffe2b4, x + dx, y + 0.47, z, 0.12, 0.97, 1.08);
  for (const dx of [-0.19, 0.13]) {
    group.rod(
      0xfff0d6,
      [x + dx - 0.1, y + 0.72, z + 0.56],
      [x + dx + 0.1, y + 0.47, z + 0.56],
      0.115,
      false,
    );
    group.rod(
      0xfff0d6,
      [x + dx + 0.1, y + 0.47, z + 0.56],
      [x + dx - 0.1, y + 0.22, z + 0.56],
      0.115,
      false,
    );
  }
}
export function carton(group: Frame, x: number, y: number, z: number, express = false) {
  if (express) return priority(group, x, y, z);
  const h = cartonHeight;
  group.box(0xb88252, x, y + h / 2, z, 1.38, h, 1.04);
  group.box(0xdeac72, x, y + h / 2, z, 0.18, h + 0.012, 1.05);
  group.box(0xd8d2bd, x + 0.4, y + 0.57, z + 0.525, 0.41, 0.31, 0.008);
  for (let i = 0; i < 7; i++)
    group.box(
      0x392817,
      x + 0.26 + i * 0.045,
      y + 0.58,
      z + 0.535,
      i % 2 ? 0.027 : 0.014,
      0.16,
      0.007,
    );
  group.box(0x614431, x - 0.4, y + 0.18, z + 0.526, 0.32, 0.05, 0.009);
}

function conveyor(site: Frame, start: number, end: number) {
  const width = end - start,
    center = (start + end) / 2;
  site.footprint(center, 0.02, beltZ, width * 1.55, 3.6);
  for (let x = start + 0.17; x < end; x += 0.255)
    site.cylinder(0x859095, x, beltY - 0.105, beltZ, 0.105, 1.36, "z");
  for (const d of [-0.76, 0.76]) {
    site.metal(steel, center, 0.86, beltZ + d, width, 0.37, 0.12);
    site.box(yellow, center, 1.02, beltZ + d, width, 0.065, 0.15);
    site.metal(rail, center, 0.68, beltZ + d, width, 0.05, 0.16);
    for (let x = start + 0.25; x < end - 0.05; x += 1.34) {
      site.metal(steel, x, 0.38, beltZ + d, 0.11, 0.76, 0.11);
      site.metal(dark, x, 0.05, beltZ + d, 0.24, 0.09, 0.26);
      site.cylinder(dark, x, 0.87, beltZ + d, 0.09, 0.18, "z");
    }
  }
}
export function line(site: Frame) {
  const outside = station + reach - 0.85,
    inside = station - reach + 0.85;
  conveyor(site, -16, -outside);
  conveyor(site, -inside, inside);
  conveyor(site, outside, 16);
  const left = arm(site, -station),
    right = arm(site, station);
  const boxes = Array.from({ length: slots }, () => {
    const box = site.child();
    const marked = box.child();
    carton(box, 0, 0, 0);
    priority(marked, 0, 0, 0);
    return { box, marked };
  });
  return {
    boxes,
    update(state: Dispatch, preview: number | undefined) {
      const time = state.clock / cycle;
      let leftPhase = time % 1,
        rightPhase = (time + 3 - stagger) % 1;
      boxes.forEach(({ box, marked }, index) => {
        const { age, ticket } = positionInLine(state.clock, index);
        const p = packageAt(age);
        const missing = state.removed.has(ticket);
        if (missing) {
          // Skip the empty slot. The return pose at both ends is identical.
          if (age >= -0.25 && age < 0.75) leftPhase = 0.75;
          if (age >= stagger - 0.25 && age < stagger + 0.75) rightPhase = 0.75;
        }
        box.visible = !missing && Math.abs(p.x) < 15.6;
        box.position.set(p.x, beltY + p.y, p.z);
        marked.visible =
          state.job?.ticket === ticket || state.queued === index || preview === index;
      });
      left(leftPhase);
      right(rightPhase);
    },
  };
}
