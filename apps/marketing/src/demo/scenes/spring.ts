// Closed-form damped oscillator. Changing the target keeps the current velocity,
// even when someone switches tabs halfway through the movement.
export class Spring {
  position = 0;
  velocity = 0;

  step(target: number, seconds: number, frequency: number, damping = 0.8): number {
    const offset = this.position - target;
    if (seconds === Infinity || (Math.abs(offset) < 0.0001 && Math.abs(this.velocity) < 0.001)) {
      this.velocity = 0;
      this.position = target;
      return target;
    }
    const decay = damping * frequency;
    const rate = Math.sqrt(frequency * frequency - decay * decay);
    const envelope = Math.exp(-decay * seconds);
    const cos = envelope * Math.cos(rate * seconds);
    const sin = (envelope * Math.sin(rate * seconds)) / rate;
    this.position = target + offset * cos + (this.velocity + decay * offset) * sin;
    this.velocity =
      this.velocity * cos - (decay * this.velocity + frequency * frequency * offset) * sin;
    return this.position;
  }
}
