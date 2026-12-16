import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityHarnessDriver } from "./driver.js";
import { prepareAntigravityLaunch } from "./environment.js";
import { antigravityTarget, antigravityUnavailableReason } from "./release.js";
import { antigravityUpdateIntervalMs, prepareAntigravityRuntime } from "./runtime.js";

const roots: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 250 })),
  );
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-"));
  roots.push(root);
  return root;
}

const target = antigravityTarget();
const releaseFile =
  process.arch === "arm64"
    ? "windows-arm/cli_windows_arm64.exe"
    : "windows-x64/cli_windows_x64.exe";

function channel() {
  const files = new Map<string, Buffer>();
  let manifest: unknown;
  return {
    publish(version: string, body: Buffer, build: string) {
      const url = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-${build}/${releaseFile}`;
      files.set(url, body);
      manifest = { sha512: createHash("sha512").update(body).digest("hex"), url, version };
    },
    request: vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith(`/manifests/${target}.json`)) return new Response(JSON.stringify(manifest));
      const body = files.get(url);
      return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
    }),
  };
}

describe("Antigravity on Windows", () => {
  it("runs Google's Windows build for this computer's architecture", async () => {
    expect(antigravityUnavailableReason()).toBeUndefined();
    expect(target).toBe(process.arch === "arm64" ? "windows_arm64" : "windows_amd64");
    const root = await temporaryRoot();
    const driver = new AntigravityHarnessDriver({
      nodeExecutable: process.execPath,
      runtimeCacheDirectory: join(root, "cache"),
    });
    expect(driver.preparationKey()).toMatch(new RegExp(`^antigravity:${target}:\\d+$`, "u"));
    await expect(driver.tryPrepareFast()).resolves.toBe(false);
  });

  it("keeps a retired agy.exe that is still running, then removes it once it exits", async () => {
    const root = await temporaryRoot();
    const cacheDirectory = join(root, "cache");
    const releases = join(cacheDirectory, "antigravity", target!, "releases");
    // A release an earlier Runner published and retired long ago, still running.
    const running = join(releases, "1.5.20-deadbeef");
    await mkdir(running, { recursive: true });
    await copyFile(process.execPath, join(running, "agy.exe"));
    const child = spawn(join(running, "agy.exe"), ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    children.push(child);
    await once(child, "spawn");
    await writeFile(
      join(cacheDirectory, "antigravity", target!, "current.json"),
      JSON.stringify({
        checkedAt: 0,
        directory: "1.5.21-cafef00d",
        retired: [{ at: 0, directory: "1.5.20-deadbeef" }],
      }),
    );

    const google = channel();
    google.publish("1.5.31", Buffer.from("MZ first"), "1");
    const clock = { now: Date.now() };
    const options = {
      cacheDirectory,
      fetch: google.request,
      now: () => clock.now,
      signal: AbortSignal.timeout(60_000),
      target: target!,
      validate: async () => ({ authMethods: ["oauth-personal"], protocolVersion: 1 as const }),
    };
    const installed = await prepareAntigravityRuntime(options);
    expect(installed.executable.endsWith("agy.exe")).toBe(true);
    const pointer = JSON.parse(
      await readFile(join(cacheDirectory, "antigravity", target!, "current.json"), "utf8"),
    ) as { retired: { directory: string }[] };
    expect(pointer.retired.map((release) => release.directory)).toContain("1.5.20-deadbeef");
    expect(await readdir(running)).toEqual(["agy.exe"]);

    child.kill();
    await once(child, "exit");
    google.publish("1.5.32", Buffer.from("MZ second"), "2");
    clock.now += antigravityUpdateIntervalMs;
    const updated = await prepareAntigravityRuntime(options);
    expect(updated.version).toBe("1.5.32");
    await expect(readdir(running)).rejects.toMatchObject({ code: "ENOENT" });
    // The release this process handed out stays for its lifetime.
    expect(await readFile(installed.executable, "utf8")).toBe("MZ first");
  }, 90_000);

  it("gives the CLI one isolated USERPROFILE and AppData however the inherited names are cased", async () => {
    const root = await temporaryRoot();
    const launch = await prepareAntigravityLaunch({
      authMethod: "oauth-personal",
      baseEnvironment: {
        ...process.env,
        AppData: "C:\\Users\\person\\AppData\\Roaming",
        UserProfile: "C:\\Users\\person",
      } as Record<string, string>,
      config: { gcpLocation: "", gcpProject: "" },
      isolateHome: true,
      nodeExecutable: process.execPath,
      providerState: {
        continuationKey: "profile-1",
        kind: "isolated",
        privateStateRoot: root,
        providerHomeDirectory: join(root, "profile"),
        store: { directory: join(root, "profile"), id: "profile-1" },
      },
      runtime: { executable: join(root, "agy.exe") },
    });
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "-e",
        "const e=process.env;const n=(k)=>Object.keys(e).filter((x)=>x.toUpperCase()===k).length;" +
          "console.log(JSON.stringify({appData:e.APPDATA,home:e.USERPROFILE,count:n('USERPROFILE')+n('APPDATA')}))",
      ],
      { env: launch.environment },
    );
    const strippedHome = join(root, "antigravity-stripped-home");
    expect(JSON.parse(stdout)).toEqual({
      appData: join(strippedHome, "AppData", "Roaming"),
      count: 2,
      home: strippedHome,
    });
    expect(launch.environment.BROWSER).toContain(process.execPath.replaceAll("\\", "/"));
    expect(launch.environment.BROWSER?.split(" '-e' ")[0]).not.toContain("\\");
  });
});
