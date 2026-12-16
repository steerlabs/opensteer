import { harnessCatalog, harnessKinds, ThreadAccessModeSchema } from "@opensteer/core";
import type { HarnessSourceDescriptor } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  accountCreateRequest,
  addAccountComplete,
  aiEngineAccountLine,
  aiEngineAccountRow,
  aiEngineActions,
  automaticUpdatesDescription,
  endpointAccountName,
  engineGroups,
  engineInstallView,
  engineUpdateRequest,
  engineUpdatesAllowed,
  engineVersionView,
} from "./ai-accounts.js";
import type { EnvironmentSummary, HarnessDriverSummary, HarnessSummary } from "./client.js";

describe("endpointAccountName", () => {
  const server: HarnessSourceDescriptor = {
    fields: [
      { id: "baseUrl", kind: "url", label: "Base URL" },
      {
        id: "runtime",
        kind: "select",
        label: "Server",
        options: [
          { label: "Ollama", value: "ollama" },
          { label: "Other", value: "generic" },
        ],
      },
    ],
    kind: "compatible-endpoint",
    label: "OpenAI-compatible endpoint",
    quota: "none",
    sourceId: "openai-compatible",
    stateKinds: ["isolated"],
  };

  it("names a known server on its own computer, and any other by its address", () => {
    expect(
      endpointAccountName(server, { baseUrl: "http://localhost:11434/v1", runtime: "ollama" }),
    ).toBe("Ollama");
    expect(
      endpointAccountName(server, { baseUrl: "http://localhost:11434/v1", runtime: "generic" }),
    ).toBe("localhost:11434");
    expect(
      endpointAccountName(server, { baseUrl: "http://10.0.0.5:11434/v1", runtime: "ollama" }),
    ).toBe("10.0.0.5:11434");
    expect(endpointAccountName(server, { baseUrl: "http://192.168.1.20:1234/v1" })).toBe(
      "192.168.1.20:1234",
    );
    expect(endpointAccountName(server, { baseUrl: "http://[::1]:8080/v1" })).toBe("[::1]:8080");
  });

  it("reads only url fields and leaves a scheme's default port out", () => {
    expect(endpointAccountName(server, { runtime: "ollama" })).toBeNull();
    expect(endpointAccountName(server, { baseUrl: "https://OpenRouter.ai/api/v1" })).toBe(
      "openrouter.ai",
    );
  });
});

