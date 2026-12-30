import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { initializeNativePreferences } from "./native-profile-storage.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readlink: vi.fn(actual.readlink) };
});

const names = ["SingletonCookie", "SingletonLock", "SingletonSocket"];
let root: string;
let directory: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "native-profile-storage-"));
  directory = path.join(root, "native");
  await initializeNativePreferences(directory);
  await writeFile(path.join(root, "socket"), "not Chromium's to lose");
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function leave(owner: string) {
  await symlink("1234567890", path.join(directory, "SingletonCookie"));
  await symlink(owner, path.join(directory, "SingletonLock"));
  await symlink(path.join(root, "socket"), path.join(directory, "SingletonSocket"));
}
const left = async () =>
  (await readdir(directory)).filter((name) => name.startsWith("Singleton")).sort();

/** A process that says it has this profile open, as a browser does. */
function browserWithProfile(): number {
  const browser = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)", "--", `--user-data-dir=${directory}`],
    { stdio: "ignore" },
  );
  onTestFinished(async () => {
    const exited = once(browser, "exit");
    browser.kill("SIGKILL");
    await exited;
  });
  return browser.pid!;
}

describe.runIf(process.platform === "linux")("a lock its browser left", () => {
  it("clears it after another container's browser, and follows none of its links", async () => {
    await leave("f7f418cc2abc-4194999");
    await initializeNativePreferences(directory);
    expect(await left()).toEqual([]);
    expect((await lstat(path.join(root, "socket"))).isFile()).toBe(true);
  });

  it("clears links that are left without a lock, or with none that is a link", async () => {
    await symlink("1234567890", path.join(directory, "SingletonCookie"));
    await initializeNativePreferences(directory);
    expect(await left()).toEqual([]);
    await writeFile(path.join(directory, "SingletonLock"), "");
    await initializeNativePreferences(directory);
    expect(await left()).toEqual([]);
  });

  it("clears it once its process number is another program's", async () => {
    await leave(`${hostname()}-${process.pid}`);
    await initializeNativePreferences(directory);
    expect(await left()).toEqual([]);
  });

  it.each([
    ["this computer's name", () => hostname()],
    ["the name it had before", () => "f7f418cc2abc"],
  ])("refuses a profile that a running browser still has open, under %s", async (_, name) => {
    const sessions = path.join(directory, "Default", "Sessions");
    await mkdir(sessions);
    const session = path.join(sessions, "Session_1");
    await writeFile(session, "the running browser's");
    await leave(`${name()}-${browserWithProfile()}`);
    await expect(initializeNativePreferences(directory)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await left()).toEqual(names);
    expect((await lstat(session)).isFile()).toBe(true);
  });

  it.each([
    ["a path", (pid: number) => `${hostname()}-1/../${pid}`],
    ["a number with a zero before it", (pid: number) => `${hostname()}-0${pid}`],
    ["no computer", (pid: number) => `-${pid}`],
  ])("asks no process for a lock that names %s", async (_, owner) => {
    await leave(owner(browserWithProfile()));
    await initializeNativePreferences(directory);
    expect(await left()).toEqual([]);
  });

  it("goes no further when the lock can't be read", async () => {
    await leave("f7f418cc2abc-4194999");
    vi.mocked(readlink).mockRejectedValueOnce(Object.assign(new Error("I/O"), { code: "EIO" }));
    await expect(initializeNativePreferences(directory)).rejects.toMatchObject({ code: "EIO" });
    expect(await left()).toEqual(names);
  });
});

it("leaves every link to Chromium on a Mac", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  onTestFinished(() => void Object.defineProperty(process, "platform", platform));
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  await leave("f7f418cc2abc-4194999");
  await initializeNativePreferences(directory);
  expect(await left()).toEqual(names);
});
