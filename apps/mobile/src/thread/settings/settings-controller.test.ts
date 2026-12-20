import {
  HarnessAccentColorSchema,
  ThreadAccessModeSchema,
  type ExecutionPreferences,
} from "@opensteer/core";
import {
  FAVORITES_BROWSER_ID,
  routePreferenceEntry,
  type ThreadPlacementOption,
  type ThreadSummary,
} from "@opensteer/client/host";
import type { HarnessModelDescriptor } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { accentChoices, accentColorValue, brandMark } from "./provider-brand.js";
import {
  buildThreadModelPicker,
  settingsDisabledReason,
  type ThreadModelPicker,
  type ThreadModelPickerInput,
} from "./settings-controller.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios" }, StyleSheet: { hairlineWidth: 1 } }));

const noPreferences: ExecutionPreferences = {
  accessMode: "approval-required",
  favorites: [],
  hiddenModels: [],
  history: [],
};

function model(
  providerId: string,
  modelId: string,
  displayName: string,
  options: HarnessModelDescriptor["options"] = [],
): HarnessModelDescriptor {
  return { displayName, isDefault: false, modelId, options, providerId } as HarnessModelDescriptor;
}

function placement(input: {
  readonly account: string;
  readonly available?: boolean;
  readonly continuationKey?: string;
  readonly driver?: string;
  readonly environment?: string;
  readonly harness: string;
  readonly models: readonly HarnessModelDescriptor[];
  readonly providerAccount?: string;
}): ThreadPlacementOption {
  const available = input.available ?? true;
  return {
    accessModes: [...ThreadAccessModeSchema.options],
    accountName: input.account,
    availability: available ? "configured" : "disconnected",
    available,
    continuationIdentity:
      input.continuationKey === undefined
        ? null
        : { continuationKey: input.continuationKey, driverKind: input.driver ?? "codex" },
    defaultAccount: input.harness === "primary",
    detail: available ? "Ready" : "This work location is not connected",
    driverKind: input.driver ?? "codex",
    engineName: input.driver === "claude" ? "Claude Code" : "Codex",
    environmentId: input.environment ?? "main",
    environmentKind: "main",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: input.harness,
    modelSelection: {
      modelId: input.models[0]?.modelId ?? "unavailable",
      options: {},
      providerId: input.models[0]?.providerId ?? "unavailable",
    },
    models: input.models,
    observedConnections:
      input.providerAccount === undefined
        ? []
        : [
            {
              accountLabel: input.providerAccount,
              connectionSlot: "account",
              label: "Account",
              status: "connected",
            },
          ],
    setupAvailable: false,
    setupMethods: [],
    source: null,
    sourceId: "first-party",
    whereLabel: input.environment ?? "Main",
  } as ThreadPlacementOption;
}

function thread(
  current: HarnessModelDescriptor,
  overrides: Readonly<Record<string, unknown>> = {},
): ThreadSummary {
  return {
    accessMode: "approval-required",
    continuationIdentity: null,
    environmentId: "main",
    harnessInstanceId: "primary",
    harnessLabel: "Primary",
    id: "thread-1",
    modelLabel: current.displayName,
    modelSelection: { modelId: current.modelId, options: {}, providerId: current.providerId },
    parentThreadId: null,
    pendingRequests: 0,
    runnerLabel: "Main",
    status: "idle",
    title: "Picker test",
    unread: false,
    updatedAt: "2026-09-16T12:00:00.000Z",
    purpose: "task",
    ...overrides,
  } as ThreadSummary;
}

function build(
  placements: readonly ThreadPlacementOption[],
  current: HarnessModelDescriptor,
  overrides: Partial<ThreadModelPickerInput> = {},
): ThreadModelPicker {
  return buildThreadModelPicker({
    placements,
    preferences: noPreferences,
    query: "",
    step: { kind: "engines" },
    subject: {
      kind: "thread",
      thread: thread(current, {
        providerSessionId: "session",
        continuationIdentity: { continuationKey: "current", driverKind: "codex" },
      }),
    },
    ...overrides,
  });
}