describe("engineGroups", () => {
  const environment: EnvironmentSummary = {
    can: { executeTasks: true },
    capabilities: [],
    connected: true,
    harnessAuthenticationAllowed: true,
    harnessCatalogs: [],
    harnessDrivers: [
      {
        accessModes: [...ThreadAccessModeSchema.options],
        driverKind: "claude",
        readiness: "runtime-check",
        sources: [
          {
            fields: [],
            kind: "first-party",
            label: "Anthropic",
            quota: "windows",
            sourceId: "anthropic",
            stateKinds: ["ambient", "isolated"],
          },
        ],
      },
      {
        accessModes: [...ThreadAccessModeSchema.options],
        driverKind: "codex",
        readiness: "runtime-check",
        sources: [
          {
            fields: [],
            kind: "first-party",
            label: "OpenAI",
            quota: "windows",
            sourceId: "openai",
            stateKinds: ["ambient", "isolated"],
          },
        ],
      },
      ...["grok", "antigravity", "muse", "opencode", "pi", "cursor", "kiro", "fx", "acp"].map(
        (driverKind): HarnessDriverSummary => ({
          accessModes: ["approval-required", "auto-accept-edits", "full-access"],
          driverKind,
          readiness: "runtime-check",
          sources: [
            {
              fields: [],
              kind: "gateway",
              label: driverKind,
              quota: "none",
              sourceId: driverKind,
              stateKinds: ["isolated"],
            },
          ],
        }),
      ),
      // A driver kind the product no longer ships, still reported by the Runner.
      { driverKind: "legacy-engine", readiness: "unavailable", reason: "Not installed" },
    ],
    id: "environment-main",
    kind: "main",
    name: "Main",
    runnerId: "runner-main",
    status: "connected",
  };
  const account = (driverKind: string, name: string): HarnessSummary => ({
    driverKind,
    enabled: true,
    environmentId: "environment-main",
    id: `hin-${name}`,
    isDefault: false,
    name,
    runtimeRevision: 1,
    sourceId: driverKind === "claude" ? "anthropic" : "openai",
    stateKind: "isolated",
  });

  it("offers the engines a computer can run and says how to install the rest", () => {
    const finds = "Opensteer finds it within a minute; if it doesn't, restart Opensteer.";
    const refused: Record<string, string> = {
      fx: "Install fx",
      kiro: "Install Kiro CLI",
      claude: `Install Claude Code from https://code.claude.com/docs/en/setup. ${finds}`,
      cursor: `Cursor's CLI is not installed on this computer. Install it from https://cursor.com/install. ${finds}`,
      grok: `Grok's CLI is not installed on this computer. Install it from https://x.ai/cli. ${finds}`,
      muse: `Muse Code's CLI is not installed on this computer. Install it from https://dev.meta.ai/docs/muse-code. ${finds}`,
    };
    const home: EnvironmentSummary = {
      ...environment,
      harnessDrivers: environment.harnessDrivers.flatMap((driver): HarnessDriverSummary[] => {
        const reason = refused[driver.driverKind];
        if (driver.driverKind === "legacy-engine") return [];
        return reason
          ? [{ driverKind: driver.driverKind, readiness: "unavailable", reason }]
          : [driver];
      }),
    };
    const groups = engineGroups(home, []);
    expect(groups.filter((group) => group.addable).map((group) => group.driverKind)).toEqual([
      "codex",
      "antigravity",
      "opencode",
      "pi",
      "acp",
    ]);
    expect(
      Object.fromEntries(
        groups
          .filter((group) => !group.addable)
          .map((group) => [group.driverKind, group.unavailableReason]),
      ),
    ).toEqual(refused);
  });

  it("lists every usable engine in catalog order with its accounts, whether or not it has any", () => {
    const groups = engineGroups(environment, [account("claude", "Claude Code")]);

    // The work location advertises the engines in its own order; the card list
    // is the catalog's, which is the order every other surface shows.
    expect(
      groups.map((group) => [group.driverKind, group.engineName, group.profiles.length]),
    ).toEqual(
      harnessCatalog.map((entry) => [entry.kind, entry.label, entry.kind === "claude" ? 1 : 0]),
    );
    expect(groups.every((group) => group.addable)).toBe(true);
  });

  it("distinguishes managed releases from the CLI shared with the terminal", () => {
    const groups = engineGroups(
      {
        ...environment,
        harnessDrivers: environment.harnessDrivers.map((driver): HarnessDriverSummary => {
          if (driver.readiness === "unavailable") return driver;
          if (driver.driverKind === "codex")
            return {
              ...driver,
              managedRuntime: { kind: "bundled", version: "1.2.0" },
              installation: {
                scope: "ambient",
                update: "available",
                latestVersion: "1.3.0",
                version: "1.0.0",
              },
            };
          if (driver.driverKind === "antigravity")
            return {
              ...driver,
              managedRuntime: { kind: "downloaded", version: "1.5.31" },
            };
          return driver;
        }),
      },
      [],
    );
    expect(groups.find((group) => group.driverKind === "codex")).toMatchObject({
      managedRuntime: { label: "Included with Opensteer", version: "1.2.0" },
      installation: { version: "1.0.0" },
    });
    expect(groups.find((group) => group.driverKind === "antigravity")).toMatchObject({
      managedRuntime: { label: "Updated by Opensteer", version: "1.5.31" },
      installation: null,
    });
  });

  it("lists the default account first, then the rest in creation order", () => {
    const [codex] = engineGroups(environment, [
      account("codex", "Codex"),
      account("codex", "Codex 3"),
      { ...account("codex", "Codex 2"), isDefault: true },
    ]);

    expect(codex?.profiles.map((profile) => profile.name)).toEqual(["Codex 2", "Codex", "Codex 3"]);
  });

  it("keeps an engine the Runner no longer offers only while an account of it exists", () => {
    const groups = engineGroups(environment, [account("retired-engine", "retired")]);

    expect(groups.map((group) => group.driverKind)).toEqual([...harnessKinds, "retired-engine"]);
    expect(groups.find((group) => group.driverKind === "retired-engine")?.addable).toBe(false);
  });

  // An engine the person has not installed is reported unavailable with the
  // Runner's own sentence, and an account already added for it has nothing
  // else worth saying.
  it("carries the Runner's reason for an engine it cannot run", () => {
    const groups = engineGroups(environment, [account("legacy-engine", "Legacy")]);

    expect(groups.find((group) => group.driverKind === "legacy-engine")).toMatchObject({
      addable: false,
      sources: [],
      unavailableReason: "Not installed",
    });
    expect(
      groups
        .filter((group) => group.driverKind !== "legacy-engine")
        .every((group) => group.unavailableReason === null),
    ).toBe(true);
  });

  // A fresh computer without Cursor's CLI must still show Cursor, with how to
  // install it, instead of hiding that the product supports it.
  it("keeps a product engine the Runner cannot run listed with its reason", () => {
    const reason = "Cursor's CLI is not installed on this computer.";
    const groups = engineGroups(
      {
        ...environment,
        harnessDrivers: environment.harnessDrivers.map((driver) =>
          driver.driverKind === "cursor"
            ? { driverKind: "cursor", readiness: "unavailable", reason }
            : driver,
        ),
      },
      [],
    );

    expect(groups.find((group) => group.driverKind === "cursor")).toMatchObject({
      addable: false,
      profiles: [],
      sources: [],
      unavailableReason: reason,
    });
    expect(groups.some((group) => group.driverKind === "legacy-engine")).toBe(false);
  });

  it("offers no adding where the work location runs no engines", () => {
    const groups = engineGroups({ ...environment, harnessDrivers: [] }, [
      account("claude", "Claude Code"),
    ]);

    expect(groups.map((group) => group.driverKind)).toEqual(["claude"]);
    expect(groups.some((group) => group.addable)).toBe(false);
  });

  it("offers only the sources that can hold a private account", () => {
    const [codex] = engineGroups(
      {
        ...environment,
        harnessDrivers: [
          {
            accessModes: [...ThreadAccessModeSchema.options],
            driverKind: "codex",
            readiness: "runtime-check",
            sources: [
              {
                fields: [],
                kind: "first-party",
                label: "OpenAI",
                quota: "windows",
                sourceId: "openai",
                stateKinds: ["ambient", "isolated"],
              },
              {
                detail: "Whatever the CLI on this computer is already signed in as.",
                fields: [],
                kind: "first-party",
                label: "The Codex CLI's own sign-in",
                quota: "windows",
                sourceId: "openai-cli",
                stateKinds: ["ambient"],
              },
            ],
          },
        ],
      },
      [],
    );

    expect(codex?.sources.map((source) => source.sourceId)).toEqual(["openai"]);
    expect(codex?.addable).toBe(true);
  });

  it("cannot add an account for an engine whose only source is the CLI's own", () => {
    const [codex] = engineGroups(
      {
        ...environment,
        harnessDrivers: [
          {
            accessModes: [...ThreadAccessModeSchema.options],
            driverKind: "codex",
            readiness: "runtime-check",
            sources: [
              {
                fields: [],
                kind: "first-party",
                label: "The Codex CLI's own sign-in",
                quota: "windows",
                sourceId: "openai-cli",
                stateKinds: ["ambient"],
              },
            ],
          },
        ],
      },
      [],
    );

    expect(codex?.sources).toEqual([]);
    expect(codex?.addable).toBe(false);
  });

  it("offers no source for a driver the Runner reports unavailable", () => {
    const groups = engineGroups(environment, [account("legacy-engine", "legacy")]);
    const legacy = groups.find((group) => group.driverKind === "legacy-engine");

    expect(legacy?.sources).toEqual([]);
    expect(legacy?.addable).toBe(false);
  });
});

