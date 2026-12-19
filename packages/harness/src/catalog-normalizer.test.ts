import { ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  maxCatalogSubProviders,
  maxCatalogUpdateRequiredModels,
  normalizeReadyCatalogPayload,
  normalizeSubProviders,
} from "./catalog-normalizer.js";
import { attachLabSubProviders } from "./sub-providers.js";
import type { HarnessModelDescriptor } from "./types.js";

const mid = (value: string) => ModelIdSchema.parse(value);
const pid = (value: string) => ModelProviderIdSchema.parse(value);

function makeModel(
  index: number,
  overrides: Partial<HarnessModelDescriptor> = {},
): HarnessModelDescriptor {
  return {
    displayName: `Model ${index}`,
    isDefault: index === 0,
    modelId: mid(`model-${index}`),
    options: [],
    providerId: pid("openrouter"),
    ...overrides,
  };
}

describe("catalog-normalizer", () => {
  it("caps >64 sub-providers, preserves the default model's sub-provider, and ungroups overflow models", () => {
    const models: HarnessModelDescriptor[] = [];
    for (let i = 0; i < 80; i += 1) {
      models.push(
        makeModel(i, {
          isDefault: i === 79,
          modelId: mid(`lab${i}/model-${i}`),
          nativeModelId: `lab${i}/model-${i}`,
        }),
      );
    }
    const grouped = attachLabSubProviders(models);
    expect(grouped.subProviders).toHaveLength(maxCatalogSubProviders);
    // Default model's sub-provider (lab79) is guaranteed to survive the cap.
    expect(grouped.subProviders.some((sp) => sp.id === "lab79")).toBe(true);
    // All 80 models stay runnable; overflow models simply have subProviderId cleared.
    expect(grouped.models).toHaveLength(80);
    const validSubIds = new Set(grouped.subProviders.map((sp) => sp.id));
    for (const model of grouped.models) {
      if (model.subProviderId !== undefined) {
        expect(validSubIds.has(model.subProviderId)).toBe(true);
      }
    }
  });

  it("trims overlong/excess aliases and caps updateRequiredModels at 64", () => {
    const normalized = normalizeReadyCatalogPayload({
      models: [
        makeModel(0, {
          aliases: [
            "ok-alias",
            "OK-ALIAS",
            "x".repeat(150),
            ...Array.from({ length: 30 }, (_, i) => `alias-${i}`),
          ],
        }),
      ],
      updateRequiredModels: Array.from({ length: 75 }, (_, i) => ({
        displayName: `Future ${i}`,
        minVersion: "2.0.0",
        modelId: mid(`future-${i}`),
        providerId: pid("anthropic"),
        reason: `Requires CLI 2.0.0 or later.`,
      })),
    });
    expect(normalized.models[0]?.aliases?.length).toBe(24);
    expect(normalized.models[0]?.aliases?.every((a) => a.length <= 120)).toBe(true);
    expect(normalized.updateRequiredModels).toHaveLength(maxCatalogUpdateRequiredModels);
  });

  it("gracefully trims oversized aggregator catalogs to fit byte budget and marks completeness partial", () => {
    const hugeModels = Array.from({ length: 2_200 }, (_, i) =>
      makeModel(i, {
        description: `Detailed description for model ${i} `.repeat(10),
        isDefault: i === 2_199,
        isLegacy: i < 1_500,
        modelId: mid(`vendor-${i % 100}/model-${i}`),
        subProviderId: `vendor-${i % 100}`,
      }),
    );
    const subProviders = Array.from({ length: 100 }, (_, i) => ({
      id: `vendor-${i}`,
      label: `Vendor ${i}`,
    }));
    const normalized = normalizeReadyCatalogPayload({
      defaultAlias: {
        label: "Default",
        modelId: mid("vendor-99/model-2199"),
        providerId: pid("openrouter"),
      },
      maxBytes: 120 * 1_024,
      models: hugeModels,
      subProviders,
    });
    expect(normalized.completeness).toBe("partial");
    expect(normalized.models.length).toBeGreaterThan(0);
    expect(normalized.models.length).toBeLessThan(hugeModels.length);
    // Default model & its alias must survive trimming.
    expect(normalized.models.some((m) => m.modelId === "vendor-99/model-2199")).toBe(true);
    expect(normalized.defaultAlias?.modelId).toBe("vendor-99/model-2199");
    expect(normalized.subProviders.length).toBeLessThanOrEqual(maxCatalogSubProviders);
    // Output must pass strict wire protocol validation cleanly.
    const parsed = HarnessInstanceCatalogSchema.parse({
      completeness: normalized.completeness,
      connections: [],
      continuationIdentity: {
        continuationKey: `runner:v1:${"a".repeat(43)}`,
        driverKind: "opencode",
      },
      ...(normalized.defaultAlias ? { defaultAlias: normalized.defaultAlias } : {}),
      driverKind: "opencode",
      harnessInstanceId: "hin_01972b75-d47a-7d35-b28f-6bc7f4b2f001",
      models: normalized.models,
      setupMethods: [],
      status: "ready",
      subProviders: normalized.subProviders,
      updateRequiredModels: normalized.updateRequiredModels,
    });
    expect(parsed.status).toBe("ready");
  });

  it("drops dangling subProviderId references when subProviders is empty", () => {
    const result = normalizeSubProviders([makeModel(0, { subProviderId: "missing" })], []);
    expect(result.models[0]?.subProviderId).toBeUndefined();
  });
});