describe("Thread model picker", () => {
  const gpt = model("openai", "gpt", "GPT");
  const primary = placement({ account: "Primary", harness: "primary", models: [gpt] });
  const claude = placement({
    account: "Claude",
    harness: "claude",
    driver: "claude",
    models: [gpt],
  });
  it("signs in a signed-out account only where it offers a way to", () => {
    const signedOut = (setupAvailable: boolean, harnessAuthenticationAllowed = true) =>
      ({
        ...placement({ account: "Other", harness: "other", available: false, models: [gpt] }),
        availability: "authentication-required",
        harnessAuthenticationAllowed,
        setupAvailable,
      }) as ThreadPlacementOption;
    const action = (input: ThreadPlacementOption) =>
      build([primary, input], gpt).accounts.find((row) => row.placement === input)?.action.kind;
    expect(action(signedOut(true))).toBe("sign-in");
    expect(action(signedOut(false))).toBe("refresh");
    expect(action(signedOut(true, false))).toBe("blocked");
  });
  it("browses chips without changing the current selection", () => {
    const picker = build([primary, claude], gpt, {
      step: { kind: "engines", driverKind: "claude" },
    });
    expect(picker.menu.browsed?.driverKind).toBe("claude");
    expect(picker.currentRoute?.placement).toBe(primary);
    expect(picker.models.every((row) => !row.selected)).toBe(true);
    expect(picker.options).toEqual([]);
  });
  it("searches all AIs with engine and account details", () => {
    const picker = build([primary, claude], gpt, { query: "GPT" });
    expect(picker.models).toHaveLength(2);
    expect(picker.models[1]?.detail).toContain("Claude");
  });
  it("keeps unavailable choices visible without silently replacing them", () => {
    const offline = { ...primary, available: false, detail: "Offline" };
    const picker = build([offline, claude], gpt);
    expect(picker.unavailableCurrent?.detail).toBe("Offline");
    expect(picker.menu.blocked).toBe(offline);
    expect(picker.models).toEqual([]);
    expect(picker.accounts[0]?.selected).toBe(true);
  });
  it("marks incompatible models as starting fresh", () => {
    const picker = build(
      [
        primary,
        placement({
          account: "Claude",
          harness: "claude",
          driver: "claude",
          continuationKey: "other",
          models: [gpt],
        }),
      ],
      gpt,
      {
        step: {
          kind: "engines",
          driverKind: claude.driverKind as import("@opensteer/core").HarnessId,
        },
      },
    );
    expect(picker.models[0]?.detail).toContain("Transfers context");
  });
  it("uses shared ladder and switch settings", () => {
    const configured = model("openai", "gpt", "GPT", [
      {
        type: "select",
        id: "effort",
        label: "Reasoning",
        defaultValue: "auto",
        values: [
          { value: "auto", label: "Default" },
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
      },
      { type: "toggle", id: "fast", label: "Fast", defaultValue: false },
    ]);
    const picker = build([{ ...primary, models: [configured] }], configured);
    expect(picker.options).toMatchObject([
      { kind: "ladder", step: null, automatic: { label: "Default" } },
      { kind: "switch", on: false },
    ]);
  });
  it("disables changes for ownership, archived threads and connectivity, never for a reply", () => {
    expect(
      settingsDisabledReason({
        canRespond: true,
        mutationOwner: "settings",
        kind: "thread",
        thread: thread(gpt),
      }),
    ).toBe("Updating thread settings…");
    // A reply in progress keeps its settings, so a change waits for nothing.
    for (const purpose of ["task", "voice"] as const)
      expect(
        settingsDisabledReason({
          canRespond: true,
          mutationOwner: null,
          kind: "thread",
          thread: thread(gpt, { purpose }),
        }),
      ).toBeNull();
    expect(
      settingsDisabledReason({
        canRespond: true,
        mutationOwner: "message",
        kind: "thread",
        thread: thread(gpt),
      }),
    ).toContain("pending message");
    expect(
      settingsDisabledReason({
        canRespond: true,
        mutationOwner: "request",
        kind: "thread",
        thread: thread(gpt),
      }),
    ).toContain("response");
    expect(
      settingsDisabledReason({
        canRespond: true,
        mutationOwner: null,
        kind: "thread",
        thread: thread(gpt, { status: "archived" }),
      }),
    ).toBe("This thread is archived.");
    expect(settingsDisabledReason({ canRespond: true, kind: "draft" })).toBeNull();
    expect(settingsDisabledReason({ canRespond: false, kind: "draft" })).toBe(
      "Reconnect to choose thread settings.",
    );
  });
});

describe("Thread model picker sections", () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const behind = (subProviderId: string, modelId: string, more: object = {}) =>
    ({ ...model("fx", modelId, modelId), subProviderId, ...more }) as HarnessModelDescriptor;
  const direct = model("fx", "direct", "Direct");
  const gateway = [
    behind("vercel", "gateway-new", { releasedAt: "2026-12-16" }),
    behind("vercel", "gateway-old", { isLegacy: true }),
  ];
  const account = {
    ...placement({
      account: "fx",
      driver: "fx",
      harness: "primary",
      models: [direct, behind("openai", "gpt-fx"), ...gateway],
    }),
    defaultAlias: { label: "Default (Direct)", modelId: "direct", providerId: "fx" },
    subProviders: [
      { id: "openai", label: "OpenAI" },
      { id: "vercel", label: "Vercel AI Gateway" },
      {
        id: "xai",
        label: "xAI",
        setupMethodId: "xai-key",
        unavailableReason: "Run fx login xai to use these models.",
      },
    ],
  } as unknown as ThreadPlacementOption;
  const sections = (overrides: Partial<ThreadModelPickerInput> = {}) =>
    build([account], direct, { now, ...overrides }).sections;

  it("lists the engine's default first, then one section per provider in its order", () => {
    expect(sections().map(({ key }) => key)).toEqual([
      "models",
      "provider:openai",
      "provider:vercel",
      "provider:xai",
    ]);
    const [models] = sections();
    expect(models!.rows.map(({ title }) => title)).toEqual(["Default (Direct)", "Direct"]);
    // It stands for whatever the default is, so it is not a model to star.
    expect(models!.rows.map(({ alias }) => alias)).toEqual([true, false]);
  });

  it("checks the model in force once, never its default alias too", () => {
    const picker = build([account], direct, { now });
    expect(picker.models.filter(({ selected }) => selected)).toMatchObject([
      { alias: false, title: "Direct" },
    ]);
  });

  it("opens the provider in use, and after a tap exactly the ones opened by hand", () => {
    const open = (picker: readonly { expanded: boolean; key: string }[]) =>
      picker.filter(({ expanded }) => expanded).map(({ key }) => key);
    const inUse = build([account], gateway[0]!, { now }).sections;
    expect(open(inUse)).toEqual(["models", "provider:vercel"]);
    expect(open(sections({ expandedProviders: new Set(["openai"]) }))).toEqual([
      "models",
      "provider:openai",
    ]);
    expect(open(sections({ expandedProviders: new Set() }))).toEqual(["models"]);
  });

  it("keeps a signed-out provider listed, with why and the sign-in that fixes it", () => {
    const signedOut = sections({ expandedProviders: new Set(["xai"]) }).at(-1)!;
    expect(signedOut.provider).toMatchObject({
      label: "xAI",
      setupMethodId: "xai-key",
      unavailableReason: "Run fx login xai to use these models.",
    });
    expect(signedOut.expanded).toBe(false);
    const locked = { ...account, harnessAuthenticationAllowed: false };
    expect(build([locked], direct, { now }).sections.at(-1)!.provider?.setupMethodId).toBeNull();
  });

  it("holds older models behind their own section's count, and marks a week-old one new", () => {
    const expandedProviders = new Set(["vercel"]);
    const picker = build([account], direct, { expandedProviders, now });
    const vercel = picker.sections.find(({ key }) => key === "provider:vercel")!;
    expect(vercel.older.map(({ title }) => title)).toEqual(["gateway-old"]);
    expect(vercel.rows.map(({ title, isNew }) => [title, isNew])).toEqual([["gateway-new", true]]);
    expect(picker.models.some(({ title }) => title === "gateway-old")).toBe(false);
    const shown = build([account], direct, {
      expandedProviders,
      now,
      olderShown: new Set(["provider:vercel"]),
    });
    expect(shown.models.some(({ title }) => title === "gateway-old")).toBe(true);
  });

  it("holds an engine's own older models back where it has no providers", () => {
    const old = { ...model("openai", "old", "Old"), isLegacy: true };
    const plain = placement({ account: "P", harness: "primary", models: [direct, old] });
    const [only] = build([plain], direct, { now }).sections;
    expect(only).toMatchObject({ key: "models", olderShown: false, provider: null });
    expect(only!.older.map(({ title }) => title)).toEqual(["Old"]);
    // The one in force is never folded away.
    expect(build([plain], old, { now }).sections[0]!.rows.map(({ title }) => title)).toContain(
      "Old",
    );
  });

  it("stars a model, lists the starred ones under Favorites, and drops hidden ones", () => {
    const entry = routePreferenceEntry({ model: direct, placement: account });
    const preferences = { ...noPreferences, favorites: [entry] };
    const picker = build([account], direct, {
      now,
      preferences,
      step: { kind: "engines", driverKind: FAVORITES_BROWSER_ID },
    });
    expect(picker.menu.browsingFavorites).toBe(true);
    expect(picker.models).toMatchObject([{ favorite: true, title: "Direct" }]);
    // With nothing starred there is no such page, so the picker stays on an AI.
    expect(
      build([account], direct, {
        step: { kind: "engines", driverKind: FAVORITES_BROWSER_ID },
      }).menu.browsed?.driverKind,
    ).toBe("fx");
    const hidden = routePreferenceEntry({ model: gateway[0]!, placement: account });
    expect(
      sections({
        expandedProviders: new Set(["vercel"]),
        preferences: { ...noPreferences, hiddenModels: [hidden] },
      }).find(({ key }) => key === "provider:vercel")!.rows,
    ).toEqual([]);
  });

  it("works on preferences from a Home that has no favorites yet", () => {
    expect(build([account], direct, { preferences: { history: [] } }).models).not.toEqual([]);
  });

  it("shows the models of the account looked at, when an AI has several", () => {
    const other = placement({
      account: "Second",
      driver: "fx",
      harness: "second",
      models: [model("fx", "second-only", "Second only")],
    });
    const picker = build([account, other], direct, {
      step: {
        kind: "engines",
        driverKind: "fx",
        account: { environmentId: "main", harnessInstanceId: "second" },
      },
    });
    expect(picker.models.map(({ title }) => title)).toEqual(["Second only"]);
    expect(picker.currentRoute?.placement).toBe(account);
  });

  it("keeps models that need a newer engine out of the rows", () => {
    const picker = build(
      [
        {
          ...account,
          updateRequiredModels: [
            {
              displayName: "GPT-7",
              minVersion: "2.0",
              modelId: "gpt-7",
              providerId: "fx",
              reason: "Needs 2.0.",
            },
          ],
        } as unknown as ThreadPlacementOption,
      ],
      direct,
      { now },
    );
    expect(picker.menu.updateRequiredModels).toHaveLength(1);
    expect(picker.models.some(({ title }) => title === "GPT-7")).toBe(false);
  });
});