describe("the account line under an AI engine row", () => {
  const apiKeySource: HarnessSourceDescriptor = {
    fields: [],
    kind: "compatible-endpoint",
    label: "OpenAI-compatible endpoint",
    quota: "none",
    sourceId: "openai-compatible",
    stateKinds: ["isolated"],
  };

  it("leaves usage out of a source that cannot report windows", () => {
    expect(
      aiEngineAccountLine(
        {
          accountLabel: "work@example.test",
          authKind: "subscription",
          billingLabel: "Pro",
          connectionSlot: "primary",
          label: "Codex",
          status: "connected",
          usage: {
            limitReached: false,
            observedAt: "2026-09-05T00:00:00.000Z",
            windows: [{ label: "5h", resetsAt: null, usedPercent: 40 }],
          },
        },
        apiKeySource,
      ),
    ).toBe("work@example.test · Pro");
  });

  it("adds what is left of a plan the source does meter", () => {
    expect(
      aiEngineAccountLine(
        {
          accountLabel: "work@example.test",
          authKind: "subscription",
          billingLabel: "Pro",
          connectionSlot: "primary",
          label: "Codex",
          status: "connected",
          usage: {
            limitReached: false,
            observedAt: "2026-09-05T00:00:00.000Z",
            windows: [{ label: "5h", resetsAt: null, usedPercent: 40 }],
          },
        },
        { ...apiKeySource, quota: "windows" },
      ),
    ).toBe("work@example.test · Pro · 5h 40% used");
  });
});

