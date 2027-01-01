import { harnessCatalog, harnessKinds, ThreadAccessModeSchema } from "@opensteer/core";
import type { HarnessInstallation, HarnessSourceDescriptor } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  accountCreateRequest,
  addAccountComplete,
  aiAccountsSummary,
  aiEngineAccountLine,
  aiEngineAccountRow,
  aiEngineActions,
  automaticUpdatesRequest,
  automaticUpdatesView,
  endpointAccountName,
  engineGroups,
  engineInstalled,
  engineStatus,
  engineUpdateRequest,
  engineUpdatesAllowed,
  formatCatalogCheckedAge,
  formatCatalogFreshnessLabel,
  isDefaultAccount,
  normalizeAccountUrl,
  shortEngineVersion,
  type EngineGroup,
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
      ...[
        "grok",
        "antigravity",
        "muse",
        "opencode",
        "pi",
        "cursor",
        "copilot",
        "kiro",
        "fx",
        "acp",
      ].map((driverKind): HarnessDriverSummary => ({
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
      })),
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
      copilot: "Install GitHub Copilot CLI",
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
      managedRuntime: { label: "Kept up to date by Opensteer", version: "1.5.31" },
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

  it("keeps the included account managed even when the catalog is missing or stale", () => {
    const own = { ...profile, driverKind: "pi", sourceId: "anthropic", isDefault: false };
    const input = { environment, catalog: undefined, setupOpenable: true };
    const managed = { ...own, includedAi: "managed" as const };
    for (const catalog of [undefined, preparing, ready([model("sample")])]) {
      const actions = aiEngineActions({ ...input, catalog, profile: managed });
      expect(labels(actions)).toEqual({ menu: [], primary: null });
    }
    expect(labels(aiEngineActions({ ...input, profile: own })).menu).toEqual([
      "refresh-models",
      "make-default",
      "rename",
      "toggle-enabled",
      "remove",
    ]);
  });

  it("offers Turn off once the included account ends, even offline, and never Turn on", () => {
    const ended = {
      ...profile,
      driverKind: "pi",
      sourceId: "anthropic",
      includedAi: "ended" as const,
    };
    const input = { environment, profile: ended, catalog: undefined, setupOpenable: true };
    const actions = (changes: Partial<Parameters<typeof aiEngineActions>[0]>) =>
      aiEngineActions({ ...input, ...changes });
    expect(labels(actions({}))).toEqual({ menu: ["toggle-enabled", "remove"], primary: null });
    expect(isDefaultAccount(ended)).toBe(false);
    expect(
      aiAccountsSummary({ ...environment, harnessCatalogs: [ready([model("sample")])] }, [ended])
        .label,
    ).toBe("No accounts connected");
    expect(actions({ environment: { ...environment, connected: false } }).menu).toEqual([
      { id: "toggle-enabled", label: "Turn off" },
    ]);
    expect(labels(actions({ profile: { ...ended, enabled: false } })).menu).toEqual(["remove"]);
    expect(labels(actions({ profile: { ...ended, includedAi: "removable" } })).menu).toEqual([
      "remove",
    ]);
    expect(
      actions({ environment: { ...environment, harnessAuthenticationAllowed: false } }).menu,
    ).toEqual([]);
    expect(
      aiEngineAccountRow({ ...input, engineName: "Pi", source: null, unavailableReason: null })
        .line,
    ).toMatch(/included ai.*(ended|unavailable)/i);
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
    const refused = aiEngineActions({ ...input, setupOpenable: true });
    const offline = aiEngineActions({
      ...input,
      environment: { ...environment, connected: false, status: "disconnected" },
      setupOpenable: true,
    });
    expect(offline.primary).toBeNull();
    expect(offline.menu.map(({ id }) => id)).not.toContain("sign-in");
    const offlineReady = aiEngineActions({
      catalog,
      environment: { ...environment, connected: false, status: "disconnected" },
      profile,
      setupOpenable: true,
      source: null,
    });
    expect(offlineReady.menu.map(({ id }) => id)).not.toContain("sign-in");
    expect(refused.primary).toEqual({ id: "sign-in", label: "Sign in again" });
    expect(labels(refused).menu).not.toContain("sign-in");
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

  it("says whose account it was before a move, until somebody is signed in", () => {
    const line = (accountLabel: string | null, connected = accountLabel !== null) => {
      const { name, line } = aiEngineAccountRow({
        catalog: {
          ...ready([model("sample")]),
          connections: connected
            ? [{ ...(accountLabel ? { accountLabel } : {}), status: "connected" }]
            : [],
          setupMethods: [{ connectionSlot: "primary", kind: "browser", label: "Plan" }],
          status: connected ? "ready" : "authentication-required",
        } as never,
        engineName: "OpenCode",
        environment,
        profile: { ...profile, name: "Work", wasSignedInAs: "me@example.test" },
        source: null,
        unavailableReason: null,
      });
      expect(name).toBe("Work");
      return line;
    };
    expect(line(null)).toBe("Before the move: me@example.test");
    expect(line("other@example.test")).toBe("other@example.test");
    expect(line("me@example.test")).toBe("me@example.test");
    expect(line(null, true)).toBeNull();
  });

  it("offers a working account to sign in again, first in its menu", () => {
    const method = { connectionSlot: "primary", kind: "browser", label: "Plan", methodId: "plan" };
    const signable = (catalog: ReturnType<typeof ready>, setupOpenable = true) =>
      aiEngineActions({
        catalog: { ...catalog, setupMethods: [method] } as typeof catalog,
        environment,
        profile,
        setupOpenable,
      });
    const working = signable(ready([model("sample")]));
    expect(working.primary).toBeNull();
    expect(working.menu[0]).toEqual({ id: "sign-in", label: "Sign in again" });

    // Never signed in: the button says so, and the menu does not repeat it.
    const fresh = signable({ ...ready([]), status: "authentication-required" } as never);
    expect(fresh.primary).toEqual({ id: "sign-in", label: "Sign in" });
    expect(labels(fresh).menu).not.toContain("sign-in");

    // Nothing to sign in with, nowhere to do it, or a computer still reading the account.
    for (const actions of [
      aiEngineActions({ catalog: ready([]), environment, profile, setupOpenable: true }),
      signable(ready([]), false),
      signable(preparing),
      aiEngineActions({
        catalog: { ...ready([]), setupMethods: [method] } as never,
        environment,
        profile: { ...profile, enabled: false },
        setupOpenable: true,
      }),
    ])
      expect(labels(actions).menu).not.toContain("sign-in");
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

it("sums up a computer's accounts in one line", () => {
  const account = (id: string, changes: Partial<HarnessSummary> = {}) =>
    ({ enabled: true, environmentId: "one", id, ...changes }) as HarnessSummary;
  const summary = (
    statuses: Record<string, string>,
    accounts: readonly HarnessSummary[] = Object.keys(statuses).map((id) => account(id)),
  ) =>
    aiAccountsSummary(
      {
        harnessCatalogs: Object.entries(statuses).map(([harnessInstanceId, status]) => ({
          harnessInstanceId,
          status,
        })),
        id: "one",
      } as unknown as EnvironmentSummary,
      accounts,
    );
  expect(summary({ a: "ready", b: "ready" })).toEqual({ attention: false, label: "2 connected" });
  expect(
    summary({ a: "ready", b: "authentication-required", c: "authentication-required" }),
  ).toEqual({ attention: true, label: "1 connected · 2 need sign-in" });
  expect(summary({ a: "ready" }, [account("a", { reportedSignedOut: true })])).toEqual({
    attention: true,
    label: "1 sign-in expired",
  });
  // One line has room for one count: an expired sign-in is one more to sign in.
  expect(
    summary({ a: "ready", b: "authentication-required" }, [
      account("a", { reportedSignedOut: true }),
      account("b"),
    ]).label,
  ).toBe("2 need sign-in");
  // Another computer's account and one that is turned off say nothing about this one.
  expect(
    summary({ a: "authentication-required", b: "authentication-required" }, [
      account("a", { environmentId: "two" }),
      account("b", { enabled: false }),
    ]),
  ).toEqual({ attention: false, label: "No accounts connected" });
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

describe("an engine's status line", () => {
  const here = { connected: true, harnessAuthenticationAllowed: true };
  const engine = (overrides: Partial<EngineGroup> = {}): EngineGroup => ({
    addable: true,
    driverKind: "claude",
    engineName: "Claude Code",
    install: null,
    installation: null,
    profiles: [],
    sources: [],
    unavailableReason: null,
    ...overrides,
  });
  const installed = (
    installation: Partial<HarnessInstallation> & Pick<HarnessInstallation, "update">,
  ) =>
    engine({
      installation: { latestVersion: "2.1.350", scope: "all", version: "2.1.348", ...installation },
    });
  const status = (
    group: EngineGroup,
    options: { readonly allowed?: boolean; readonly pending?: "install" | "update" } = {},
  ) =>
    engineStatus({
      engine: group,
      environment: { ...here, harnessAuthenticationAllowed: options.allowed ?? true },
      pending: options.pending ?? null,
    });

  it.each([
    ["available", "Update available", "accent", "2.1.350", "Update"],
    ["current", "Up to date", "ok", null, null],
    ["succeeded", "Updated", "ok", null, null],
    ["updating", "Updating to 2.1.350…", "accent", null, null],
    ["unknown", null, "quiet", null, "Check for updates"],
    ["failed", "Update failed", "bad", null, "Try again"],
    ["manual", "Update available", "accent", "2.1.350", null],
  ] as const)(
    "reads %s as one state, one version and at most one step",
    (update, label, tone, next, action) => {
      const view = status(installed({ update }));
      expect(view).toMatchObject({ label, tone, version: { current: "2.1.348", next } });
      expect(view.action?.label ?? null).toBe(action);
    },
  );

  it("names the engine and the version in the update's accessible label, and leads only when something is new", () => {
    expect(status(installed({ update: "available" })).action).toEqual({
      accessibleLabel: "Update Claude Code to 2.1.350",
      kind: "update",
      label: "Update",
      prominent: true,
    });
    expect(status(installed({ latestVersion: null, update: "unknown" })).action).toMatchObject({
      accessibleLabel: "Check for Claude Code updates",
      prominent: false,
    });
  });

  it("offers no step where this person cannot update here", () => {
    for (const update of ["available", "unknown", "failed"] as const)
      expect(status(installed({ update }), { allowed: false }).action).toBeNull();
  });

  it("shows progress, not a second update, while one this screen sent is pending", () => {
    expect(status(installed({ update: "available" }), { pending: "update" })).toMatchObject({
      action: null,
      label: "Updating to 2.1.350…",
      version: { current: "2.1.348", next: null },
      working: true,
    });
  });

  it("keeps a failure's reason, and the command to run by hand in view", () => {
    expect(
      status(
        installed({
          detail: "The version did not change.",
          manualCommand: "npm i -g pkg@latest",
          update: "failed",
        }),
      ),
    ).toMatchObject({
      detail: "The version did not change.",
      manual: { command: "npm i -g pkg@latest", lead: "Run this in Terminal", open: true },
    });
    expect(status(installed({ update: "failed" }))).toMatchObject({
      detail: "The update didn’t finish.",
      manual: null,
    });
  });

  it("explains how to update a copy another tool installed only while it may be behind", () => {
    const manual = { manualCommand: "brew upgrade codex", update: "manual" } as const;
    expect(status(installed(manual)).manual).toEqual({
      command: "brew upgrade codex",
      label: "How to update",
      lead: "Run this in Terminal",
      open: false,
      url: null,
    });
    expect(status(installed({ ...manual, latestVersion: "2.1.348" }))).toMatchObject({
      label: "Up to date",
      manual: null,
      tone: "ok",
    });
    expect(
      status(
        installed({ ...manual, detail: "Update this engine with mise.", latestVersion: null }),
      ),
    ).toMatchObject({
      label: "Updated outside Opensteer",
      manual: { command: "brew upgrade codex", lead: "Update this engine with mise." },
      tone: "quiet",
    });
  });

  it("does not offer to downgrade a newer manual installation", () => {
    expect(
      status(
        installed({
          latestVersion: "2.0.0-R2",
          manualCommand: "install old-version",
          update: "manual",
          version: "2.0.0-R10",
        }),
      ),
    ).toMatchObject({ label: "Up to date", manual: null, version: { next: null } });
  });

  it("shortens a build hash, keeps a pre-release, and keeps the full version for a tooltip", () => {
    expect(shortEngineVersion("1.5.32-04ad7186")).toBe("1.5.32");
    expect(shortEngineVersion("2026.09.15-d2fe57e")).toBe("2026.09.15");
    expect(shortEngineVersion("1.0.0+build.7")).toBe("1.0.0");
    expect(shortEngineVersion("2.0.0-beta.1")).toBe("2.0.0-beta.1");
    expect(shortEngineVersion("2.0.0-R10")).toBe("2.0.0-R10");
    expect(
      status(installed({ latestVersion: null, update: "unknown", version: "2026.09.15-d2fe57e" })),
    ).toMatchObject({ fullVersion: "2026.09.15-d2fe57e", version: { current: "2026.09.15" } });
  });

  it("shows the person's own CLI rather than Opensteer's copy when there are both", () => {
    expect(
      status(
        engine({
          installation: {
            latestVersion: "0.166.0",
            scope: "ambient",
            update: "available",
            version: "0.163.0",
          },
          managedRuntime: { label: "Included with Opensteer", version: "0.178.0" },
        }),
      ),
    ).toMatchObject({
      label: "Update available",
      version: { current: "0.163.0", next: "0.166.0" },
    });
    expect(
      status(
        engine({
          managedRuntime: { label: "Kept up to date by Opensteer", version: "1.5.32-04ad7186" },
        }),
      ),
    ).toMatchObject({
      action: null,
      label: "Kept up to date by Opensteer",
      tone: "ok",
      version: { current: "1.5.32", next: null },
    });
  });

  it("carries the model hint through, once", () => {
    expect(
      status(
        installed({ modelUpdateHint: "Update to use the newest models.", update: "available" }),
      ).modelHint,
    ).toBe("Update to use the newest models.");
  });

  describe("for an engine that isn't installed", () => {
    const missing = (install: EngineGroup["install"], driverKind = "grok") =>
      engine({
        addable: false,
        driverKind,
        engineName: driverKind === "grok" ? "Grok" : "Cursor",
        install,
        unavailableReason: "Its CLI is not installed on this computer.",
      });

    it("offers Install where Opensteer can install it, in place of the Runner's sentence", () => {
      expect(
        status(missing({ manualCommand: "curl x | bash", status: "available" }, "cursor")),
      ).toMatchObject({
        action: {
          accessibleLabel: "Install Cursor",
          kind: "install",
          label: "Install",
          prominent: false,
        },
        detail: "Opensteer can install it on this computer.",
        manual: null,
      });
    });

    it("says how to install it by hand where Opensteer can't, with the command or the makers' page", () => {
      expect(
        engineStatus({
          engine: missing({ manualCommand: "curl x | bash", status: "available" }, "cursor"),
          environment: { connected: false, harnessAuthenticationAllowed: true },
        }),
      ).toMatchObject({
        action: null,
        manual: { command: "curl x | bash", label: "How to install", url: null },
      });
      expect(
        engineStatus({
          engine: missing({ detail: "Install Grok from its website.", status: "manual" }),
          environment: { connected: true, harnessAuthenticationAllowed: false },
        }),
      ).toMatchObject({
        detail: "Install it yourself. Opensteer finds it within a minute.",
        label: "Not installed",
        manual: { command: null, lead: "Install Grok from its website.", url: "https://x.ai/cli" },
      });
    });

    it("keeps a failed install's reason beside Try again and the command", () => {
      expect(
        status(
          missing(
            { detail: "curl is missing.", manualCommand: "curl x | bash", status: "failed" },
            "cursor",
          ),
        ),
      ).toMatchObject({
        action: { label: "Try again", prominent: true },
        detail: "curl is missing.",
        label: "Install failed",
        manual: { command: "curl x | bash", open: true },
        tone: "bad",
      });
    });

    it("shows progress while installing", () => {
      expect(
        status(missing({ status: "available" }, "cursor"), { pending: "install" }),
      ).toMatchObject({ action: null, label: "Installing…", working: true });
    });

    it("is listed with the installed engines only once it is installed or holds an account", () => {
      expect(engineInstalled(missing({ status: "manual" }))).toBe(false);
      expect(engineInstalled(engine())).toBe(true);
      expect(
        engineInstalled({ ...missing({ status: "manual" }), profiles: [{} as HarnessSummary] }),
      ).toBe(true);
      // An engine too old to run is still installed: updating it is the way forward.
      expect(
        engineInstalled({
          ...missing(null),
          installation: {
            latestVersion: "2.0.0",
            scope: "all",
            update: "available",
            version: "1.0.0",
          },
        }),
      ).toBe(true);
    });
  });
});

describe("automatic engine updates", () => {
  const here = {
    can: { automaticEngineUpdates: true as const, executeTasks: true },
    connected: true,
    harnessAuthenticationAllowed: true,
  };
  const engine = (engineName: string, automaticUpdates?: boolean): EngineGroup => ({
    addable: true,
    driverKind: engineName.toLowerCase(),
    engineName,
    install: null,
    installation: {
      latestVersion: "1.0.0",
      scope: "all",
      update: "current",
      version: "1.0.0",
      ...(automaticUpdates === undefined ? {} : { automaticUpdates }),
    },
    profiles: [],
    sources: [],
    unavailableReason: null,
  });

  it("is one switch for the computer, shown only where some engine can update by itself", () => {
    expect(
      automaticUpdatesView({
        engines: [engine("Cursor")],
        environment: here,
      }),
    ).toBeNull();
    expect(
      automaticUpdatesView({
        engines: [engine("Codex", false), engine("Cursor"), engine("Claude Code", false)],
        environment: here,
      }),
    ).toEqual({
      changeable: true,
      description:
        "When a new version of Codex or Claude Code comes out, Opensteer waits a day, then updates it while no agent is working.",
      enabled: false,
      title: "Update engines automatically",
    });
  });

  it("names three or more engines as a list", () => {
    expect(
      automaticUpdatesView({
        engines: [engine("Codex", true), engine("Claude Code", true), engine("Grok", true)],
        environment: here,
      })?.description,
    ).toMatch(/^When a new version of Codex, Claude Code or Grok comes out,/u);
  });

  it("is absent where the computer or its Home predates the one preference", () => {
    // An older Runner reports a per-engine value, and an older Home offers no
    // way to set the computer's, so neither shows a switch it can't keep.
    expect(
      automaticUpdatesView({
        engines: [engine("Codex", true)],
        environment: { ...here, can: { executeTasks: true } },
      }),
    ).toBeNull();
  });

  it("shows the value it sent until the snapshot catches up", () => {
    expect(
      automaticUpdatesView({
        engines: [engine("Codex", false)],
        environment: here,
        pending: true,
      }),
    ).toMatchObject({ changeable: true, enabled: true });
  });

  it("can't be changed while the computer is offline or the person doesn't manage it", () => {
    for (const environment of [
      { ...here, connected: false },
      { ...here, harnessAuthenticationAllowed: false },
    ])
      expect(
        automaticUpdatesView({
          engines: [engine("Codex", true)],
          environment,
        }),
      ).toMatchObject({ changeable: false, enabled: true });
  });

  it("sends the switch's value with its own idempotency key, apart from updating an engine", () => {
    for (const enabled of [true, false]) {
      const request = automaticUpdatesRequest({ enabled, environmentId: "env" });
      expect(request).toMatchObject({
        enabled,
        environmentId: "env",
        type: "harness.automaticUpdates.set",
      });
      expect(request.idempotencyKey).toMatch(
        new RegExp(`^harness-automatic-updates:env:${enabled}:`),
      );
    }
    expect(engineUpdateRequest({ driverKind: "codex", environmentId: "env" })).toMatchObject({
      driverKind: "codex",
      environmentId: "env",
      type: "harness.update",
    });
  });
});

describe("engineUpdatesAllowed", () => {
  it("needs a connected computer and a person who manages it", () => {
    const here = { connected: true, harnessAuthenticationAllowed: true };
    expect(engineUpdatesAllowed(here)).toBe(true);
    expect(engineUpdatesAllowed({ ...here, connected: false })).toBe(false);
    expect(engineUpdatesAllowed({ ...here, harnessAuthenticationAllowed: false })).toBe(false);
  });
});

describe("normalizeAccountUrl", () => {
  it("appends /v1 only for model-server sources and preserves cloud/gateway URLs", () => {
    const modelServer: HarnessSourceDescriptor = {
      fields: [{ id: "baseUrl", kind: "url", label: "Address" }],
      kind: "compatible-endpoint",
      label: "Local server",
      modelSettings: true,
      quota: "none",
      sourceId: "openai-compatible",
      stateKinds: ["isolated"],
    };
    const foundry: HarnessSourceDescriptor = {
      fields: [{ id: "baseUrl", kind: "url", label: "Endpoint" }],
      kind: "cloud-identity",
      label: "Azure AI Foundry",
      quota: "none",
      sourceId: "foundry",
      stateKinds: ["isolated"],
    };
    const anthropicGateway: HarnessSourceDescriptor = {
      fields: [{ id: "baseUrl", kind: "url", label: "Base URL" }],
      kind: "compatible-endpoint",
      label: "Anthropic-compatible",
      quota: "none",
      sourceId: "anthropic-compatible",
      stateKinds: ["isolated"],
    };
    const codexCompatible: HarnessSourceDescriptor = {
      fields: [{ id: "baseUrl", kind: "url", label: "Base URL" }],
      kind: "compatible-endpoint",
      label: "OpenAI-compatible",
      quota: "none",
      sourceId: "openai-compatible",
      stateKinds: ["isolated"],
    };
    expect(normalizeAccountUrl(modelServer, "http://127.0.0.1:11434")).toBe(
      "http://127.0.0.1:11434/v1",
    );
    expect(normalizeAccountUrl(codexCompatible, "localhost:8080")).toBe("http://localhost:8080/v1");
    expect(normalizeAccountUrl(foundry, "https://contoso.services.ai.azure.com///")).toBe(
      "https://contoso.services.ai.azure.com",
    );
    expect(normalizeAccountUrl(foundry, "contoso.services.ai.azure.com")).toBe(
      "https://contoso.services.ai.azure.com",
    );
    expect(normalizeAccountUrl(anthropicGateway, "localhost:8080/anthropic/")).toBe(
      "http://localhost:8080/anthropic",
    );
    expect(normalizeAccountUrl(anthropicGateway, "https://proxy.example.com/anthropic/")).toBe(
      "https://proxy.example.com/anthropic",
    );
  });
});

describe("formatCatalogCheckedAge and formatCatalogFreshnessLabel", () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");

  it("never outputs 0m ago between 45s and 59s", () => {
    expect(formatCatalogCheckedAge("2026-12-19T11:59:10.000Z", now)).toBe("Just now");
    expect(formatCatalogCheckedAge("2026-12-19T11:59:01.000Z", now)).toBe("Just now");
    expect(formatCatalogCheckedAge("2026-12-19T11:59:00.000Z", now)).toBe("1m ago");
  });

  it("reports retained catalogs honestly against lastReadyAt instead of capturedAt", () => {
    expect(
      formatCatalogFreshnessLabel(
        {
          capturedAt: "2026-12-19T11:59:55.000Z",
          lastReadyAt: "2026-12-19T11:45:00.000Z",
          retained: true,
        },
        now,
      ),
    ).toBe("Saved models · from 15m ago");
    expect(
      formatCatalogFreshnessLabel(
        {
          capturedAt: "2026-12-19T11:58:00.000Z",
          lastReadyAt: "2026-12-19T11:58:00.000Z",
          retained: false,
        },
        now,
      ),
    ).toBe("Checked 2m ago");
  });
});