describe("what the account looked at needs", () => {
  const gpt = model("openai", "gpt", "GPT");
  const ready = placement({ account: "Primary", harness: "primary", models: [gpt] });
  const blocked = (overrides: Partial<ThreadPlacementOption>): ThreadPlacementOption => ({
    ...placement({
      account: "Other",
      available: false,
      driver: "claude",
      harness: "other",
      models: [],
    }),
    setupAvailable: true,
    whereLabel: "Studio Mac",
    ...overrides,
  });
  const recovery = (account: ThreadPlacementOption, query = "") =>
    build([ready, account], gpt, {
      query,
      step: { kind: "engines", driverKind: account.driverKind },
    }).recovery;

  it.each([
    ["authentication-required", true, true, "sign-in"],
    ["authentication-required", true, false, "refresh"],
    ["authentication-required", false, true, undefined],
    ["unavailable", true, true, "refresh"],
    ["unavailable", false, true, undefined],
    ["disconnected", true, true, undefined],
    ["disabled", true, true, undefined],
    ["missing", true, true, undefined],
  ] as const)(
    "names the computer of a %s account (manageable: %s, sign-in: %s) and offers %s",
    (availability, harnessAuthenticationAllowed, setupAvailable, kind) => {
      const account = blocked({ availability, harnessAuthenticationAllowed, setupAvailable });
      expect(recovery(account)).toMatchObject({ detail: account.detail, title: "Studio Mac" });
      expect(recovery(account)?.action?.kind).toBe(kind);
    },
  );

  it("offers sign-in for a ready account whose provider refused it, and keeps its models", () => {
    const refused = { ...ready, reportedSignedOut: true, setupAvailable: true };
    const picker = build([refused], gpt);
    expect(picker.recovery).toMatchObject({
      action: { kind: "sign-in", label: "Sign in" },
      detail: "Sign in required",
    });
    expect(picker.models.map(({ title }) => title)).toEqual(["GPT"]);
    expect(build([{ ...refused, setupAvailable: false }], gpt).recovery?.action?.label).toBe(
      "Check again",
    );
    expect(
      build([{ ...refused, harnessAuthenticationAllowed: false }], gpt).recovery?.action,
    ).toBeNull();
    expect(build([ready], gpt).recovery).toBeNull();
  });

  it("stays out of a search across every AI", () => {
    const account = blocked({ availability: "authentication-required" });
    expect(recovery(account)).not.toBeNull();
    expect(recovery(account, "gpt")).toBeNull();
    const refused = { ...ready, reportedSignedOut: true };
    expect(build([refused], gpt, { query: "gpt" }).recovery).toBeNull();
  });
});