describe("an AI engine row's actions", () => {
  const server: HarnessSourceDescriptor = {
    fields: [],
    kind: "compatible-endpoint",
    label: "OpenAI-compatible endpoint",
    modelSettings: true,
    quota: "none",
    sourceId: "openai-compatible",
    stateKinds: ["isolated"],
  };
  const environment = {
    can: { executeTasks: true },
    capabilities: [],
    connected: true,
    harnessAuthenticationAllowed: true,
    harnessCatalogs: [],
    harnessDrivers: [],
    id: "environment-main",
    kind: "main",
    name: "Main",
    runnerId: "runner-main",
    status: "connected",
  } satisfies EnvironmentSummary;
  const profile: HarnessSummary = {
    driverKind: "opencode",
    enabled: true,
    environmentId: "environment-main",
    id: "hin-server",
    isDefault: true,
    name: "localhost:11434",
    runtimeRevision: 1,
    sourceId: "openai-compatible",
    stateKind: "isolated",
  };
  const model = (modelId: string, unavailableReason?: string) => ({
    displayName: modelId,
    isDefault: false,
    modelId,
    options: [],
    providerId: "custom",
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(unavailableReason === "Effective context window is unknown"
      ? { needsContextWindow: true as const }
      : {}),
  });
  const ready = (models: ReturnType<typeof model>[]) =>
    ({
      connections: [],
      continuationIdentity: null,
      driverKind: "opencode",
      harnessInstanceId: "hin-server",
      models,
      setupMethods: [],
      status: "ready",
    }) as unknown as EnvironmentSummary["harnessCatalogs"][number];
  const preparing = {
    connections: [],
    detail: "Reading models",
    driverKind: "opencode",
    harnessInstanceId: "hin-server",
    models: [],
    setupMethods: [],
    status: "preparing",
  } as unknown as EnvironmentSummary["harnessCatalogs"][number];
  const labels = (actions: ReturnType<typeof aiEngineActions>) => ({
    menu: actions.menu.map(({ id }) => id),
    primary: actions.primary?.id ?? null,
  });

  it("offers sign-in after a provider refusal even if the local catalog is ready", () => {
    const catalog = {
      ...ready([model("sample")]),
      setupMethods: [
        {
          kind: "device-code",
          label: "Plan",
          methodId: "plan",
          connectionSlot: "primary",
        } as const,
      ],
    };
    const input = {
      environment,
      catalog,
      profile: { ...profile, reportedSignedOut: true },
      source: null,
    };
    expect(aiEngineActions({ ...input, setupOpenable: true }).primary?.id).toBe("sign-in");
    expect(
      aiEngineAccountRow({ ...input, engineName: "Engine", unavailableReason: null }),
    ).toMatchObject({
      line: null,
      status: { label: "Sign in required" },
    });
    expect(
      aiEngineAccountRow({ ...input, profile, engineName: "Engine", unavailableReason: null })
        .status,
    ).toBeNull();
  });

  it("leads with setting up models only when a context size would make one usable", () => {
    const stuck = aiEngineActions({
      catalog: ready([model("qwen3:8b", "Effective context window is unknown")]),
      environment,
      profile,
      setupOpenable: true,
      source: server,
    });
    expect(labels(stuck).primary).toBe("models");
    expect(stuck.primary?.label).toBe("Set up models");

    const partly = aiEngineActions({
      catalog: ready([model("llama3:8b"), model("embed", "Ollama reports no tool support")]),
      environment,
      profile,
      setupOpenable: true,
      source: server,
    });
    expect(labels(partly).primary).toBeNull();
    expect(labels(partly).menu).toContain("models");

    // Beside models that already run, one waiting on a size still leads.
    const mixed = aiEngineActions({
      catalog: ready([
        model("llama3:8b"),
        model("qwen3:8b", "Effective context window is unknown"),
      ]),
      environment,
      profile,
      setupOpenable: true,
      source: server,
    });
    expect(labels(mixed).primary).toBe("models");
  });

  it("keeps saved limits reachable while the server is re-read or its computer is offline", () => {
    const saved = { ...profile, modelSettings: { "qwen3:8b": { contextWindow: 8_192 } } };
    for (const [catalog, connected] of [
      [preparing, true],
      [preparing, false],
    ] as const) {
      expect(
        labels(
          aiEngineActions({
            catalog,
            environment: { ...environment, connected },
            profile: saved,
            setupOpenable: true,
            source: server,
          }),
        ).menu,
      ).toContain("models");
    }
    // Nothing saved and nothing read: there is nothing to show.
    expect(
      labels(
        aiEngineActions({
          catalog: preparing,
          environment,
          profile,
          setupOpenable: true,
          source: server,
        }),
      ).menu,
    ).not.toContain("models");
  });
});

