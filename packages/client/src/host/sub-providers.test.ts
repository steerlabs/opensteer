import { describe, expect, it } from "vitest";
import { groupModelsBySubProvider, splitLegacyModels } from "./sub-providers.js";

describe("groupModelsBySubProvider", () => {
  it("groups models by stable subProviderId and preserves signed-out sub-providers", () => {
    const subProviders = [
      { id: "gateway", label: "Gateway" },
      { id: "google", label: "Google", unavailableReason: "Run fx login google to sign in." },
      { id: "codex", label: "Codex" },
    ];
    const models = [
      { id: "default-row", subProviderId: undefined },
      { id: "gw-1", subProviderId: "gateway" },
      { id: "gw-2", subProviderId: "gateway" },
      { id: "cx-1", subProviderId: "codex" },
    ];

    const result = groupModelsBySubProvider(models, subProviders, (m) => m.subProviderId);
    expect(result.ungrouped.map((m) => m.id)).toEqual(["default-row"]);
    expect(result.groups.map((g) => ({ id: g.subProvider.id, count: g.models.length }))).toEqual([
      { id: "gateway", count: 2 },
      { id: "google", count: 0 },
      { id: "codex", count: 1 },
    ]);
    expect(result.groups[1]?.subProvider.unavailableReason).toBe("Run fx login google to sign in.");
  });

  it("leaves all models ungrouped when no subProviders are declared", () => {
    const models = [{ id: "a", subProviderId: "gateway" }];
    const result = groupModelsBySubProvider(models, [], (m) => m.subProviderId);
    expect(result.ungrouped).toEqual(models);
    expect(result.groups).toEqual([]);
  });
});

describe("splitLegacyModels", () => {
  it("separates legacy models while keeping a checked legacy model visible", () => {
    const models = [
      { id: "opus-4-6", isLegacy: false, checked: false },
      { id: "opus-4-5", isLegacy: true, checked: true },
      { id: "sonnet-3-5", isLegacy: true, checked: false },
    ];
    const result = splitLegacyModels(
      models,
      (m) => m.isLegacy,
      (m) => m.checked,
    );
    expect(result.active.map((m) => m.id)).toEqual(["opus-4-6", "opus-4-5"]);
    expect(result.legacy.map((m) => m.id)).toEqual(["sonnet-3-5"]);
  });
});
