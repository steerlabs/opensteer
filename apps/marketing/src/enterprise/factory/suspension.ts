// Metres from the ground to the carriage pivot, less the height of the grab.
export const cableTop = 5.41;
export const homeHeight = 5.12;
export const reachLimit = 11.94;
const clamp = (value: number, limit: number) => Math.min(limit, Math.max(-limit, value));

export function suspension(startX = 0) {
  let x = startX,
    velocity = 0,
    angle = 0,
    angularSpeed = 0;
  let length = cableTop - homeHeight;
  let goalX = 0,
    goalLength = length;
  function aim(at: number, height: number) {
    goalX = clamp(at, reachLimit);
    goalLength = cableTop - Math.max(2.24, Math.min(homeHeight, height));
  }
  function step(dt: number, loaded: boolean) {
    if (dt <= 0) return;
    // Small substeps keep a fast pointer reversal stable on slower screens.
    const count = Math.ceil(dt * 180);
    const h = dt / count;
    for (let i = 0; i < count; i++) {
      const drive = loaded ? 9 : 12;
      const acceleration = clamp(
        drive * drive * (goalX - x) - 1.85 * drive * velocity,
        loaded ? 38 : 58,
      );
      const previous = velocity;
      velocity = clamp(velocity + h * acceleration, loaded ? 13 : 17);
      x += velocity * h;
      if (Math.abs(x) > reachLimit) {
        x = clamp(x, reachLimit);
        velocity = 0;
      }
      const reel = clamp(8 * (goalLength - length), 5);
      length += reel * h;
      // Forced pendulum: gravity, trolley acceleration, winch motion and
      // damping. The four parallel cables keep the suction plate horizontal.
      const pull = 9.81 * Math.sin(angle) + ((velocity - previous) / h) * Math.cos(angle);
      const damping = Math.max(1.6, (2 * reel) / length + 2.5 / Math.sqrt(length) + 1.4);
      const restraint = Math.max(0, Math.abs(angle) - 0.47) * Math.sign(angle) * 155;
      angularSpeed -= h * ((pull + restraint) / length + damping * angularSpeed);
      angle += angularSpeed * h;
      if (Math.abs(angle) > 0.91) {
        angle = clamp(angle, 0.91);
        angularSpeed *= -0.09;
      }
    }
  }
  return {
    aim,
    step,
    get pose() {
      return { x, y: cableTop - length, angle };
    },
    get parked() {
      return (
        Math.abs(x) < 0.025 &&
        Math.abs(velocity) < 0.15 &&
        Math.abs(angle) < 0.065 &&
        Math.abs(length - (cableTop - homeHeight)) < 0.03
      );
    },
  };
}
