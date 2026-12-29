import { describe, expect, it } from "vitest";
import {
  ModelPreferenceEntrySchema,
  ModelSelectionSchema,
  ThreadAccessModeSchema,
} from "@opensteer/core";
import {
  HarnessDefaultModelAliasSchema,
  HarnessModelDescriptorSchema,
  HarnessUpdateRequiredModelSchema,
  type HarnessModelDescriptor,
} from "@opensteer/protocol";
import type { ExecutionSelection } from "./execution-preferences.js";
import {
  blockedPlacementRecovery,
  executionAccounts,
  executionMenu,
  FAVORITES_BROWSER_ID,
} from "./execution-menu.js";
import { selectionForModel, type ThreadPlacementOption } from "./thread-placement.js";

const now = Date.parse("2026-10-30T12:00:00Z");
const terra = model("gpt-6.1-terra", "GPT-6.1 Terra", "Smartest, for long and hard work");
const sol = model("gpt-6.1-sol", "GPT-6.1 Sol");
const opus = model("claude-opus-5-5", "Opus 5.5", undefined, "anthropic");

const codexPro = placement({
  accountLabel: "tim@example.com",
  driverKind: "codex",
  engineName: "Codex",
  id: "codex-pro",
  models: [terra, sol],
});
const claude = placement({
  driverKind: "claude",
  engineName: "Claude Code",
  id: "claude",
  models: [opus],
});
const cursor = placement({
  availability: "authentication-required",
  driverKind: "cursor",
  engineName: "Cursor",
  id: "cursor",
  models: [],
});
const onTerra = choose(codexPro, terra, { effort: "high" });

