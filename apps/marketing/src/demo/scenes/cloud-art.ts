import { corners, HALF, RADIUS, stackLayout, type Layout, type StackPose } from "./cloud-stack.js";

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface CloudFrame {
  width: number;
  height: number;
  pose: StackPose;
}
type Stops = [number, string][];

function stops(gradient: CanvasGradient, colors: Stops) {
  for (const [position, color] of colors) gradient.addColorStop(position, color);
  return gradient;
}

function glow(ctx: Context, x: number, y: number, w: number, h: number, colors: Stops) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(w, h);
  ctx.fillStyle = stops(ctx.createRadialGradient(0, 0, 0, 0, 0, 1), colors);
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

function stroke(ctx: Context, path: Path2D, ink: string | CanvasGradient, weight: number, dy = 0) {
  ctx.save();
  ctx.translate(0, dy);
  ctx.lineWidth = weight;
  ctx.strokeStyle = ink;
  ctx.stroke(path);
  ctx.restore();
}

// Brushed metal and optical glass see the same bank of softboxes. Sample their
// reflections along the rounded corners; interpolate across the flat faces.
function shells(ctx: Context, pose: StackPose, layout: Layout) {
  const { angle, tilt, light } = pose;
  const { width, baseHeight, bodyHeight, lidHeight } = layout;
  const arcs = corners(angle, tilt);
  const front = new Path2D();
  const face = new Path2D();
  for (const a of arcs) {
    front.ellipse(a.x, a.y, RADIUS, RADIUS * tilt, 0, a.start, a.end);
  }
  face.addPath(front);
  for (const a of arcs) {
    face.ellipse(-a.x, -a.y, RADIUS, RADIUS * tilt, 0, a.start + Math.PI, a.end + Math.PI);
  }
  face.closePath();
  const band = (h: number) => {
    const path = new Path2D(front);
    for (let i = arcs.length - 1; i >= 0; i--) {
      const a = arcs[i]!;
      path.ellipse(a.x, a.y + h, RADIUS, RADIUS * tilt, 0, a.end, a.start, true);
    }
    path.closePath();
    return path;
  };
  const metal = ctx.createLinearGradient(-width, 0, width, 0);
  const glass = ctx.createLinearGradient(-width, 0, width, 0);
  const rim = ctx.createLinearGradient(-width, 0, width, 0);
  // A nearby light crosses a flat face gradually rather than flashing the whole panel.
  const sample = (x: number, normal: number) => {
    const u = Math.max(0, Math.min(1, 0.5 + x / (width * 2)));
    const a = normal - x * 0.00048 - 0.12 * light;
    const strip = (at: number, spread: number) => Math.exp(-(((a - at) / spread) ** 2));
    const cool = strip(2.25, 0.15) + 0.69 * strip(2.99, 0.1) + 0.19 * strip(1.64, 0.3);
    const hot = strip(0.1, 0.15) + 0.22 * strip(0.51, 0.15);
    const black = strip(1.88, 0.22) + 0.64 * strip(2.68, 0.14);
    const base = 42 - 32 * black + (Math.sin(normal * 2) ** 2 + 0.65) * 59 * cool;
    const warm = 158 * hot;
    metal.addColorStop(
      u,
      `rgb(${base + warm + 3} ${base + 0.55 * warm} ${base + 0.26 * warm - 1})`,
    );
    const edge = 117 + 170 * cool + 185 * hot + 90 * strip(1.31, 0.32);
    rim.addColorStop(u, `rgb(${edge + 56 * hot} ${edge - 21 * hot} ${edge - 67 * hot})`);
    const white =
      22 +
      cool * 63 +
      165 * (strip(2.3, 0.05) + strip(2.96, 0.05) + strip(0.08, 0.047) + strip(3.22, 0.04));
    const fire = warm + 195 * strip(2.14, 0.1) + 140 * strip(1.27, 0.35) + 180 * strip(0.83, 0.036);
    glass.addColorStop(u, `rgba(${white + fire},${white + 0.52 * fire},${white + 0.3 * fire},.88)`);
  };
  let last = width;
  for (const arc of arcs) {
    const start = arc.x + RADIUS * Math.cos(arc.start);
    const steps = Math.ceil((last - start) / 24);
    for (let j = 1; j < steps; j++) sample(last + ((start - last) * j) / steps, arc.start);
    const count = Math.max(1, Math.ceil((arc.end - arc.start) * 38));
    for (let j = 0; j <= count; j++) {
      const a = arc.start + ((arc.end - arc.start) * j) / count;
      last = arc.x + RADIUS * Math.cos(a);
      sample(last, a);
    }
  }
  return {
    face,
    front,
    base: band(baseHeight),
    body: band(bodyHeight),
    lid: band(lidHeight),
    metal,
    glass,
    rim,
  };
}

type Shells = ReturnType<typeof shells>;

