import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareRevisionVersions,
  EngineInstallationResolver,
  parseBrewLatestVersion,
  parseNpmLatestVersion,
  type InstalledEngineUpdateFacts,
} from "./engine-installation.js";

const roots: string[] = [];
const codex: InstalledEngineUpdateFacts = {
  executableName: "Codex",
  homebrew: { cask: "codex" },
  minimumVersion: "0.156.0",
  native: { realPathIncludes: ["/.codex/packages/standalone/"], updateArgs: ["update"] },
  packageName: "@openai/codex",
  version: { args: ["--version"], pattern: /codex-cli\s+(\d+\.\d+\.\d+)/ },
};

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("EngineInstallationResolver", () => {
  it.each(["claude", "codex"] as const)(
    "updates PCC %s in the owner home, including subsequent updates",
    async (command) => {
      const { root, PATH } = await installedCodex("unrelated/tool", ["npm"]);
      const packageName = command === "claude" ? "@anthropic-ai/claude-code" : "@openai/codex";
      const facts = { ...codex, pccCommand: command, packageName };
      const resolver = new EngineInstallationResolver({
        environment: { PATH, HOME: root },
        platform: "linux",
        run: async (_cmd, args) =>
          result(
            args[0] === "--version" ? "codex-cli 0.162.0" : args[0] === "view" ? '"0.177.4"' : "",
          ),
      });
      const prefix = join(root, ".local");
      for (const file of [
        "/opt/opensteer-runner/bin/" + command,
        "/opt/opensteer-pcc-runners/" + "a".repeat(64) + "/bin/" + command,
        join(prefix, "lib/node_modules", packageName, "bin", command),
      ]) {
        const installed = await resolver.resolve(file, facts, "ambient");
        expect(installed.plan?.args).toEqual([
          "install",
          "--global",
          packageName + "@0.177.4",
          "--prefix",
          prefix,
        ]);
        expect(installed.descriptor.update).toBe("available");
      }
      expect(
        (await resolver.resolve("/opt/unrelated/bin/" + command, facts, "ambient")).plan,
      ).toBeUndefined();
      resolver.invalidate();
      expect(
        (
          await resolver.resolve(
            "/opt/opensteer-runner/bin/" + command,
            { ...codex, packageName },
            "ambient",
          )
        ).plan,
      ).toBeUndefined();
    },
  );

  it.each([
    {
      name: "native self-updater",
      path: ".codex/packages/standalone/releases/0.160.0/bin/codex",
      expected: ["update"],
      managers: ["npm"],
    },
    {
      name: "npm global",
      path: "npm-prefix/lib/node_modules/@openai/codex/bin/codex",
      expected: ["install", "--global", "@openai/codex@0.166.0"],
      managers: ["npm"],
    },
    {
      name: "pnpm global pins the fetched release",
      path: ".local/share/pnpm/global/5/node_modules/@openai/codex/bin/codex",
      expected: ["add", "--global", "@openai/codex@0.166.0"],
      managers: ["pnpm", "npm"],
    },
    {
      name: "Homebrew cask",
      path: "brew/Caskroom/codex/0.160.0/bin/codex",
      expected: ["upgrade", "--cask", "codex"],
      managers: ["brew"],
    },
    {
      name: "npm package beneath a Homebrew Node formula is npm-owned",
      path: "brew/Cellar/node/24.0.0/lib/node_modules/@openai/codex/bin/codex",
      expected: ["install", "--global", "@openai/codex@0.166.0"],
      managers: ["npm", "brew"],
      npmRoot: "brew/Cellar/node/24.0.0/lib/node_modules",
    },
    {
      name: "npm global whose root has no lib directory, as on Windows",
      path: "npm/node_modules/@openai/codex/bin/codex",
      expected: ["install", "--global", "@openai/codex@0.166.0"],
      managers: ["npm"],
      npmRoot: "npm/node_modules",
    },
    {
      name: "npm's Windows command shim beside its root",
      path: "npm/codex.cmd",
      expected: ["install", "--global", "@openai/codex@0.166.0"],
      managers: ["npm"],
      npmRoot: "npm/node_modules",
    },
  ])("detects $name", async ({ path, expected, managers, npmRoot }) => {
    const { executable, root, PATH } = await installedCodex(path, managers);
    if (npmRoot) await mkdir(join(root, npmRoot, "@openai", "codex"), { recursive: true });
    const resolver = new EngineInstallationResolver({
      environment: { PATH },
      run: async (_command, args) => {
        if (args[0] === "--version") return result("codex-cli 0.160.0");
        if (args[0] === "root") return result(join(root, npmRoot ?? "npm-prefix/lib/node_modules"));
        if (args[0] === "view") return result('"0.166.0"');
        if (args[0] === "info") return result('{"casks":[{"version":"0.166.0"}],"formulae":[]}');
        if (args[0] === "--prefix") return result(join(root, "brew"));
        return result("");
      },
    });
    const resolved = await resolver.resolve(executable, codex, "ambient");
    expect(resolved.plan?.args).toEqual(expected);
    const pinned = expected.some((arg) => arg.endsWith("@0.166.0"));
    expect(resolved.plan?.targetVersion).toBe(pinned ? "0.166.0" : undefined);
    expect(Boolean(resolved.plan?.installationKey)).toBe(pinned);
    expect(resolved.descriptor).toMatchObject({
      latestVersion: "0.166.0",
      update: "available",
      version: "0.160.0",
    });
  });

  it.each([
    {
      name: "npm latest check times out",
      path: "npm-prefix/lib/node_modules/@openai/codex/bin/codex",
      managers: ["npm"],
      latest: "view",
      failure: "timeout",
      expected: ["install", "--global", "@openai/codex@latest"],
    },
    {
      name: "npm latest check fails",
      path: "npm-prefix/lib/node_modules/@openai/codex/bin/codex",
      managers: ["npm"],
      latest: "view",
      failure: "error",
      expected: ["install", "--global", "@openai/codex@latest"],
    },
    {
      name: "Homebrew latest check fails",
      path: "brew/Caskroom/codex/0.160.0/bin/codex",
      managers: ["brew"],
      latest: "info",
      failure: "error",
      expected: ["upgrade", "--cask", "codex"],
    },
    {
      name: "native updater's latest check fails",
      path: ".codex/packages/standalone/releases/0.160.0/bin/codex",
      managers: ["npm"],
      latest: "view",
      failure: "error",
      expected: ["update"],
    },
  ] as const)(
    "keeps the update action when the $name",
    async ({ path, managers, latest, failure, expected }) => {
      const { executable, root, PATH } = await installedCodex(path, managers);
      const resolver = new EngineInstallationResolver({
        environment: { PATH },
        inspectionTimeoutMs: 20,
        run: async (_command, args, _environment, signal) => {
          if (args[0] === latest) {
            if (failure === "error") throw new Error("registry unreachable");
            return new Promise((_resolve, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
          }
          if (args[0] === "--version") return result("codex-cli 0.160.0");
          if (args[0] === "root") return result(join(root, "npm-prefix/lib/node_modules"));
          if (args[0] === "--prefix") return result(join(root, "brew"));
          return result("");
        },
      });

      const resolved = await resolver.resolve(executable, codex, "ambient");

      expect(resolved.plan?.args).toEqual(expected);
      expect(resolved.descriptor).toMatchObject({
        latestVersion: null,
        update: "unknown",
        version: "0.160.0",
      });
    },
  );

  it("leaves mise ownership manual instead of inventing a command", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-installation-"));
    roots.push(root);
    const executable = join(root, "mise", "installs", "codex", "0.160.0", "bin", "codex");
    await mkdir(join(executable, ".."), { recursive: true });
    await writeFile(executable, "binary");
    const resolver = new EngineInstallationResolver({
      environment: { PATH: "" },
      run: async () => result("codex-cli 0.160.0"),
    });
    const resolved = await resolver.resolve(executable, codex, "ambient");
    expect(resolved.plan).toBeUndefined();
    expect(resolved.descriptor).toMatchObject({
      detail: "Update this engine with mise.",
      update: "manual",
    });
  });

  it("recognizes a bounded Muse launcher from pure data and reads its channel manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-installation-"));
    roots.push(root);
    const executable = join(root, "muse");
    await writeFile(executable, "muse-code/launcher- MUSE_SYNC_UPDATE");
    const resolver = new EngineInstallationResolver({
      environment: { MUSE_CHANNEL: "canary", PATH: "" },
      fetchJson: async (url) => ({
        version: url.endsWith("muse-canary") ? "1.2.3-R4" : "1.2.3-R3",
      }),
      run: async () => result("1.2.3-R3"),
    });
    const resolved = await resolver.resolve(
      executable,
      {
        comparison: "revision",
        executableName: "Muse",
        latest: {
          channelEnvironment: "MUSE_CHANNEL",
          channels: { canary: "muse-canary", stable: "muse-stable" },
          defaultChannel: "stable",
          kind: "channel-manifest",
          url: "https://example.test/{channel}",
          versionField: "version",
        },
        minimumVersion: "1.0.0",
        native: {
          launcherFile: {
            contains: ["muse-code/launcher-", "MUSE_SYNC_UPDATE"],
            maxBytes: 128 * 1_024,
          },
          updateArgs: ["--version"],
        },
        updateEnvironment: {
          MUSE_NO_AUTO_UPDATE: "0",
          MUSE_SYNC_UPDATE: "1",
          MUSE_UPDATE_INTERVAL_SECONDS: "0",
        },
        version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+-R\d+)/ },
      },
      "all",
    );
    expect(resolved.descriptor).toMatchObject({ latestVersion: "1.2.3-R4", update: "available" });
    expect(resolved.plan).toMatchObject({ args: ["--version"] });
    expect(resolved.plan?.environment).toMatchObject({
      MUSE_CHANNEL: "canary",
      MUSE_SYNC_UPDATE: "1",
    });
  });

  it("passes only engine-update inputs to inspection and update subprocesses", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-installation-"));
    roots.push(root);
    const executable = join(root, "codex");
    await writeFile(executable, "binary");
    const environments: Readonly<Record<string, string>>[] = [];
    const resolver = new EngineInstallationResolver({
      environment: {
        HOME: root,
        HTTPS_PROXY: "https://proxy.example.test",
        MUSE_CHANNEL: "canary",
        OPENAI_API_KEY: "must-not-leak",
        PATH: "",
        UNRELATED_SESSION_TOKEN: "must-not-leak-either",
      },
      run: async (_command, _args, environment) => {
        environments.push(environment);
        return result("codex-cli 0.160.0");
      },
    });

    const resolved = await resolver.resolve(
      executable,
      {
        ...codex,
        native: { executableBasename: "codex", updateArgs: ["update"] },
        updateEnvironment: { ENGINE_UPDATE_INPUT: "allowed" },
      },
      "ambient",
    );

    expect(environments).not.toHaveLength(0);
    for (const environment of environments) {
      expect(environment).toMatchObject({
        HOME: root,
        HTTPS_PROXY: "https://proxy.example.test",
        MUSE_CHANNEL: "canary",
      });
      expect(environment).not.toHaveProperty("OPENAI_API_KEY");
      expect(environment).not.toHaveProperty("UNRELATED_SESSION_TOKEN");
    }
    expect(resolved.plan?.environment).toMatchObject({
      ENGINE_UPDATE_INPUT: "allowed",
      HOME: root,
    });
    expect(resolved.plan?.environment).not.toHaveProperty("OPENAI_API_KEY");
    expect(resolved.plan?.environment).not.toHaveProperty("UNRELATED_SESSION_TOKEN");
  });

  it("declines an installer that only offers unsupported releases", async () => {
    const { executable, PATH, root } = await installedCodex(
      "npm-prefix/lib/node_modules/@openai/codex/bin/codex",
      ["npm"],
    );
    const resolver = new EngineInstallationResolver({
      environment: { PATH },
      run: async (_command, args) => {
        if (args[0] === "--version") return result("codex-cli 0.145.0");
        if (args[0] === "root") return result(join(root, "npm-prefix/lib/node_modules"));
        if (args[0] === "view") return result('"0.150.0"');
        return result("");
      },
    });
    const resolved = await resolver.resolve(executable, codex, "ambient");
    expect(resolved.plan).toBeUndefined();
    expect(resolved.descriptor.update).toBe("manual");
    expect(resolved.descriptor.detail).toContain("0.156.0");
  });

  it("keeps the Windows baseline for update subprocesses, with one spelling per name", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-installation-"));
    roots.push(root);
    const executable = join(root, "codex");
    await writeFile(executable, "binary");
    const resolver = new EngineInstallationResolver({
      environment: {
        ComSpec: "C:\\Windows\\system32\\cmd.exe",
        NODE_OPTIONS: "--require evil.js",
        OPENAI_API_KEY: "must-not-leak",
        Path: "",
        ProgramData: "C:\\ProgramData",
        SystemRoot: "C:\\Windows",
        windir: "C:\\Windows",
      },
      platform: "win32",
      run: async () => result("codex-cli 0.160.0"),
    });
    const resolved = await resolver.resolve(
      executable,
      {
        ...codex,
        native: { executableBasename: "codex", updateArgs: ["update"] },
        updateEnvironment: { comspec: "C:\\engine\\cmd.exe" },
      },
      "ambient",
    );
    expect(resolved.plan?.environment).toEqual({
      ProgramData: "C:\\ProgramData",
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      comspec: "C:\\engine\\cmd.exe",
    });
  });

  it("cancels a hung version probe at the inspection deadline", async () => {
    let probeAborted = false;
    const resolver = new EngineInstallationResolver({
      environment: { PATH: "" },
      inspectionTimeoutMs: 20,
      run: async (_command, _args, _environment, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              probeAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    });

    await expect(resolver.resolve("/test/codex", codex, "ambient")).rejects.toBeDefined();
    expect(probeAborted).toBe(true);
  });

  it("cancels a hung latest-version fetch and keeps the installed version usable", async () => {
    let fetchAborted = false;
    const resolver = new EngineInstallationResolver({
      environment: { PATH: "" },
      fetchJson: async (_url, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              fetchAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      inspectionTimeoutMs: 20,
      run: async () => result("1.2.3-R3"),
    });
    const resolved = await resolver.resolve(
      "/test/muse",
      {
        comparison: "revision",
        executableName: "Muse",
        latest: {
          channelEnvironment: "MUSE_CHANNEL",
          channels: { stable: "muse-stable" },
          defaultChannel: "stable",
          kind: "channel-manifest",
          url: "https://example.test/{channel}",
          versionField: "version",
        },
        minimumVersion: "1.0.0",
        native: { executableBasename: "muse", updateArgs: ["--version"] },
        version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+-R\d+)/ },
      },
      "all",
    );

    expect(fetchAborted).toBe(true);
    expect(resolved.descriptor).toMatchObject({
      latestVersion: null,
      update: "unknown",
      version: "1.2.3-R3",
    });
  });

  it.each([
    {
      manager: "npm",
      path: "npm-prefix/lib/node_modules/@openai/codex/bin/codex.js",
      question: "root",
      update: ["install", "--global", "@openai/codex@latest"],
    },
    {
      manager: "brew",
      path: "brew/Caskroom/codex/0.160.0/bin/codex",
      question: "--prefix",
      update: ["upgrade", "--cask", "codex"],
    },
  ] as const)(
    "keeps the installed version when $manager is too slow to say whose it is, and asks again",
    async ({ manager, path, question, update }) => {
      const { executable, root, PATH } = await installedCodex(path, [manager]);
      let slow = true;
      const resolver = new EngineInstallationResolver({
        environment: { PATH },
        inspectionTimeoutMs: 20,
        run: async (_command, args, _environment, signal) => {
          if (args[0] === "--version") return result("codex-cli 0.160.0");
          if (args[0] === question) {
            if (slow)
              return new Promise((_resolve, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
              );
            return result(join(root, manager === "brew" ? "brew" : "npm-prefix/lib/node_modules"));
          }
          return result("");
        },
      });
      const unanswered = await resolver.resolve(executable, codex, "ambient");
      expect(unanswered).toMatchObject({
        descriptor: { update: "manual", version: "0.160.0" },
        ownerError: { name: "TimeoutError" },
      });
      expect(unanswered.plan).toBeUndefined();
      slow = false;
      const answered = await resolver.resolve(executable, codex, "ambient");
      expect(answered.ownerError).toBeUndefined();
      expect(answered.plan?.args).toEqual(update);
    },
  );

  it("returns a cached inspection without probing the executable again", async () => {
    let probes = 0;
    const resolver = new EngineInstallationResolver({
      environment: { PATH: "" },
      run: async () => {
        probes += 1;
        return result("codex-cli 0.160.0");
      },
    });

    await resolver.resolve("/test/codex", codex, "ambient");
    await resolver.resolve("/test/codex", codex, "ambient");

    expect(probes).toBe(1);
  });

  it("never invokes run or fetchJson when the caller signal is already aborted", async () => {
    const run = vi.fn(async () => result("codex-cli 0.160.0"));
    const fetchJson = vi.fn(async () => ({ version: "0.161.0" }));
    const resolver = new EngineInstallationResolver({
      environment: { PATH: "" },
      fetchJson,
      run,
    });
    const controller = new AbortController();
    controller.abort(new Error("already stopped"));

    await expect(
      resolver.resolve("/test/codex", codex, "ambient", controller.signal),
    ).rejects.toThrow("already stopped");
    await expect(
      resolver.readVersion("/test/codex", codex, controller.signal),
    ).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("rechecks an unchanged launcher after its unsupported target is upgraded, including after restart", async () => {
    const { executable } = await installedCodex("lib/codex", []);
    const versionCache = new Map<string, string>();
    let version = "0.100.0";
    const makeResolver = () =>
      new EngineInstallationResolver({
        environment: { PATH: "" },
        run: async () => result(`codex-cli ${version}`),
        versionCache,
      });
    const first = makeResolver();
    expect((await first.resolve(executable, codex, "ambient")).descriptor.version).toBe(version);
    version = "0.160.0";
    expect(await makeResolver().readVersion(executable, codex)).toBe(version);
    expect((await first.resolve(executable, codex, "ambient")).descriptor.version).toBe(version);
  });

  it("evicts persistent versionCache entries on invalidate()", async () => {
    const { executable } = await installedCodex("lib/codex", []);
    const store = new Map<string, string>();
    let probes = 0;
    const resolver = new EngineInstallationResolver({
      environment: { PATH: "" },
      run: async () => {
        probes += 1;
        return result(`codex-cli 0.160.${probes}`);
      },
      versionCache: {
        clear: () => store.clear(),
        delete: (key) => {
          store.delete(key);
        },
        get: (key) => store.get(key),
        set: (key, version) => {
          store.set(key, version);
        },
      },
    });

    await expect(resolver.readVersion(executable, codex)).resolves.toBe("0.160.1");
    expect(store.size).toBe(1);
    resolver.invalidate(executable);
    expect(store.size).toBe(0);
    await expect(resolver.readVersion(executable, codex)).resolves.toBe("0.160.2");
    expect(probes).toBe(2);
  });

  it("invalidates the hour-long resolve() cache immediately when the executable changes on disk (M4)", async () => {
    const { executable } = await installedCodex("lib/codex", []);
    let version = "0.160.0";
    const resolver = new EngineInstallationResolver({
      environment: { PATH: "" },
      run: async () => result(`codex-cli ${version}`),
    });

    const first = await resolver.resolve(executable, codex, "ambient");
    expect(first.descriptor.version).toBe("0.160.0");

    version = "0.165.0";
    await writeFile(executable, "upgraded-binary-payload-v2");
    const second = await resolver.resolve(executable, codex, "ambient");
    expect(second.descriptor.version).toBe("0.165.0");
  });
});

describe("latest version parsing", () => {
  it("parses npm and both Homebrew shapes without treating latest as a version", () => {
    expect(parseNpmLatestVersion('"2.1.316"')).toBe("2.1.316");
    expect(
      parseBrewLatestVersion('{"formulae":[{"versions":{"stable":"0.166.0"}}]}', "formula"),
    ).toBe("0.166.0");
    expect(parseBrewLatestVersion('{"casks":[{"version":"1.2.3,abc"}]}', "cask")).toBe("1.2.3");
    expect(parseBrewLatestVersion('{"casks":[{"version":"latest"}]}', "cask")).toBeNull();
  });

  it("compares Muse revisions only when both versions have revisions", () => {
    expect(compareRevisionVersions("1.2.3-R2", "1.2.3-R10")).toBeLessThan(0);
    expect(compareRevisionVersions("1.2.3-R10", "1.2.4-R1")).toBeLessThan(0);
    expect(compareRevisionVersions("1.2.3-R10", "1.2.3")).toBe(0);
  });
});

async function installedCodex(path: string, managers: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), "opensteer-engine-installation-"));
  roots.push(root);
  const executable = join(root, path);
  await mkdir(join(executable, ".."), { recursive: true });
  await writeFile(executable, "binary");
  await chmod(executable, 0o755);
  const bin = join(root, "bin");
  await mkdir(bin);
  for (const manager of managers) {
    const managerPath = manager === "brew" ? join(root, "brew", "bin", "brew") : join(bin, manager);
    await mkdir(join(managerPath, ".."), { recursive: true });
    await writeFile(managerPath, "#!/bin/sh\n");
    await chmod(managerPath, 0o755);
  }
  return { executable, root, PATH: `${bin}:${join(root, "brew", "bin")}` };
}

function result(stdout: string) {
  return { code: 0, stderr: "", stdout };
}