it("validates ACP names and variable names before an account request is submitted", () => {
  const source: HarnessSourceDescriptor = {
    kind: "gateway",
    sourceId: "acp-registry",
    label: "Registry",
    stateKinds: ["isolated"],
    quota: "none",
    fields: [
      { id: "agent", label: "ID", kind: "text" },
      { id: "keyVariable", label: "Variable", required: false, kind: "text" },
    ],
  };
  expect(addAccountComplete(source, { agent: "github-copilot-cli" })).toBe(true);
  expect(addAccountComplete(source, { agent: "../my-cli" })).toBe(false);
  expect(addAccountComplete(source, { agent: "my-agent", keyVariable: "MY_API_KEY" })).toBe(true);
  expect(addAccountComplete(source, { agent: "my-agent", keyVariable: "a-secret-value" })).toBe(
    false,
  );
});

it("names an ACP profile after the selected agent and keeps custom registry IDs usable", () => {
  const request = (agent: string) =>
    accountCreateRequest({
      driverKind: "acp",
      engineName: "ACP agents",
      environmentId: "environment-main",
      harnesses: [],
      choice: {
        fields: { agent },
        source: {
          sourceId: "acp-registry",
          kind: "gateway",
          fields: [],
          quota: "none",
          label: "ACP Registry",
          stateKinds: ["isolated"],
        },
      },
    });
  expect(request("github-copilot-cli")).toMatchObject({
    name: "GitHub Copilot",
    config: { agent: "github-copilot-cli" },
    stateKind: "isolated",
  });
  expect(request("brand-new-agent").name).toBe("brand-new-agent");
});