describe("execution menu", () => {
  it("opens on the AI in use, its account's models, and the settings of the model in force", () => {
    const menu = executionMenu({
      browsing: null,
      history: [],
      placements: [codexPro, claude, cursor],
      selection: onTerra,
    });
    expect(menu.engines).toEqual([
      expect.objectContaining({ name: "Codex", inUse: true }),
      expect.objectContaining({ name: "Claude Code", inUse: false }),
      expect.objectContaining({ name: "Cursor", note: "Sign in", heading: "Sign in to use" }),
    ]);
    expect(menu.browsed?.name).toBe("Codex");
    expect(menu.models.map((row) => [row.name, row.description, row.checked])).toEqual([
      ["GPT-6.1 Terra", "Smartest, for long and hard work", true],
      ["GPT-6.1 Sol", null, false],
    ]);
    expect(menu.settings).toEqual([expect.objectContaining({ kind: "ladder", step: 2 })]);
    expect(menu.blocked).toBeNull();
  });

  it("orders usable, sign-in and unavailable AIs with one heading per blocked group", () => {
    const unavailable = placement({
      availability: "unavailable",
      driverKind: "opencode",
      engineName: "OpenCode",
      id: "opencode",
      models: [],
    });
    const menu = executionMenu({
      browsing: null,
      history: [],
      placements: [unavailable, cursor, { ...codexPro, reportedSignedOut: true }, claude],
      selection: null,
    });
    expect(menu.engines.map(({ name, heading }) => [name, heading])).toEqual([
      ["Claude Code", undefined],
      ["Codex", "Sign in to use"],
      ["Cursor", undefined],
      ["OpenCode", "Unavailable"],
    ]);
    expect(menu.browsed?.name).toBe("Claude Code");
  });

  it("says at a free model's name what may become of what one writes", () => {
    const starter = placement({
      driverKind: "opencode",
      engineName: "OpenCode",
      id: "opencode",
      models: [
        model("big-pickle", "Big Pickle", undefined, "opencode"),
        model("hy4-flash-free", "Hy4.1 flash Free", "Quick", "opencode"),
      ],
    });
    const menu = executionMenu({
      browsing: null,
      history: [],
      placements: [starter],
      selection: null,
    });
    expect(menu.models.map((row) => row.description)).toEqual([
      "Free, from OpenCode. What you write may be used to improve it.",
      "Quick · Free, from OpenCode.",
    ]);
  });

  it("looks at another AI without touching the choice in force, and shows no settings there", () => {
    const menu = executionMenu({
      browsing: "claude",
      history: [],
      placements: [codexPro, claude],
      selection: onTerra,
    });
    expect(menu.browsed).toMatchObject({ inUse: false, name: "Claude Code" });
    expect(menu.models.map((row) => [row.name, row.checked])).toEqual([["Opus 5.5", false]]);
    expect(menu.settings).toEqual([]);
    expect(menu.current?.model.modelId).toBe("gpt-6.1-terra");
  });

  it("shows an eligible alternative to a refused default without overriding a person's choice", () => {
    const refused = { ...codexPro, automaticEligible: false };
    const other = { ...codexPro, harnessInstanceId: "second", defaultAccount: false };
    const input = {
      browsing: "codex",
      history: [],
      placements: [refused, other],
      selection: null,
    };
    expect(executionMenu(input).account).toBe(other);
    expect(executionMenu({ ...input, selection: onTerra }).account).toBe(refused);
    expect(executionMenu({ ...input, history: [onTerra] }).account).toBe(refused);
    expect(executionMenu({ ...input, placements: [refused] }).account).toBe(refused);
  });

  it("keeps an account that can no longer run as the one shown, so its reason and fix are what the person sees", () => {
    const signedOut = {
      ...codexPro,
      availability: "authentication-required",
      available: false,
    } as const;
    const menu = executionMenu({
      browsing: null,
      history: [],
      placements: [signedOut, claude],
      selection: onTerra,
    });
    expect(menu.browsed).toMatchObject({ inUse: true, name: "Codex", note: "Sign in" });
    expect(menu.blocked).toBe(signedOut);
    expect(menu.models).toEqual([]);
    expect(menu.current).toBeNull();
  });

  it("searches every AI and says where each match runs without duplicating the engine name", () => {
    const menu = executionMenu({
      browsing: null,
      history: [],
      placements: [codexPro, claude],
      query: "opus",
      selection: onTerra,
    });
    expect(menu.results?.map((row) => [row.name, row.description])).toEqual([
      ["Opus 5.5", "Claude Code"],
    ]);
  });

  it("supports favorites tab, sub-provider groups with signed-out hints, legacy fold, 7-day New badge, defaultAlias, updateRequiredModels, and hidden models", () => {
    const fxRecent = HarnessModelDescriptorSchema.parse({
      displayName: "Claude Opus 4.7",
      isDefault: true,
      modelId: "gateway/claude-opus-4-7",
      options: [],
      providerId: "anthropic",
      releasedAt: "2026-10-28",
      shortName: "Opus 4.7",
      subProviderId: "gateway",
    });
    const fxLegacy = HarnessModelDescriptorSchema.parse({
      displayName: "Claude Sonnet 3.5",
      isDefault: false,
      isLegacy: true,
      modelId: "gateway/claude-sonnet-3-5",
      options: [],
      providerId: "anthropic",
      subProviderId: "gateway",
    });
    const fxHidden = HarnessModelDescriptorSchema.parse({
      displayName: "Hidden Model",
      isDefault: false,
      modelId: "gateway/hidden",
      options: [],
      providerId: "anthropic",
      subProviderId: "gateway",
    });
    const fxFav = ModelPreferenceEntrySchema.parse({
      driverKind: "fx",
      modelId: "gateway/claude-opus-4-7",
      providerId: "anthropic",
    });
    const fxHiddenEntry = ModelPreferenceEntrySchema.parse({
      driverKind: "fx",
      modelId: "gateway/hidden",
      providerId: "anthropic",
    });
    const fx = placement({
      accentColor: "violet",
      capturedAt: "2026-10-30T11:58:00.000Z",
      defaultAlias: HarnessDefaultModelAliasSchema.parse({
        label: "Default (Claude Opus 4.7)",
        modelId: "gateway/claude-opus-4-7",
        providerId: "anthropic",
      }),
      driverKind: "fx",
      engineName: "fx",
      id: "fx-1",
      lastReadyAt: "2026-10-30T11:50:00.000Z",
      models: [fxRecent, fxLegacy, fxHidden],
      retained: true,
      subProviders: [
        { id: "gateway", label: "Gateway" },
        { id: "google", label: "Google", unavailableReason: "Run fx login google to sign in." },
      ],
      updateRequiredModels: [
        HarnessUpdateRequiredModelSchema.parse({
          displayName: "Claude Opus 5.5",
          minVersion: "2.1.105",
          modelId: "gateway/claude-opus-5-5",
          providerId: "anthropic",
          reason: "Requires fx 2.1.105 or later.",
        }),
      ],
    });

    const menu = executionMenu({
      browsing: "fx",
      favorites: [fxFav],
      hiddenModels: [fxHiddenEntry],
      history: [],
      now,
      placements: [codexPro, fx],
      selection: onTerra,
    });

    expect(menu.browsed?.accentColor).toBe("violet");
    expect(menu.defaultAlias?.name).toBe("Default (Claude Opus 4.7)");
    expect(menu.defaultAlias?.isDefaultAlias).toBe(true);
    expect(menu.favorites.map((f) => [f.name, f.isFavorite])).toEqual([["Claude Opus 4.7", true]]);
    expect(menu.models.map((m) => m.name)).toEqual(["Claude Opus 4.7", "Claude Sonnet 3.5"]);
    expect(menu.subProviderGroups).toHaveLength(2);
    expect(menu.subProviderGroups[0]?.models.map((m) => [m.name, m.isNew])).toEqual([
      ["Claude Opus 4.7", true],
    ]);
    expect(menu.subProviderGroups[0]?.legacyModels.map((m) => m.name)).toEqual([
      "Claude Sonnet 3.5",
    ]);
    expect(menu.subProviderGroups[1]?.signedOut).toBe(true);
    expect(menu.subProviderGroups[1]?.subProvider.unavailableReason).toBe(
      "Run fx login google to sign in.",
    );
    expect(menu.legacyCount).toBe(1);
    expect(menu.updatesRequired).toMatchObject([
      { engineName: "fx", words: "Claude Opus 5.5 needs fx 2.1.105 or later." },
    ]);
    const search = (query: string) =>
      executionMenu({
        browsing: "codex",
        history: [],
        placements: [codexPro, fx],
        query,
        selection: onTerra,
      }).updatesRequired;
    expect(search("opus 5.5")).toMatchObject([{ environmentId: fx.environmentId }]);
    expect(search("gpt")).toEqual([]);
    expect(menu.freshness).toMatchObject({
      capturedAt: "2026-10-30T11:58:00.000Z",
      lastReadyAt: "2026-10-30T11:50:00.000Z",
      retained: true,
    });
    // With showLegacy=false, legacy model is folded out of visibleItems.
    expect(menu.visibleItems.map((m) => m.name)).toEqual([
      "Default (Claude Opus 4.7)",
      "Claude Opus 4.7",
    ]);

    // With showLegacy=true, legacy model appears in visibleItems.
    const expanded = executionMenu({
      browsing: "fx",
      favorites: [fxFav],
      hiddenModels: [fxHiddenEntry],
      history: [],
      now,
      placements: [codexPro, fx],
      selection: onTerra,
      showLegacy: true,
    });
    expect(expanded.visibleItems.map((m) => m.name)).toEqual([
      "Default (Claude Opus 4.7)",
      "Claude Opus 4.7",
      "Claude Sonnet 3.5",
    ]);

    // Browsing Favorites lists all runnable favorited routes across engines.
    const favMenu = executionMenu({
      browsing: FAVORITES_BROWSER_ID,
      favorites: [fxFav],
      history: [],
      now,
      placements: [codexPro, fx],
      selection: onTerra,
    });
    expect(favMenu.browsingFavorites).toBe(true);
    expect(favMenu.visibleItems.map((m) => [m.name, m.description])).toEqual([
      ["Claude Opus 4.7", "fx · Gateway"],
    ]);
  });
});

