// Metres on the ground. The rear axle follows the path. The front axle
// steers onto the arc and the cab swings outside it, including its lights.
export const doorXs = [19.4, 25.1, 30.8, 36.5, 42.2];
export const heading = 1.23;
export const doorZ = -10.43;
export const lane = 7.83;
const dx = Math.cos(heading),
  dz = Math.sin(heading);
const lead = 2.25;
const releaseSpeed = 6.35;
const accelerationTime = 1.27;
const rollIn = 7.95;

export function route(x: number, scale: number) {
  const axle = 2.88 * scale;
  const distance = 5.5 * scale + 0.56;
  const x0 = x + (distance - axle) * dx;
  const z0 = doorZ + (distance - axle) * dz;
  const radius = (lane - z0 - lead * dz) / (1 + dx);
  const turnEnd = lead + radius * (Math.PI - heading);
  const exitX = x0 + lead * dx - radius * dz;
  function pose(s: number) {
    const arc = Math.min(turnEnd - lead, Math.max(0, s - lead));
    const a = heading + arc / radius;
    const rearX =
      x0 + Math.min(s, lead) * dx + radius * (Math.sin(a) - dz) - Math.max(0, s - turnEnd);
    const rearZ = z0 + Math.min(s, lead) * dz + radius * (dx - Math.cos(a));
    const steering = Math.min(
      1,
      Math.max(0, (s - lead + 0.8) / 0.8),
      Math.max(0, (turnEnd + 0.8 - s) / 0.8),
    );
    return {
      x: rearX + axle * Math.cos(a),
      z: rearZ + axle * Math.sin(a),
      angle: a,
      steer: steering * Math.atan((6.5 * scale) / radius),
      distance: s,
      scale,
    };
  }
  return { pose, turnEnd, exitX };
}

export type TruckPose = ReturnType<ReturnType<typeof route>["pose"]>;

// Accelerate, hold a safe turning speed, then pick up speed in the straight.
function travel(t: number) {
  if (t < accelerationTime) return (releaseSpeed * t * t) / (2 * accelerationTime);
  const onRoad = Math.max(0, t - 4.45);
  const ramp = Math.min(1.35, onRoad);
  return releaseSpeed * (t - accelerationTime / 2) + 1.85 * ramp * (onRoad - ramp / 2);
}

function slot(x: number, index: number) {
  const trucks = [route(x, 0.66 - index * 0.017), route(x, 0.574 + index * 0.016)];
  return { x, trucks, parked: 0, leaving: -1, elapsed: Infinity, ready: true, queued: false };
}

// The next shift rolls forward through the open door. Trucks are recycled
// only beyond the edge of the view, never reversed along their exit path.
export function fleet() {
  const bays = doorXs.map(slot);
  const queue: number[] = [];
  let recent: ReturnType<typeof slot> | undefined;
  function request(i: number) {
    const bay = bays[i];
    if (!bay || bay.queued || bay.parked < 0 || bay.leaving >= 0) return;
    bay.queued = true;
    queue.push(i);
  }
  function step(dt: number) {
    const index = queue[0];
    if (index !== undefined) {
      const bay = bays[index]!;
      // A truck to the left has a shorter route to the merge.
      const gap = recent ? 2.15 + Math.max(0, recent.x - bay.x) / releaseSpeed : 0;
      if (!recent || recent.elapsed >= gap) {
        queue.shift();
        bay.queued = false;
        bay.elapsed = 0;
        bay.leaving = bay.parked;
        bay.parked = -1;
        recent = bay;
      }
    }
    for (const bay of bays) {
      bay.elapsed += dt;
      if (bay.leaving < 0) continue;
      if (bay.elapsed >= 7.4) bay.parked = 1 - bay.leaving;
      const r = bay.trucks[bay.leaving]!;
      if (travel(bay.elapsed) > r.turnEnd + r.exitX + 47) bay.leaving = -1;
    }
  }
  function pose(index: number, vehicle: number) {
    const bay = bays[index]!;
    const r = bay.trucks[vehicle]!;
    if (bay.parked === vehicle) return r.pose(0);
    if (bay.leaving === vehicle) return r.pose(travel(bay.elapsed));
    if (bay.elapsed < 4.2 || bay.elapsed >= 7.4) return;
    const t = (bay.elapsed - 4.2) / 3.2;
    return r.pose(-rollIn * (1 - t * t * (3 - 2 * t)));
  }
  // Trigger the closest bay once per visit. A parked pointer cannot
  // dispatch the next vehicle when it comes out of the building.
  function visit(proximity: (p: TruckPose) => number) {
    let peak = 0.36,
      closest = -1;
    bays.forEach((bay, i) => {
      const strength = proximity(bay.trucks[Math.max(0, bay.parked)]!.pose(0));
      if (strength < 0.12) bay.ready = true;
      if (strength > peak) {
        closest = i;
        peak = strength;
      }
    });
    const bay = bays[closest];
    if (bay?.ready) {
      bay.ready = false;
      request(closest);
    }
  }
  return { bays, request, step, visit, pose };
}

// A small autonomous pallet cart steers around the end of the aisle.
export function turnaround(s: number) {
  const end = 11.46,
    radius = 1.02;
  const length = end + 44;
  const angle = Math.max(0, Math.min(Math.PI, (s - length) / radius));
  return {
    x:
      end +
      Math.min(0, s - length) +
      radius * Math.sin(angle) -
      Math.max(0, s - length - radius * Math.PI),
    z: 4.5 + radius * Math.cos(angle),
    angle,
  };
}