describe("engineVersionView", () => {
  const base = { latestVersion: "2.0.0", scope: "ambient", version: "1.0.0" } as const;

  it.each([
    ["available", "2.0.0 available", "warn", "Update"],
    ["current", "Up to date", "quiet", null],
    ["unknown", "Couldn’t check for updates", "quiet", "Update"],
    ["updating", "Updating to 2.0.0…", "warn", null],
    ["succeeded", "Updated", "ok", null],
    ["failed", "Update failed", "bad", "Retry update"],
    ["manual", "2.0.0 available", "warn", null],
  ] as const)("reads %s as one short state with its one action", (update, state, tone, label) => {
    const view = engineVersionView({ allowed: true, installation: { ...base, update } });
    expect(view).toMatchObject({ state, tone, version: "1.0.0" });
    expect(view.update?.label ?? null).toBe(label);
  });

  it("does not offer to downgrade a newer manual installation", () => {
    const view = engineVersionView({
      allowed: true,
      installation: {
        ...base,
        update: "manual",
        version: "2.0.0-R10",
        latestVersion: "2.0.0-R2",
        manualCommand: "install old-version",
      },
    });
    expect(view).toMatchObject({ state: "Up to date", manualCommand: null, update: null });
  });

  it("offers no action where this person cannot update here", () => {
    for (const update of ["available", "unknown", "failed"] as const) {
      expect(engineVersionView({ allowed: false, installation: { ...base, update } }).update).toBe(
        null,
      );
    }
  });

  it("shows progress, not a second update, while one this screen sent is pending", () => {
    expect(
      engineVersionView({
        allowed: true,
        installation: { ...base, update: "available" },
        pending: true,
      }),
    ).toMatchObject({ state: "Updating to 2.0.0…", update: null, updating: true });
  });

  it("keeps a failure's detail and the command to run by hand", () => {
    expect(
      engineVersionView({
        allowed: true,
        installation: {
          ...base,
          detail: "The version did not change.",
          manualCommand: "npm i -g pkg@latest",
          update: "failed",
        },
      }),
    ).toMatchObject({
      detail: "The version did not change.",
      manualCommand: "npm i -g pkg@latest",
    });
    expect(
      engineVersionView({ allowed: true, installation: { ...base, update: "failed" } }).detail,
    ).toBe("The update didn’t finish.");
  });

  it("guides a copy another tool installed only while it may be behind", () => {
    const manual = { ...base, manualCommand: "brew upgrade codex", update: "manual" } as const;
    expect(engineVersionView({ allowed: true, installation: manual })).toMatchObject({
      detail: "Update it with the tool that installed it.",
      manualCommand: "brew upgrade codex",
    });
    expect(
      engineVersionView({ allowed: true, installation: { ...manual, latestVersion: "1.0.0" } }),
    ).toMatchObject({ manualCommand: null, state: "Up to date" });
    expect(
      engineVersionView({ allowed: true, installation: { ...manual, latestVersion: null } }),
    ).toMatchObject({ manualCommand: "brew upgrade codex", state: "Managed outside Opensteer" });
  });

  it("has an automatic-updates switch only where the installation advertises one", () => {
    expect(
      engineVersionView({ allowed: true, installation: { ...base, update: "current" } }).automatic,
    ).toBeNull();
    expect(
      engineVersionView({
        allowed: true,
        installation: { ...base, automaticUpdates: false, update: "current" },
      }).automatic,
    ).toEqual({ changeable: true, enabled: false });
    expect(
      engineVersionView({
        allowed: false,
        installation: { ...base, automaticUpdates: true, update: "current" },
      }).automatic,
    ).toEqual({ changeable: false, enabled: true });
    // The Host refuses the switch for a copy only its own tool can update.
    expect(
      engineVersionView({
        allowed: true,
        installation: { ...base, automaticUpdates: true, update: "manual" },
      }).automatic,
    ).toBeNull();
  });

  it("carries the model hint through, once", () => {
    expect(
      engineVersionView({
        allowed: true,
        installation: {
          ...base,
          modelUpdateHint: "Update to use the newest models.",
          update: "available",
        },
      }).modelHint,
    ).toBe("Update to use the newest models.");
  });

  it("describes automatic updates as what they actually do", () => {
    expect(automaticUpdatesDescription("Codex")).toBe(
      "Waits 24 hours, then updates this computer’s shared Codex CLI when Opensteer is idle.",
    );
  });
});

