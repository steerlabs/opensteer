import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PhoneRuntimes } from "./phone-runtimes.js";

let directory: string;
const file = () => join(directory, "phone-runtime-versions.json");
const minute = 60_000;
const start = Date.parse("2026-12-01T10:00:00.000Z");
const at = (ms: number) => new Date(start + ms).toISOString();

beforeEach(async () => {
  directory = join(await mkdtemp(join(tmpdir(), "phone-runtimes-")), "ui-builds");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await chmod(directory, 0o700).catch(() => undefined);
  await rm(join(directory, ".."), { recursive: true, force: true });
});

function clocked() {
  let now = start;
  const runtimes = new PhoneRuntimes(directory, () => new Date(now));
  return { runtimes, advance: (ms: number) => (now += ms) };
}

it("reads a corrupt file as no phone yet, and the next phone rewrites it", async () => {
  await mkdir(directory, { recursive: true });
  await writeFile(file(), "{not json");
  const { runtimes } = clocked();
  expect(await runtimes.read()).toEqual({});
  runtimes.saw("ios", "ios-a");
  expect(await runtimes.read()).toEqual({ ios: [{ runtimeVersion: "ios-a", seenAt: at(0) }] });
  expect(JSON.parse(await readFile(file(), "utf8"))).toEqual(await runtimes.read());
});

it("reads a file it could not read again next time", async () => {
  // Not a file at all: the read fails, which is not remembered.
  await mkdir(file(), { recursive: true });
  const { runtimes } = clocked();
  expect(await runtimes.read()).toEqual({});
  await rm(file(), { recursive: true });
  const stored = { android: [{ runtimeVersion: "android-a", seenAt: at(0) }] };
  await writeFile(file(), JSON.stringify(stored));
  expect(await runtimes.read()).toEqual(stored);
});

it("remembers only what reached the file", async () => {
  const { runtimes, advance } = clocked();
  runtimes.saw("ios", "ios-a");
  await runtimes.read();
  await chmod(directory, 0o500);
  advance(minute);
  runtimes.saw("android", "android-a");
  expect(await runtimes.read()).toEqual({ ios: [{ runtimeVersion: "ios-a", seenAt: at(0) }] });
  expect(console.warn).toHaveBeenCalledOnce();
});

it("keeps every phone's runtime, most recently seen first, writing a known one at most daily", async () => {
  const { runtimes, advance } = clocked();
  runtimes.saw("ios", "ios-a");
  advance(minute);
  runtimes.saw("ios", "ios-b");
  advance(minute);
  runtimes.saw("android", "android-a");
  const both = {
    ios: [
      { runtimeVersion: "ios-b", seenAt: at(minute) },
      { runtimeVersion: "ios-a", seenAt: at(0) },
    ],
    android: [{ runtimeVersion: "android-a", seenAt: at(2 * minute) }],
  };
  expect(await runtimes.read()).toEqual(both);
  const written = await readFile(file(), "utf8");

  // The phone seen last checks in again within the day: nothing to write.
  advance(minute);
  runtimes.saw("ios", "ios-b");
  expect(await runtimes.read()).toEqual(both);
  expect(await readFile(file(), "utf8")).toBe(written);

  // The other phone checks in within the day: it is the one seen last now.
  advance(minute);
  runtimes.saw("ios", "ios-a");
  const reordered = [
    { runtimeVersion: "ios-a", seenAt: at(4 * minute) },
    { runtimeVersion: "ios-b", seenAt: at(minute) },
  ];
  expect((await runtimes.read()).ios).toEqual(reordered);
  expect(JSON.parse(await readFile(file(), "utf8")).ios).toEqual(reordered);

  // A day later the first is written again.
  advance(24 * 60 * minute);
  runtimes.saw("ios", "ios-a");
  expect((await runtimes.read()).ios).toEqual([
    { runtimeVersion: "ios-a", seenAt: at(24 * 60 * minute + 4 * minute) },
    { runtimeVersion: "ios-b", seenAt: at(minute) },
  ]);
});

it("forgets the least recently seen runtime past eight on a platform", async () => {
  const { runtimes, advance } = clocked();
  for (let n = 0; n < 9; n += 1) {
    runtimes.saw("android", `android-${n}`);
    advance(minute);
  }
  const android = (await runtimes.read()).android ?? [];
  expect(android.map((entry) => entry.runtimeVersion)).toEqual(
    [8, 7, 6, 5, 4, 3, 2, 1].map((n) => `android-${n}`),
  );
  expect(JSON.parse(await readFile(file(), "utf8")).android).toEqual(android);
});

it("says once when a phone reports a runtime the Home had not seen, after it is recorded", async () => {
  const appeared: string[] = [];
  let now = start;
  const runtimes = new PhoneRuntimes(
    directory,
    () => new Date(now),
    (platform, runtimeVersion) => appeared.push(`${platform}:${runtimeVersion}`),
  );
  runtimes.saw("ios", "ios-a");
  await runtimes.read();
  expect(appeared).toEqual(["ios:ios-a"]);
  // The same runtime again, a day later, or after another: nothing new.
  now += minute;
  runtimes.saw("ios", "ios-b");
  now += 24 * 60 * minute;
  runtimes.saw("ios", "ios-a");
  runtimes.saw("android", "ios-a");
  await runtimes.read();
  expect(appeared).toEqual(["ios:ios-a", "ios:ios-b", "android:ios-a"]);
  // One that could not be recorded is not news yet: the next report is.
  await chmod(directory, 0o500);
  runtimes.saw("ios", "ios-c");
  await runtimes.read();
  expect(appeared).toHaveLength(3);
  await chmod(directory, 0o700);
  runtimes.saw("ios", "ios-c");
  await runtimes.read();
  expect(appeared.at(-1)).toBe("ios:ios-c");
});