describe("conversation accounts", () => {
  it("tells apart accounts that sign in as the same person, and marks the one that has run out", () => {
    const spent = placement({
      accountLabel: "tim@example.com",
      driverKind: "codex",
      engineName: "Codex",
      environmentId: "mini",
      id: "codex-mini",
      limitReached: true,
      models: [terra],
      whereLabel: "Mac mini",
    });
    const accounts = executionAccounts([codexPro, spent, claude], onTerra, now);
    expect(accounts.map((account) => [account.title, account.selected, account.exhausted])).toEqual(
      [
        ["tim@example.com", true, false],
        ["tim@example.com", false, true],
      ],
    );
    expect(accounts.map((account) => account.detail?.split(" · ")[0])).toEqual([
      "This Mac",
      "Mac mini",
    ]);
  });

  it("marks only accounts whose current model has reached its usage limit", () => {
    const spent = { ...codexPro, observedConnections: connection(true) };
    const choices = executionAccounts([spent, codexPro, claude], choose(spent, terra, {}), now);
    expect(choices.map((choice) => choice.exhausted)).toEqual([true, false]);
    expect(choices[0]?.detail).toContain("Limit reached");
    expect(executionAccounts([codexPro], onTerra, now)[0]?.exhausted).toBe(false);
  });

  it("hides defaultAlias when its target is hidden and never double-checks defaultAlias", () => {
    const fxPlacement = placement({
      defaultAlias: HarnessDefaultModelAliasSchema.parse({
        label: "Default (GPT-6.1 Terra)",
        modelId: terra.modelId,
        providerId: terra.providerId,
      }),
      driverKind: "fx",
      engineName: "fx",
      id: "fx-1",
      models: [terra, sol],
    });
    // When terra is selected, concrete terra is checked and defaultAlias is NOT checked.
    const selectedMenu = executionMenu({
      browsing: "fx",
      history: [],
      now,
      placements: [fxPlacement],
      selection: choose(fxPlacement, terra, {}),
    });
    expect(selectedMenu.defaultAlias?.checked).toBe(false);
    expect(selectedMenu.visibleItems.filter((row) => row.checked)).toHaveLength(1);

    // When sol is selected and terra is hidden, defaultAlias is hidden too.
    const hiddenMenu = executionMenu({
      browsing: "fx",
      hiddenModels: [
        ModelPreferenceEntrySchema.parse({
          driverKind: "fx",
          modelId: terra.modelId,
          providerId: terra.providerId,
        }),
      ],
      history: [],
      now,
      placements: [fxPlacement],
      selection: choose(fxPlacement, sol, {}),
    });
    expect(hiddenMenu.defaultAlias).toBeNull();
  });

  it("classifies blocked placement recovery without futile refresh buttons and surfaces reportedSignedOut", () => {
    const disconnected = placement({
      availability: "disconnected",
      driverKind: "claude",
      engineName: "Claude Code",
      id: "claude-offline",
      models: [],
      whereLabel: "Studio Mac",
    });
    expect(blockedPlacementRecovery(disconnected)).toEqual({
      computerName: "Studio Mac",
      detail: "Sign in to use this account",
      kind: "info",
      label: null,
    });

    const unpermitted = {
      ...placement({
        availability: "unavailable",
        driverKind: "claude",
        engineName: "Claude Code",
        id: "claude-shared",
        models: [],
        whereLabel: "Shared Box",
      }),
      harnessAuthenticationAllowed: false,
    };
    expect(blockedPlacementRecovery(unpermitted)?.kind).toBe("info");

    const signedOutReady = { ...codexPro, reportedSignedOut: true };
    const menu = executionMenu({
      browsing: "codex",
      history: [],
      now,
      placements: [signedOutReady],
      selection: choose(signedOutReady, terra, {}),
    });
    expect(menu.accountNeedsSignIn).toBe(true);
    expect(menu.engines[0]).toMatchObject({
      heading: "Sign in to use",
      reportedSignedOut: true,
      note: "Sign in",
    });
  });
});

