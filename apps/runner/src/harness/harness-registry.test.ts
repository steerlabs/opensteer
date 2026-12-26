import {
  HarnessIdSchema,
  createId,
  harnessCatalog,
  harnessKindRecord,
  harnessRuntimeVersion,
} from "@opensteer/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeInstallGuidance } from "@opensteer/harness-claude";
import { cursorModelDescriptorsFromSdk } from "@opensteer/harness-cursor";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { z } from "zod";
import { errorCatalog } from "../runtime/runtime.js";
import { createHarnessRegistry } from "./harness-registry.js";

const harnessExecutables = harnessKindRecord((kind) => `/opt/fake/${kind}`);
const harnessRuntime = {
  nodeExecutable: "/opt/fake/node",
  runtimeCacheDirectory: "/opt/fake/runtime-cache",
};

describe("Runner harness registry", () => {
  let path: string;
  beforeAll(async () => {
    path = await mkdtemp(join(tmpdir(), "opensteer-engine-path-"));
    for (const entry of harnessCatalog) {
      const installed =
        entry.runtime.shape === "installed"
          ? entry.runtime
          : "installed" in entry
            ? entry.installed
            : undefined;
      if (installed) await writeFile(join(path, installed.command), "", { mode: 0o700 });
    }
  });
  beforeEach(() => vi.stubEnv("PATH", path));
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => rm(path, { recursive: true, force: true }));

  it("advertises every catalog engine in catalog order, and nothing else", async () => {
    const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
    expect(harnesses.listDrivers()).toEqual(
      harnessCatalog.map((entry) =>
        expect.objectContaining({
          kind: entry.kind,
          readiness: expect.objectContaining({
            note: `${entry.label} availability and models are inspected per configured engine`,
            status: "runtime-check",
          }),
        }),
      ),
    );
    expect(harnesses.listDrivers().some(({ kind }) => kind === "native")).toBe(false);

    const codexId = createId("harnessInstance");
    await harnesses.reconcileInstances([
      {
        config: {},
        driverKind: HarnessIdSchema.parse("codex"),
        id: codexId,
        name: "Codex",
        runtimeRevision: 1,
        sourceId: "openai",
        stateKind: "isolated",
      },
    ]);
    await expect(harnesses.adapter(codexId)).rejects.toMatchObject({
      code: "conflict",
      message: "Harness Codex is still preparing",
      retryable: true,
    });
    await harnesses.close();
  });

  it("offers the engines a computer ships and says how to install the rest", () => {
    vi.stubEnv("PATH", "/nonexistent");
    const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
    const finds = "Opensteer finds it within a minute; if it doesn't, restart Opensteer.";
    expect(
      Object.fromEntries(harnesses.listDrivers().map(({ kind, readiness }) => [kind, readiness])),
    ).toEqual({
      acp: expect.objectContaining({ status: "runtime-check" }),
      kiro: {
        reason: `Kiro's CLI is not installed on this computer. Install it from https://kiro.dev/docs/cli/. ${finds}`,
        status: "unavailable",
      },
      fx: {
        reason: `fx's CLI is not installed on this computer. Install it from https://fx.sh. ${finds}`,
        status: "unavailable",
      },
      antigravity: expect.objectContaining({ status: "runtime-check" }),
      claude: { reason: claudeInstallGuidance, status: "unavailable" },
      codex: expect.objectContaining({ status: "runtime-check" }),
      copilot: {
        reason: `GitHub Copilot's CLI is not installed on this computer. Install it from https://docs.github.com/copilot/how-tos/copilot-cli. ${finds}`,
        status: "unavailable",
      },
      cursor: expect.objectContaining({ status: "runtime-check" }),
      grok: {
        reason: `Grok's CLI is not installed on this computer. Install it from https://x.ai/cli. ${finds}`,
        status: "unavailable",
      },
      muse: {
        reason: `Muse Code's CLI is not installed on this computer. Install it from https://dev.meta.ai/docs/muse-code. ${finds}`,
        status: "unavailable",
      },
      opencode: expect.objectContaining({ status: "runtime-check" }),
      pi: expect.objectContaining({ status: "runtime-check" }),
    });
    // Without the person's own Codex, only an Opensteer-managed account is on offer.
    expect(
      harnesses
        .driverSources(HarnessIdSchema.parse("codex"))
        ?.flatMap(({ stateKinds }) => stateKinds),
    ).not.toContain("ambient");
  });

  it("offers a Claude Code found on PATH", () => {
    const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
    expect(harnesses.canRunDriver(HarnessIdSchema.parse("claude"))).toBe(true);
    expect(
      harnesses.driverSources(HarnessIdSchema.parse("claude"))?.map(({ sourceId }) => sourceId),
    ).toContain("anthropic");
  });

  it("advertises the declared access modes without probing engines that use static modes", async () => {
    const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
    const environment = vi.fn(async () => ({}));
    const { signal } = new AbortController();

    // How far an engine can enforce the provider-neutral modes is the driver's
    // own statement, so this checks that every catalog kind registers and
    // declares a non-empty subset rather than restating each driver's list.
    const modes = ["approval-required", "auto-accept-edits", "auto", "full-access"];
    for (const entry of harnessCatalog) {
      const kind = HarnessIdSchema.parse(entry.kind);
      const declared = harnesses.driverAccessModes(kind);
      expect({
        declaresOnlyKnownModes: declared?.every((mode) => modes.includes(mode)),
        kind: entry.kind,
        registered: (declared?.length ?? 0) > 0,
      }).toEqual({ declaresOnlyKnownModes: true, kind: entry.kind, registered: true });
      // Only fx discovers additional modes from its installed version.
      if (entry.kind !== "fx") {
        expect(await harnesses.advertisedAccessModes(kind, environment, signal)).toEqual(declared);
      }
    }
    expect(environment).not.toHaveBeenCalled();
    // Codex and Claude Code translate all four explicitly, so nothing a Host
    // admits for them is refused.
    for (const kind of ["codex", "claude"]) {
      expect(harnesses.driverAccessModes(HarnessIdSchema.parse(kind))).toEqual(modes);
    }
    expect(harnesses.driverAccessModes(HarnessIdSchema.parse("native"))).toBeUndefined();
  });

  it("reconciles unchanged and changed runtime definitions", async () => {
    const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
    const instanceId = createId("harnessInstance");
    const base = {
      driverKind: HarnessIdSchema.parse("codex"),
      id: instanceId,
      name: "Codex",
      sourceId: "openai-compatible",
      stateKind: "isolated" as const,
    };

    await harnesses.upsertInstance({
      ...base,
      config: { baseUrl: "https://first.example.com/v1" },
      runtimeRevision: 1,
    });
    await expect(
      harnesses.upsertInstance({
        ...base,
        config: { baseUrl: "https://first.example.com/v1" },
        runtimeRevision: 1,
      }),
    ).resolves.toMatchObject({ status: "available" });
    await expect(
      harnesses.upsertInstance({
        ...base,
        config: { baseUrl: "https://second.example.com/v1" },
        runtimeRevision: 2,
      }),
    ).resolves.toMatchObject({ status: "available" });
  });

  it("treats a changed source as a runtime change that must advance the revision", async () => {
    const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
    const base = {
      config: {},
      driverKind: HarnessIdSchema.parse("codex"),
      id: createId("harnessInstance"),
      name: "Codex",
      stateKind: "isolated" as const,
    };

    await harnesses.upsertInstance({ ...base, runtimeRevision: 1, sourceId: "openai" });
    await expect(
      harnesses.upsertInstance({
        ...base,
        runtimeRevision: 1,
        sourceId: "openai-compatible",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      harnesses.upsertInstance({
        ...base,
        runtimeRevision: 2,
        sourceId: "openai-compatible",
      }),
    ).resolves.toMatchObject({ status: "available" });
  });
});

/**
 * Several copies of an engine the person installed: the Runner reads each
 * one's version. Codex, which Opensteer also ships, runs Opensteer's own copy
 * when every copy here is too old; Claude Code, which it does not ship, keeps
 * the person's and lets its own check say what to update.
 */
describe("Runner harness registry with several copies of an installed engine", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "opensteer-engine-copies-"));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function copies(command: string, outputs: readonly string[]): Promise<void> {
    const directories = outputs.map((_, index) => join(root, `bin-${index}`));
    for (const [index, output] of outputs.entries()) {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(directories[index]!, { recursive: true });
      await writeFile(join(directories[index]!, command), `#!/bin/sh\necho '${output}'\n`, {
        mode: 0o755,
      });
    }
    vi.stubEnv("PATH", directories.join(":"));
  }

  it.skipIf(process.platform === "win32")(
    "says when Opensteer's own Codex runs because every Codex here is too old",
    async () => {
      await copies("codex", ["codex-cli 0.146.1", "codex-cli 0.150.0"]);
      const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
      await expect(harnesses.installationNotice(HarnessIdSchema.parse("codex"))).resolves.toBe(
        `Using Opensteer’s own Codex ${harnessRuntimeVersion("codex")}: the one on this computer (0.150.0) is too old.`,
      );
      await harnesses.close();
    },
  );

  it.skipIf(process.platform === "win32")(
    "says nothing when a newer Codex here is supported",
    async () => {
      await copies("codex", ["codex-cli 0.146.1", "codex-cli 0.161.0"]);
      const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
      await expect(
        harnesses.installationNotice(HarnessIdSchema.parse("codex")),
      ).resolves.toBeUndefined();
      await harnesses.close();
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the person's Claude Code, which Opensteer does not ship",
    async () => {
      await copies("claude", ["2.1.100 (Claude Code)", "2.1.200 (Claude Code)"]);
      const harnesses = createHarnessRegistry(harnessExecutables, harnessRuntime);
      await expect(
        harnesses.installationNotice(HarnessIdSchema.parse("claude")),
      ).resolves.toBeUndefined();
      await harnesses.close();
    },
  );
});

