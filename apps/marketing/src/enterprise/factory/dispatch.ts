import { beltY, beltZ, cartonHeight, cycle, packageAt, stagger } from "./motion.js";

import { suspension, reachLimit, homeHeight } from "./suspension.js";

// The line recycles physical meshes. A ticket identifies one pass through the hall.
export const slots = 9;
export const dockZ = 1.48,
  palletY = 0.91;

const distanceToDock = dockZ - beltZ;
const clearance = homeHeight - cartonHeight;

const lower = 0.63,
  hoist = 0.58,
  cross = 0.69,
  unload = 0.6,
  reset = 0.57;

function ease(x: number) {
  const u = Math.max(0, Math.min(x, 1));
  return u * u * (3 - 2 * u);
}

export function positionInLine(clock: number, index: number) {
  const offset = clock / cycle + index;
  return { age: (offset % slots) - 3, ticket: Math.floor(offset / slots) * slots + index };
}

// Wait for a gripper already committed to a handoff to move clear.
// During a lift the belt interlock holds all the other cartons in place.
function readyAge(age: number) {
  for (const station of [0, stagger]) {
    if (age >= station - 0.26 && age < station + 0.78) return station + 0.78;
  }
  return age;
}

export function jobFor(
  clock: number,
  index: number,
  startX: number,
  startY = homeHeight,
  startAngle = 0,
) {
  const { age, ticket } = positionInLine(clock, index);
  if (Math.abs(packageAt(age).x) > reachLimit) return;
  const ready = readyAge(age);
  const x = packageAt(ready).x;
  const wait = (ready - age) * cycle;
  const arrive = Math.max(0.52 + Math.abs(x - startX) * 0.084, wait / 1.65);
  const pickup = arrive + lower;
  const clear = pickup + hoist + cross;
  const unloadAt = clear + 0.32 + Math.abs(x) * 0.068;
  const release = unloadAt + unload;
  return {
    index,
    ticket,
    startX,
    startY,
    startAngle,
    x,
    elapsed: 0,
    stop: clock + wait,
    arrive,
    pickup,
    clear,
    unloadAt,
    release,
    done: release + reset,
  };
}
export type Job = NonNullable<ReturnType<typeof jobFor>>;

export function cranePose(job: Job) {
  const { elapsed: t, startX, x, arrive, pickup, clear, unloadAt, release } = job;
  const out = ease(t / arrive);
  const retract = 1 - ease(t / Math.min(0.5, arrive));
  const across = ease((t - pickup - hoist) / cross);
  const loaded = t >= pickup && t < release;
  const drop = ease((t - arrive) / lower) - ease((t - pickup) / hoist);
  const place = ease((t - unloadAt) / unload) - ease((t - release) / reset);
  return {
    x: startX * (1 - out) + x * (out - ease((t - clear) / (unloadAt - clear))),
    angle: job.startAngle * retract,
    y:
      homeHeight +
      (job.startY - homeHeight) * retract -
      (clearance - beltY) * drop -
      (clearance - palletY) * place,
    z: dockZ - distanceToDock * (ease((t - Math.max(0, arrive - 0.6)) / 0.6) - across),
    loaded,
  };
}

// A loaded carrier rolls east. The next empty carrier brakes into the same bay.
export function departure(t: number) {
  const duration = 1.35,
    speed = 5.7;
  if (t <= 0) return 0;
  return t < duration ? (speed * t * t) / (2 * duration) : speed * (t - duration / 2);
}

export function dispatch() {
  let clock = 0.84,
    job: Job | undefined,
    delivered = 0;
  const releases: number[] = [];
  let now = 0;
  const removed = new Set<number>();
  let queued: number | undefined;
  let rig = suspension(),
    guiding = false;
  let input: { x: number; y: number } | undefined;
  let lastMotion = -Infinity;
  function steer(x: number, y: number) {
    input = { x, y };
    lastMotion = now;
  }
  function follow(dt: number) {
    if (input && (!guiding || now - lastMotion < 0.8))
      rig.aim(input.x, guiding ? Math.max(3.28, input.y) : input.y);
    else rig.aim(0, homeHeight);
    rig.step(dt, guiding);
  }
  function available(index: number) {
    const { age, ticket } = positionInLine(clock, index);
    const advance = job ? Math.max(0, job.stop - clock) / cycle : 0;
    return (
      !removed.has(ticket) &&
      Math.abs(packageAt(age).x) <= reachLimit &&
      packageAt(age + advance).x <= reachLimit
    );
  }
  function select(index: number) {
    if (!available(index)) return;
    if (job) {
      if (positionInLine(clock, index).ticket !== job.ticket)
        queued = queued === index ? undefined : index;
      return;
    }
    const { x, y, angle } = rig.pose;
    job = jobFor(clock, index, x, y, angle);
  }
  function step(dt: number, speed = 1) {
    now += dt;
    if (!job) {
      clock += dt * speed;
      follow(dt);
    } else {
      const previous = job.elapsed;
      job.elapsed += dt;
      // Let a moving pointer take the weight only once the carton is
      // clear of the robots. Return to the bay before lowering the load.
      if (
        !guiding &&
        job.elapsed >= job.clear &&
        job.elapsed < job.unloadAt &&
        input &&
        now - lastMotion < 0.55
      ) {
        rig = suspension(cranePose(job).x);
        guiding = true;
      }
      if (guiding) {
        follow(dt);
        job.elapsed = job.clear;
        if ((!input || now - lastMotion >= 0.8) && rig.parked) {
          guiding = false;
          job.elapsed = job.unloadAt;
        }
      }
      if (job.elapsed < job.clear) clock = Math.min(job.stop, clock + dt * 1.65);
      else if (queued === undefined) clock += dt * speed;
      if (job.elapsed >= job.pickup) removed.add(job.ticket);
      if (job.elapsed >= job.release && previous < job.release) {
        delivered++;
        releases.unshift(now - (job.elapsed - job.release));
        releases.length = Math.min(3, releases.length);
      }
      if (job.elapsed >= job.done) {
        job = undefined;
        rig = suspension();
        const next = queued;
        queued = undefined;
        if (next !== undefined) select(next);
      }
    }
    for (const ticket of removed) {
      if (positionInLine(clock, ticket % slots).ticket !== ticket) removed.delete(ticket);
    }
  }
  return {
    step,
    select,
    available,
    removed,
    sinceRelease(i: number) {
      return now - (releases[i] ?? -Infinity);
    },
    steer,
    leave() {
      input = undefined;
    },
    get clock() {
      return clock;
    },
    get job() {
      return job;
    },
    get queued() {
      return queued;
    },
    get delivered() {
      return delivered;
    },
    get pose() {
      return job && !guiding ? cranePose(job) : { ...rig.pose, z: dockZ, loaded: guiding };
    },
  };
}
export type Dispatch = ReturnType<typeof dispatch>;
