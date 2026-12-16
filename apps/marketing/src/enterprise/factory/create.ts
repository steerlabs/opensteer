import * as T from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { Frame } from "./parts.js";
import { line } from "./line.js";
import { hall } from "./hall.js";
import { flight } from "./flight.js";
import { office } from "./office.js";
import { yard } from "./yard.js";
import { response, spring } from "./response.js";
import { traffic } from "./traffic.js";
import { dispatch, dockZ } from "./dispatch.js";
import { beltZ } from "./motion.js";
import { crane } from "./crane.js";
import { makeCamera, targeting, type Target } from "./camera.js";

export function createFactory(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext,
  image: HTMLImageElement,
) {
  const renderer = new T.WebGLRenderer({ canvas, context: gl, antialias: true });
  renderer.setClearColor(0x070809);
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  const scene = new T.Scene();
  const pmrem = new T.PMREMGenerator(renderer);
  const env = new RoomEnvironment();
  scene.environment = pmrem.fromScene(env, 0.04).texture;
  scene.environmentIntensity = 0.14;
  env.dispose();
  pmrem.dispose();

  const sky = new T.Texture(image);
  sky.colorSpace = T.SRGBColorSpace;
  sky.needsUpdate = true;
  const back = new T.Mesh(
    new T.PlaneGeometry(97, (97 * 749) / 2098),
    new T.MeshBasicMaterial({ map: sky, toneMapped: false }),
  );
  back.position.set(0, 3.67, -11);
  scene.add(back);
  const sun = new T.DirectionalLight(0xffdeb3, 0.98);
  sun.position.set(-5, 15, 4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, {
    left: -21,
    right: 21,
    bottom: -16,
    top: 16,
    near: 1,
    far: 45,
  });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.normalBias = 0.025;
  sun.shadow.bias = -0.0003;
  scene.add(sun, new T.HemisphereLight(0xc2dcff, 0x605040, 0.51));
  const edge = new T.DirectionalLight(0x98c0ff, 0.81);
  edge.position.set(4, 4, -8);
  scene.add(edge);
  const site = new Frame();
  scene.add(site);
  const { roof, steam, gust } = hall(site);
  const work = line(site);
  const outside = yard(site);
  const windows = office(site);
  const flock = flight(site);
  const drive = traffic(site);
  const lift = crane(site);
  site.finish();
  roof.traverse((o) => {
    o.castShadow = false;
  });
  const view = makeCamera();
  const state = dispatch();
  const field = response(view),
    rate = spring(1);
  const targets = targeting(
    view,
    work.boxes.map((b) => b.box),
    drive.trucks.map((t) => t.van),
  );
  let seconds = 0.84;
  let fast = false;
  let preview: number | undefined;
  let pointer: { u: number; v: number } | undefined;
  let sampledX: number | undefined;
  let dwell: { index: number; since: number } | undefined;
  let armed = false;
  let lastGesture = -Infinity;
  function aim(u: number, v: number, mode: "hover" | "grab" | "explore" = "hover") {
    const x = view.worldX(u, v, dockZ);
    // The grab tracks height in the foreground, clear of the moving belts.
    const height = Math.max(2.68, Math.min(4.66, 4.66 - 14 * (v - 0.426)));
    state.steer(x, height);
    if (mode === "grab") {
      armed = false;
      if (!state.job) preview = targets.nearest(view.worldX(u, v, beltZ), state.available);
    } else armed = mode === "hover" && !state.job && u > 0.01 && u < 0.99;
    pointer = { u, v };
    lastGesture = seconds;
  }
  function leave() {
    state.leave();
    armed = false;
    pointer = undefined;
    sampledX = undefined;
    dwell = undefined;
  }
  function hover(dt: number) {
    if (!pointer) return;
    const { u, v } = pointer;
    const x = view.worldX(u, v, -6);
    if (sampledX !== undefined && v < 0.49) gust(x, x - sampledX);
    sampledX = x;
    if (dt === 0 || !armed || state.job || seconds - lastGesture > 1.2) {
      dwell = undefined;
      return;
    }
    const i = targets.nearest(view.worldX(u, v, beltZ), state.available);
    if (i === undefined) {
      dwell = undefined;
      return;
    }
    const p = work.boxes[i]!.box.position;
    const top = view.project(p.x, p.y + 0.47, p.z);
    if (Math.abs(view.worldX(u, v, p.z) - p.x) > 0.96 || Math.abs(top.v - v) > 0.031) {
      dwell = undefined;
      return;
    }
    if (dwell?.index !== i) dwell = { index: i, since: seconds };
    if (seconds - dwell.since > 0.34) choose({ kind: "carton", index: i });
  }
  function choose(target: Target) {
    const selected = preview;
    preview = undefined;
    armed = false;
    dwell = undefined;
    if (!target) return;
    switch (target.kind) {
      case "carton":
        state.select(target.index);
        break;
      case "truck":
        drive.trucks[target.index]!.toggle();
        break;
      case "arms":
        fast = !fast;
        break;
      case "crane": {
        const index = selected ?? targets.nearest(state.pose.x, state.available);
        if (index !== undefined) state.select(index);
        break;
      }
    }
  }
  return {
    state,
    aim,
    leave,
    choose,
    get active() {
      return !!state.job || seconds - lastGesture < 2.2;
    },
    hit(u: number, v: number) {
      return targets.hit(u, v, state.pose.x, state.available);
    },
    cancel() {
      preview = undefined;
    },

    resize(width: number, height: number) {
      renderer.setPixelRatio(Math.min(devicePixelRatio, 2, 2560 / width));
      renderer.setSize(width, height, false);
      view.resize(width, height);
    },
    draw(dt: number) {
      seconds += dt;
      if (pointer && preview === undefined && seconds - lastGesture > 4) leave();
      field.update(dt, pointer, preview === undefined && !state.job ? drive.turn : 0);
      hover(dt);
      const workRate = rate.step(1 + 1.28 * field.near(0, 2.4, -2, 0.44, 0.14), dt, 8);
      state.step(dt, preview !== undefined ? 0 : fast ? 2.2 : workRate);
      outside(field, dt, seconds);
      windows(field, dt);
      flock(field, dt, drive.turn);
      steam(seconds, dt, field);
      work.update(state, preview);
      drive.update(field, dt, state, view, pointer);
      lift(state);
      renderer.render(scene, view.camera);
    },
  };
}