describe("Cursor catalog schema compatibility and error formatting", () => {
  it("validates Cursor SDK model descriptors against HarnessInstanceCatalogSchema", () => {
    const grouped = cursorModelDescriptorsFromSdk(
      [
        {
          aliases: ["default"],
          displayName: "Auto",
          id: "auto",
          variants: [{ displayName: "Default", isDefault: true, params: [] }],
        },
        {
          displayName: "Grok 4.7",
          id: "grok-4.7",
          parameters: [
            {
              displayName: "Context",
              id: "context",
              values: [
                { displayName: "200K", value: "200k" },
                { displayName: "1M", value: "1m" },
              ],
            },
            {
              displayName: "Fast",
              id: "fast",
              values: [
                { displayName: "Off", value: "false" },
                { displayName: "On", value: "true" },
              ],
            },
            {
              displayName: "Reasoning Effort",
              id: "reasoning_effort",
              values: [{ value: "low" }, { value: "high" }],
            },
            {
              displayName: "Max Mode",
              id: "maxMode",
              values: [{ value: "false" }, { value: "true" }],
            },
          ],
          variants: [
            {
              displayName: "Default",
              isDefault: true,
              params: [
                { id: "context", value: "200k" },
                { id: "fast", value: "false" },
                { id: "reasoning_effort", value: "high" },
              ],
            },
          ],
        },
      ],
      "cursor",
    );
    const continuationKey = `runner:v1:${"A".repeat(43)}`;
    const parsed = HarnessInstanceCatalogSchema.parse({
      completeness: "complete",
      connections: [],
      continuationIdentity: {
        continuationKey,
        driverKind: HarnessIdSchema.parse("cursor"),
      },
      driverKind: HarnessIdSchema.parse("cursor"),
      harnessInstanceId: createId("harnessInstance"),
      models: grouped.models,
      setupMethods: [],
      status: "ready",
      subProviders: grouped.subProviders,
    });
    expect(parsed.status).toBe("ready");
    expect(parsed.models[1]?.options.map((option) => option.id)).toEqual([
      "reasoning_effort",
      "context",
      "fast",
      "max-mode",
    ]);
  });

  it("formats ZodError catalog failures into a concise single-line message instead of raw JSON", () => {
    const invalid = HarnessInstanceCatalogSchema.safeParse({
      connections: [],
      continuationIdentity: {
        continuationKey: `runner:v1:${"A".repeat(43)}`,
        driverKind: HarnessIdSchema.parse("cursor"),
      },
      driverKind: HarnessIdSchema.parse("cursor"),
      harnessInstanceId: createId("harnessInstance"),
      models: [
        {
          displayName: "Broken",
          isDefault: true,
          modelId: "broken",
          options: [{ defaultValue: false, id: "fastMode", label: "Fast", type: "toggle" }],
          providerId: "cursor",
        },
      ],
      setupMethods: [],
      status: "ready",
    });
    expect(invalid.success).toBe(false);
    const catalog = errorCatalog(
      { driverKind: HarnessIdSchema.parse("cursor"), id: createId("harnessInstance") },
      invalid.error as z.ZodError,
    );
    expect(catalog.status).toBe("error");
    expect(catalog.detail).toContain("Invalid AI engine catalog");
    expect(catalog.detail).toContain("models.0.options.0.id");
    expect(catalog.detail).not.toMatch(/^\s*\[/u);
  });
});