describe("brands and accents", () => {
  it("has a mark for every engine, lab, gateway and cloud the product names", () => {
    for (const id of [
      "openai",
      "anthropic",
      "google",
      "xai",
      "meta",
      "cursor",
      "opencode",
      "fx",
      "kiro",
      "pi",
      "acp",
      "openrouter",
      "vercel",
      "groq",
      "github-copilot",
      "minimax",
      "moonshot",
      "mistral",
      "deepseek",
      "qwen",
      "zai",
      "aws",
      "bedrock",
      "azure",
      "foundry",
      "ollama",
    ])
      expect(brandMark(id)?.paths.length, id).toBeGreaterThan(0);
    expect(brandMark("bedrock")).toBe(brandMark("aws"));
    expect(brandMark("somebody-new")).toBeNull();
    // A name every object has is not a brand.
    expect(brandMark("constructor")).toBeNull();
  });

  it("draws every accent in a colour of its own, and none for an account without one", () => {
    expect(accentChoices.map(({ id }) => id).sort()).toEqual(
      [...HarnessAccentColorSchema.options].sort(),
    );
    expect(new Set(accentChoices.map(({ value }) => value)).size).toBe(accentChoices.length);
    expect(accentColorValue("ember")).toBe("#e6beb0");
    expect(accentColorValue(null)).toBeNull();
  });
});
