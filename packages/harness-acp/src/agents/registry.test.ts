import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  RegistryInstaller,
  inside,
  npmCommand,
  platformTarget,
  registryEntry,
  selectDistribution,
} from "./registry.js";

const payload = "test program";
const sha256 = createHash("sha256").update(payload).digest("hex");
const entry = (distribution: unknown, version = "1.0.0") => ({
  agents: [{ id: "test-agent", name: "Test agent", version, distribution }],
});
const program = {
  archive: "https://example.test/program",
  cmd: "./program",
  sha256,
  args: ["--acp"],
};
const fixture = (target: string, hash = sha256, version = "1.0.0") =>
  entry({ binary: { [target]: { ...program, sha256: hash } } }, version);
const context = {
  environment: { PATH: process.env.PATH ?? "" },
  signal: new AbortController().signal,
};

describe("ACP registry", () => {
  it("selects compatible distributions in priority order and uses the Windows x64 fallback", () => {
    const agent = registryEntry(
      entry({
        binary: { "windows-x86_64": program },
        npx: { package: "@example/agent@1.2.3-beta.1", args: ["acp"] },
        uvx: { package: "test-agent==1.0.0" },
      }),
      "test-agent",
    );
    expect(selectDistribution(agent, platformTarget("win32", "arm64")).kind).toBe("binary");
    expect(selectDistribution(agent, platformTarget("darwin", "arm64"))).toMatchObject({
      kind: "npx",
      args: ["acp"],
    });
    expect(platformTarget("linux", "x64", true)).toBe("linux-x86_64-musl");
    expect(
      selectDistribution(
        registryEntry(entry({ uvx: agent.distribution.uvx }), "test-agent"),
        "linux-x86_64",
      ).kind,
    ).toBe("uvx");
  });
  it("refuses ambiguous versions, paths, unpinned packages, unsupported targets and malformed sources", () => {
    for (const data of [
      entry({ npx: { package: "package@latest" } }),
      entry({ uvx: { package: "pkg" } }),
      entry({}, "../cli"),
      entry({ binary: { unix: { ...program, archive: "http://example.test" } } }),
      entry({ binary: { unix: { ...program, sha256: "bad" } } }),
      { agents: [...entry({}).agents, ...entry({}).agents] },
    ]) {
      expect(() => registryEntry(data, "test-agent")).toThrow();
    }
    expect(() =>
      selectDistribution(registryEntry(fixture("darwin-aarch64"), "test-agent"), "linux-x86_64"),
    ).toThrow(/no compatible/);
    expect(() => inside(tmpdir(), "../cli")).toThrow();
  });
  it("chooses npm commands using the package manifest on Unix and Windows", () => {
    expect(npmCommand({ bin: "./cli.js" }, "@org/demo", "agent", true)).toBe("demo.cmd");
    expect(npmCommand({ bin: { zzz: "./run", abc: "./run" } }, "@org/demo", "agent", false)).toBe(
      join("bin", "abc"),
    );
    expect(
      npmCommand({ bin: { agent: "./run", other: "./other" } }, "@org/demo", "agent", true),
    ).toBe("agent.cmd");
    expect(() => npmCommand({ bin: { a: "./a", b: "./b" } }, "demo", "agent", false)).toThrow(
      /unambiguous/,
    );
  });
  it.skipIf(process.platform === "win32")(
    "installs pinned npm and uv packages into private prefixes and reports script refusal",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "acp-packages-"));
      try {
        const environment = { PATH: dir + ":" + context.environment.PATH };
        const request = async () => Response.json(entry({ npx: { package: "@org/demo@1.0.0" } }));
        const installer = new RegistryInstaller(dir, request);
        await writeFile(
          join(dir, "npm"),
          `#!/bin/sh
echo "Install scripts blocked for secret-must-not-be-echoed" >&2
exit 1
`,
          { mode: 0o755 },
        );
        const reason = await installer
          .prepare("test-agent", { ...context, environment })
          .catch((error: Error) => error.message);
        expect(reason).toContain("scripts were blocked");
        expect(reason).not.toContain("secret-must-not-be-echoed");
        await writeFile(
          join(dir, "npm"),
          `#!/bin/sh
set -eu
test "$npm_config_allow_scripts" = "@org/demo"
test "$4" -ef .
mkdir -p bin lib/node_modules/@org/demo
echo '{"bin":{"tool":"./main.js","alias":"./main.js"}}' > lib/node_modules/@org/demo/package.json
echo "#!/bin/sh" > bin/alias
chmod +x bin/alias
`,
        );
        await installer.prepare("test-agent", { ...context, environment });
        expect((await installer.command("test-agent")).executable).toContain("/bin/alias");
        await writeFile(
          join(dir, "uv"),
          `#!/bin/sh
set -eu
test "$3" = "agent==1.0.0"
mkdir -p "$UV_TOOL_BIN_DIR"
echo "#!/bin/sh" > "$UV_TOOL_BIN_DIR/agent"
chmod +x "$UV_TOOL_BIN_DIR/agent"
`,
          { mode: 0o755 },
        );
        const uv = new RegistryInstaller(join(dir, "python"), async () =>
          Response.json(entry({ uvx: { package: "agent@1.0.0" } })),
        );
        await uv.prepare("test-agent", { ...context, environment });
        expect((await uv.command("test-agent")).executable).toContain("/bin/agent");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  it("repairs damaged installs, gates publication on initialization and retires inactive versions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-repair-"));
    try {
      const request = async (input: string | URL | Request): Promise<Response> =>
        (input instanceof Request ? input.url : input.toString()) === program.archive
          ? new Response(payload)
          : Response.json(fixture(installer.platform));
      const installer: RegistryInstaller = new RegistryInstaller(dir, request);
      const reject = async () => {
        throw new Error("bad initialize");
      };
      await expect(installer.prepare("test-agent", context, reject)).rejects.toThrow(
        "bad initialize",
      );
      expect(await installer.readiness("test-agent")).toBe(false);
      await installer.prepare("test-agent", context);
      const first = await installer.command("test-agent");
      await writeFile(first.executable, "bad");
      expect(await installer.readiness("test-agent")).toBe(false);
      await installer.prepare("test-agent", context);
      const second = await installer.command("test-agent");
      expect(second.executable).not.toBe(first.executable);
      const receiptPath = join(dir, "acp", installer.platform, "test-agent", "current.json");
      const expire = async () => {
        const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
        receipt.checkedAt = 0;
        receipt.retired[0].at = 0;
        await writeFile(receiptPath, JSON.stringify(receipt));
      };
      await expire();
      await installer.prepare("test-agent", context);
      expect(await readFile(first.executable, "utf8")).toBe("bad");
      await expire();
      await new RegistryInstaller(dir, request).prepare("test-agent", context);
      await expect(readFile(first.executable)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(second.executable, "utf8")).toBe(payload);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("verifies a download, reuses it offline, and publishes a new version only when complete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-install-"));
    try {
      let hash = "0".repeat(64),
        version = "1.0.0";
      const fetcher = vi.fn(async (input: string | URL | Request): Promise<Response> =>
        (input instanceof Request ? input.url : input.toString()) === program.archive
          ? new Response(payload)
          : Response.json(fixture(installer.platform, hash, version)),
      );
      const installer: RegistryInstaller = new RegistryInstaller(dir, fetcher);
      await expect(installer.prepare("test-agent", context)).rejects.toThrow("SHA-256");
      await expect(installer.command("test-agent")).rejects.toThrow("not been installed");
      hash = sha256;
      await installer.prepare("test-agent", context);
      const first = await installer.command("test-agent");
      expect(await readFile(first.executable, "utf8")).toBe(payload);
      expect(first.args).toEqual(["--acp"]);
      expect(await installer.readiness("test-agent")).toBe(true);
      fetcher.mockClear();
      await installer.prepare("test-agent", context);
      expect(fetcher).not.toHaveBeenCalled();
      const path = join(dir, "acp", installer.platform, "test-agent", "current.json");
      const receipt = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...receipt, checkedAt: 0 }));
      expect(await installer.readiness("test-agent")).toBe("refresh");
      fetcher.mockRejectedValueOnce(new Error("offline"));
      await installer.prepare("test-agent", context);
      expect(await installer.command("test-agent")).toEqual(first);
      version = "2.0.0";
      hash = "0".repeat(64);
      await installer.prepare("test-agent", context);
      expect(await installer.command("test-agent")).toEqual(first);
      hash = sha256;
      await installer.prepare("test-agent", context);
      expect((await installer.command("test-agent")).executable).toContain(version);
      expect(await readFile(first.executable, "utf8")).toBe(payload);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