describe("engineInstallView", () => {
  it("offers Install in place of the Runner's how-to-install sentence", () => {
    expect(
      engineInstallView({
        allowed: true,
        install: { manualCommand: "curl x | bash", status: "available" },
        unavailableReason: "Install it from https://example.com",
      }),
    ).toEqual({
      detail: null,
      install: { label: "Install" },
      installing: false,
      manualCommand: null,
      state: "Not installed",
      tone: "quiet",
    });
  });

  it("falls back to the Runner's guidance where it cannot install here", () => {
    expect(
      engineInstallView({
        allowed: false,
        install: { manualCommand: "curl x | bash", status: "available" },
        unavailableReason: "Install it from https://example.com",
      }),
    ).toMatchObject({
      detail: "Install it from https://example.com",
      install: null,
      manualCommand: "curl x | bash",
    });
  });

  it("keeps a failed install's detail beside Retry and the command", () => {
    expect(
      engineInstallView({
        allowed: true,
        install: { detail: "curl is missing.", manualCommand: "curl x | bash", status: "failed" },
        unavailableReason: null,
      }),
    ).toMatchObject({
      detail: "curl is missing.",
      install: { label: "Retry install" },
      manualCommand: "curl x | bash",
      state: "Install failed",
      tone: "bad",
    });
  });

  it("shows progress while installing", () => {
    expect(
      engineInstallView({
        allowed: true,
        install: { status: "available" },
        pending: true,
        unavailableReason: null,
      }),
    ).toMatchObject({ install: null, installing: true, state: "Installing…" });
  });
});

describe("engineUpdateRequest", () => {
  it("never names automatic updates on a plain update", () => {
    const request = engineUpdateRequest({ driverKind: "codex", environmentId: "env" });
    expect(request).toMatchObject({
      driverKind: "codex",
      environmentId: "env",
      type: "harness.update",
    });
    expect(request).not.toHaveProperty("automaticUpdates");
  });

  it("sends the switch's value, true or false, with its own idempotency key", () => {
    for (const automaticUpdates of [true, false]) {
      const request = engineUpdateRequest({
        automaticUpdates,
        driverKind: "codex",
        environmentId: "env",
      });
      expect(request.automaticUpdates).toBe(automaticUpdates);
      expect(request.idempotencyKey).toMatch(
        new RegExp(`^harness-automatic-updates:env:codex:${automaticUpdates}:`),
      );
    }
  });
});

describe("engineUpdatesAllowed", () => {
  it("needs the Host's update capability, a connected computer and a person who manages it", () => {
    const here = { connected: true, harnessAuthenticationAllowed: true };
    expect(engineUpdatesAllowed(here, true)).toBe(true);
    expect(engineUpdatesAllowed(here, false)).toBe(false);
    expect(engineUpdatesAllowed({ ...here, connected: false }, true)).toBe(false);
    expect(engineUpdatesAllowed({ ...here, harnessAuthenticationAllowed: false }, true)).toBe(
      false,
    );
  });
});