// A small repeating finish avoids generating or downloading a material map.
function makeGrain(ctx: Context) {
  const tile =
    typeof document === "undefined"
      ? new OffscreenCanvas(128, 128)
      : document.createElement("canvas");
  tile.width = tile.height = 128;
  const paint = tile.getContext("2d")!;
  const pixels = paint.createImageData(128, 128);
  let seed = 717;
  for (let i = 0; i < pixels.data.length; i += 4) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const l = seed >>> 24;
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = l;
    pixels.data[i + 3] = 8;
  }
  paint.putImageData(pixels, 0, 0);
  return ctx.createPattern(tile, "repeat");
}

function hardware(ctx: Context, layout: Layout, pose: StackPose) {
  const { cos, sin, baseHeight } = layout;
  if (cos <= 0) return;
  const row = baseHeight * 0.55;
  const lamp = 158;
  const x = cos * lamp + sin * HALF;
  const y = row + pose.tilt * (cos * HALF - sin * lamp);
  glow(ctx, x, y, 32, 29, [
    [0, "#ffcf989e"],
    [0.3, "#ffac6950"],
    [1, "#ff964800"],
  ]);
  ctx.save();
  // Local coordinates on the front panel, including foreshortening at grazing angles.
  ctx.transform(cos, -sin * pose.tilt, 0, 1, sin * HALF, row + pose.tilt * cos * HALF);
  ctx.fillStyle = "#fff7e9";
  ctx.beginPath();
  ctx.arc(lamp, 0, 5, 0, Math.PI * 2);
  ctx.fill();
  for (let i = 0; i < 9; i++) {
    const xx = 207 + i * 15;
    ctx.beginPath();
    ctx.arc(xx, 1, 5.4, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff42";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(xx, 0, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = "#080707";
    ctx.fill();
  }
  ctx.restore();
}

function chassis(
  ctx: Context,
  s: Shells,
  layout: Layout,
  pose: StackPose,
  grain: CanvasPattern | null,
  base: boolean,
) {
  const height = base ? layout.baseHeight : layout.bodyHeight;
  const band = base ? s.base : s.body;
  const opening = base ? pose.lower : pose.upper;
  const lx = pose.light * 80;
  ctx.save();
  ctx.translate(0, base ? layout.base : layout.middle);
  ctx.fillStyle = s.metal;
  ctx.fill(band);
  ctx.save();
  ctx.clip(band);
  glow(ctx, lx, 158, 485, 205, [
    [0, "#ad988a21"],
    [1, "#d3c6b600"],
  ]);
  glow(ctx, -306 + lx, 130, 102, 241, [
    [0, "#ffeae936"],
    [1, "#ffffff00"],
  ]);
  if (grain) {
    ctx.fillStyle = grain;
    ctx.fill(band);
  }
  stroke(ctx, s.front, "#090807b0", 4, height);
  if (base) hardware(ctx, layout, pose);
  ctx.restore();
  ctx.fillStyle = "#231f21";
  ctx.fill(s.face);
  ctx.save();
  ctx.clip(s.face);
  ctx.globalAlpha = Math.min(1, 0.22 + Math.max(0, opening) * 0.78) * (base ? 0.84 : 1);
  glow(ctx, lx, 69, 493, 213, [
    [0, "#f9af7e"],
    [0.26, "#b67454"],
    [0.56, "#623d32"],
    [1, "#281c1900"],
  ]);
  glow(ctx, layout.width, 44, 148, 180, [
    [0, "#ffa86dc9"],
    [1, "#ffa86d00"],
  ]);
  glow(ctx, -layout.width, 76, 218, 240, [
    [0, "#f2f1f363"],
    [1, "#ffffff00"],
  ]);
  if (grain) {
    ctx.fillStyle = grain;
    ctx.fill(s.face);
  }
  ctx.restore();
  stroke(ctx, s.front, s.rim, 2.2);
  stroke(ctx, s.front, "#f3d5c13b", 3.8, -1.5);
  ctx.restore();
}

function crown(ctx: Context, s: Shells, layout: Layout, pose: StackPose) {
  const { width, lid, lidHeight } = layout;
  const { light, power, tilt } = pose;
  const lx = light * 110;
  ctx.save();
  ctx.translate(0, lid);
  ctx.fillStyle = s.glass;
  ctx.fill(s.lid);
  ctx.save();
  ctx.clip(s.lid);
  // Secondary images of the lip, seen through the polished edge.
  stroke(ctx, s.front, "#1c0a0445", 12, 13);
  stroke(ctx, s.front, "#fff6e974", 5, 6);
  stroke(ctx, s.front, "#efbd9f9c", 3, lidHeight - 3);
  glow(ctx, lx, 196, 347, 74, [
    [0, "#ffcb94dc"],
    [0.49, "#ff996760"],
    [1, "#ff976800"],
  ]);
  glow(ctx, -410 + lx, 89, 89, 47, [
    [0, "#fffefaab"],
    [1, "#ffffff00"],
  ]);
  // Stray light from the emitter grazes the inner surface near the front bevel.
  glow(ctx, 295 + lx, 140, 118, 42, [
    [0, "#ffebdbdd"],
    [0.26, "#ffb08091"],
    [1, "#ffbe8100"],
  ]);
  ctx.restore();
  stroke(ctx, s.front, s.rim, 2.5, lidHeight);

  // The core and its reflection are circular in the lid's plane.
  ctx.save();
  ctx.clip(s.face);
  ctx.fillStyle = stops(ctx.createLinearGradient(-width, 0, width, 100), [
    [0, "#464044"],
    [0.35, "#71534a"],
    [0.67, "#754e40"],
    [1, "#472924"],
  ]);
  ctx.fill(s.face);
  glow(ctx, lx, 176, 450, 205, [
    [0, "#ffc69d98"],
    [1, "#f8926400"],
  ]);
  glow(ctx, 440 + lx, -90, 298, 180, [
    [0, "#ffb57b6b"],
    [1, "#ffb58100"],
  ]);
  glow(ctx, -375 + lx, -80, 340, 215, [
    [0, "#edf5ff29"],
    [1, "#ffffff00"],
  ]);
  glow(ctx, 0, 0, 311 + power * 65, 127 + power * 29, [
    [0, "#fff4d3"],
    [0.42, "#ffcb95cf"],
    [0.68, "#ff95615c"],
    [1, "#ff976000"],
  ]);
  ctx.scale(1, tilt * 1.14);
  const core = ctx.createRadialGradient(0, 25, 32, 0, 0, 190);
  stops(core, [
    [0, "#fffef2"],
    [0.72, "#fff7d7"],
    [1, "#ffe1ca"],
  ]);
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(0, 0, 181, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Bevels and specular highlights wrap around both the front and back edges.
  stroke(ctx, s.face, "#fcd8c252", 10);
  stroke(ctx, s.face, s.rim, 3);
  ctx.save();
  ctx.scale(0.978, 0.955);
  stroke(ctx, s.face, "#30140750", 6);
  stroke(ctx, s.face, "#ffecd78f", 2);
  ctx.restore();
  const lip = stops(ctx.createLinearGradient(-width, 0, width, 0), [
    [0, "#fff6ee"],
    [0.17, "#e0deda8a"],
    [0.3, "#ffbf93"],
    [0.333, "#fffcee"],
    [0.38, "#ffbb85"],
    [0.58 + 0.15 * light, "#fffced"],
    [0.82, "#ffbc9f"],
    [0.89, "#fff3df"],
    [0.94, "#ffb376"],
    [1, "#fff0d9"],
  ]);
  stroke(ctx, s.front, lip, 4.5);
  stroke(ctx, s.front, "#ffdec776", 2, -6);
  ctx.restore();
}

function reflection(ctx: Context, layout: Layout, pose: StackPose, s: Shells) {
  const { base, baseHeight, width, cos, sin } = layout;
  const foot = base + baseHeight;
  const floor = foot + width * pose.tilt;
  glow(ctx, 0, floor + 56, 495, 147, [
    [0, "#d58953ad"],
    [0.36, "#b6734d60"],
    [1, "#8c492500"],
  ]);
  const x = width - 36;
  glow(ctx, -x, foot + 10, 84, 163, [
    [0, "#fbe7d928"],
    [1, "#ffeae100"],
  ]);
  glow(ctx, x, foot + 32, 72, 162, [
    [0, "#f6945340"],
    [1, "#e3794200"],
  ]);
  // The contact shadow follows the footprint, including its rotating corners.
  ctx.save();
  ctx.translate(0, foot);
  const scale = ctx.getTransform().a;
  ctx.shadowColor = "#040202";
  ctx.shadowBlur = 24 * scale;
  ctx.shadowOffsetY = 11 * scale;
  ctx.fillStyle = "#090606";
  ctx.fill(s.face);
  ctx.restore();
  if (cos > 0) {
    const y = foot + pose.tilt * (cos * HALF - sin * 158);
    ctx.globalAlpha = Math.min(1, cos * 3);
    glow(ctx, cos * 158 + sin * HALF, y + baseHeight * 0.63, 37, 94, [
      [0, "#ffc19363"],
      [0.47, "#fd9f6c33"],
      [1, "#ff985f00"],
    ]);
    ctx.globalAlpha = 1;
  }
}

export function createRenderer(ctx: Context) {
  const grain = makeGrain(ctx);
  return ({ width, height, pose }: CloudFrame) => {
    if (ctx.canvas.width !== width) ctx.canvas.width = width;
    if (ctx.canvas.height !== height) ctx.canvas.height = height;
    const layout = stackLayout(pose);
    const zoom = 1 + 0.075 * (1 - pose.lower);
    const scale = Math.min(width / 1470, height / 980) * zoom;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.setTransform(scale, 0, 0, scale, width / 2, height * 0.47);
    const surfaces = shells(ctx, pose, layout);
    reflection(ctx, layout, pose, surfaces);
    chassis(ctx, surfaces, layout, pose, grain, true);
    chassis(ctx, surfaces, layout, pose, grain, false);
    crown(ctx, surfaces, layout, pose);
  };
}