function model(
  modelId: string,
  displayName: string,
  description?: string,
  providerId = "openai",
): HarnessModelDescriptor {
  return HarnessModelDescriptorSchema.parse({
    ...(description ? { description } : {}),
    displayName,
    isDefault: modelId === "gpt-6.1-terra" || providerId !== "openai",
    modelId,
    options: [
      {
        defaultValue: "medium",
        id: "effort",
        label: "Reasoning",
        type: "select",
        values: ["low", "medium", "high"].map((value) => ({ label: value, value })),
      },
    ],
    providerId,
  });
}

function connection(limitReached: boolean): ThreadPlacementOption["observedConnections"] {
  return [
    {
      accountLabel: "tim@example.com",
      authKind: "subscription",
      billingLabel: "Pro",
      connectionSlot: "chatgpt",
      label: "ChatGPT",
      status: "connected",
      usage: {
        limitReached,
        observedAt: "2026-10-30T11:00:00Z",
        windows: [
          {
            label: "weekly",
            resetsAt: "2026-11-01T01:35:00Z",
            usedPercent: limitReached ? 100 : 40,
          },
        ],
      },
    },
  ];
}

function placement(input: {
  accentColor?: ThreadPlacementOption["accentColor"];
  accountLabel?: string;
  availability?: ThreadPlacementOption["availability"];
  capturedAt?: string | null;
  defaultAccount?: boolean;
  defaultAlias?: ThreadPlacementOption["defaultAlias"];
  driverKind: string;
  engineName: string;
  environmentId?: string;
  id: string;
  lastReadyAt?: string | null;
  limitReached?: boolean;
  models: HarnessModelDescriptor[];
  retained?: boolean;
  subProviders?: ThreadPlacementOption["subProviders"];
  updateRequiredModels?: ThreadPlacementOption["updateRequiredModels"];
  whereLabel?: string;
}): ThreadPlacementOption {
  const available = (input.availability ?? "configured") === "configured";
  const first = input.models[0];
  return {
    accentColor: input.accentColor ?? null,
    accessModes: [...ThreadAccessModeSchema.options],
    accountName: input.engineName,
    availability: input.availability ?? "configured",
    available,
    capturedAt: input.capturedAt ?? null,
    completeness: "complete",
    continuationIdentity: null,
    defaultAccount: input.defaultAccount ?? true,
    defaultAlias: input.defaultAlias ?? null,
    detail: available ? "Ready" : "Sign in to use this account",
    driverKind: input.driverKind,
    engineName: input.engineName,
    environmentId: input.environmentId ?? "main",
    environmentKind: "main",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: input.id,
    lastReadyAt: input.lastReadyAt ?? null,
    models: input.models,
    modelSelection: first
      ? selectionForModel(first)
      : ModelSelectionSchema.parse({ modelId: "none", options: {}, providerId: "none" }),
    observedConnections: input.accountLabel
      ? connection(input.limitReached ?? false).map((entry) => ({
          ...entry,
          accountLabel: input.accountLabel!,
        }))
      : [],
    retained: input.retained ?? false,
    setupAvailable: false,
    setupMethods: [],
    source: null,
    sourceId: input.driverKind,
    subProviders: input.subProviders ?? [],
    updateRequiredModels: input.updateRequiredModels ?? [],
    whereLabel: input.whereLabel ?? "This Mac",
  };
}

function choose(
  account: ThreadPlacementOption,
  chosen: HarnessModelDescriptor,
  options: Record<string, string>,
): ExecutionSelection {
  return {
    environmentId: account.environmentId,
    harnessInstanceId: account.harnessInstanceId,
    modelSelection: selectionForModel(chosen, options),
  };
}
