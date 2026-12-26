import { describe, expect, it } from "vitest";
import { TimeLeft } from "./time-left.js";

const GB = 1_000_000_000;

/** Looks once a second for `seconds`, with `bytesPerSecond` confirmed in parts of `part` bytes. */
function run(
  bytesPerSecond: number,
  options: { readonly part?: number; readonly total?: number } = {},
) {
  const time = new TimeLeft();
  const total = options.total ?? 12 * GB;
  const part = options.part ?? 64_000_000;
  let [now, arrived] = [1_000_000, 0];
  let speed = bytesPerSecond;
  const said: (number | undefined)[] = [];
  return {
    said,
    speed: (next: number) => {
      speed = next;
    },
    skip: (ms: number) => {
      now += ms;
    },
    look(seconds: number) {
      let minutes: number | undefined;
      for (let i = 0; i < seconds; i += 1) {
        now += 1_000;
        arrived = Math.min(total, arrived + speed);
        minutes = time.minutes(now, {
          held: arrived === total ? total : Math.floor(arrived / part) * part,
          total,
        });
        if (said.length === 0 || said.at(-1) !== minutes) said.push(minutes);
      }
      return minutes;
    },
  };
}

describe("how long a move's files still take", () => {
  it("says nothing until a minute was measured, then a time people use", () => {
    const move = run(8_000_000);
    expect(move.look(55)).toBeUndefined();
    // 12 GB at 8 MB a second is 25 minutes.
    expect(move.look(60)).toBe(25);
  });

  it("only ever counts down while the speed holds, and never jumps to and fro", () => {
    const move = run(8_000_000);
    move.look(24 * 60);
    const times = move.said.filter((minutes) => minutes !== undefined);
    expect(times).toEqual([25, 20, 15, 10, 8, 6, 5, 4, 3, 2, 1]);
  });

  it("says nothing on a stall, and measures anew after it", () => {
    const move = run(8_000_000);
    expect(move.look(180)).toBeDefined();
    move.speed(0);
    expect(move.look(50)).toBeDefined();
    expect(move.look(60)).toBeUndefined();
    move.speed(2_000_000);
    expect(move.look(60)).toBeUndefined();
    // Four times slower than before: the speed before the stall counts for nothing.
    expect(move.look(120)).toBeGreaterThanOrEqual(60);
  });

  it("waits for a slow line's parts instead of calling each gap a stall", () => {
    // 64 MB at 0.7 MB a second: a part every 91 seconds.
    const move = run(700_000, { total: 2 * GB });
    move.look(8 * 60);
    move.said.length = 0;
    move.look(5 * 60);
    expect(move.said).not.toContain(undefined);
  });

  it("doesn't lose the time when a file goes away: a little less is there, not a new copy", () => {
    const time = new TimeLeft();
    const total = 6 * GB;
    let minutes: number | undefined;
    for (let i = 1; i <= 120; i += 1)
      minutes = time.minutes(i * 1_000, { held: i * 8_000_000 - (i > 100 ? 40_000 : 0), total });
    expect(minutes).toBeDefined();
    expect(time.minutes(121_000, { held: 120 * 8_000_000 - 90_000, total })).toBe(minutes);
  });

  it("never says a time without an end after a large file went away", () => {
    const time = new TimeLeft();
    const total = 6 * GB;
    // A minute of files, most of which go away again; then little by little for minutes.
    const held = (second: number) =>
      second <= 60 ? second * 10_000_000 : 50_000_000 + (second - 60) * 100_000;
    const said = new Set<number | undefined>();
    for (let second = 2; second <= 900; second += 1) {
      const minutes = time.minutes(second * 1_000, { held: held(second), total });
      if (second > 60) said.add(minutes);
    }
    // At 0.1 MB a second it takes hours.
    for (const minutes of said) if (minutes !== undefined) expect(minutes).toBeGreaterThan(60);
    expect(
      [...said].every((minutes) => minutes === undefined || Number.isSafeInteger(minutes)),
    ).toBe(true);
  });

  it("says nothing after this computer slept until it was measured again", () => {
    const move = run(8_000_000);
    expect(move.look(180)).toBeDefined();
    move.skip(20 * 60_000);
    expect(move.look(30)).toBeUndefined();
    expect(move.look(90)).toBeDefined();
  });

  it("keeps its last word while the last changes are looked for, but not for long", () => {
    const move = run(8_000_000, { total: 1_600_000_000 });
    expect(move.look(190)).toBe(1);
    expect(move.look(40)).toBe(1);
    expect(move.look(40)).toBeUndefined();
  });

  it("says a last minute once: small changes that still arrive bring none back", () => {
    const time = new TimeLeft();
    const total = 1_600_000_000;
    const said: (number | undefined)[] = [];
    let held = 0;
    for (let i = 1; i <= 500; i += 1) {
      // From the 201st second on only a few files that changed meanwhile, now and then.
      if (i <= 200) held = i * 8_000_000;
      else if (i % 45 === 0) held += i % 2 ? -30_000 : 20_000;
      const minutes = time.minutes(i * 1_000, { held, total });
      if (said.at(-1) !== minutes || said.length === 0) said.push(minutes);
    }
    expect(said).toEqual([undefined, 2, 1, undefined]);
  });

  it("says nothing where the other side can't say, or it started over", () => {
    const time = new TimeLeft();
    expect(time.minutes(1_000, null)).toBeUndefined();
    const move = new TimeLeft();
    for (let i = 1; i <= 120; i += 1) move.minutes(i * 1_000, { held: i * 1_000_000, total: GB });
    expect(move.minutes(121_000, { held: 121_000_000, total: GB })).toBeDefined();
    expect(move.minutes(122_000, { held: 0, total: GB })).toBeUndefined();
  });

  it("speaks in hours when it takes hours", () => {
    const move = run(8_000_000, { total: 60 * GB });
    expect(move.look(180)).toBe(120);
  });
});
