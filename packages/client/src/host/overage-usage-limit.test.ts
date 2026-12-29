import { ModelIdSchema, ModelProviderIdSchema, ModelSelectionSchema } from "@opensteer/core";
import type { HarnessObservedConnection } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { currentConnectionUsage, describeConnectionUsage } from "./connection-usage.js";
import type { ThreadPlacementOption } from "./thread-placement.js";
import { usageLimitAlternative, usageLimitNotice, usageLimitReached } from "./usage-notice.js";

const now = new Date("2026-09-05T00:00:00.000Z").getTime();
const scope = { deploymentId: "deployment-1", userId: "user-1" };

const claudeModel = ModelSelectionSchema.parse({
  modelId: "claude-sonnet-5",
  options: {},
  providerId: "anthropic",
});
const copilotModel = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {},
  providerId: "openai",
});

describe("connection usage when overage or extra usage keeps an account running", () => {
  it("does not mark Claude with remaining extra usage as limit reached and offers it as a fallback", () => {
    const claudeWithExtraUsage: HarnessObservedConnection = {
      accountLabel: "work@example.test",
      connectionSlot: "primary",
      label: "Claude",
      status: "connected",
      usage: {
        limitReached: false,
        observedAt: "2026-09-05T00:00:00.000Z",
        windows: [
          { label: "5h", resetsAt: "2026-09-05T04:00:00.000Z", usedPercent: 100 },
          { label: "Monthly spend", providerIds: [], resetsAt: null, usedPercent: 25 },
        ],
      },
    };
    const spentClaude: HarnessObservedConnection = {
      accountLabel: "personal@example.test",
      connectionSlot: "primary",
      label: "Claude",
      status: "connected",
      usage: {
        limitReached: true,
        observedAt: "2026-09-05T00:00:00.000Z",
        windows: [{ label: "5h", resetsAt: "2026-09-05T04:00:00.000Z", usedPercent: 100 }],
      },
    };
    const claudeModels = [
      {
        displayName: "Claude Sonnet 5",
        isDefault: true,
        modelId: claudeModel.modelId,
        options: [],
        providerId: claudeModel.providerId,
      },
    ];
    const claudePlacement = {
      accessModes: null,
      accountName: "Claude Max",
      available: true,
      continuationIdentity: null,
      engineName: "Claude",
      environmentId: "main",
      harnessInstanceId: "claude-max",
      models: claudeModels,
      observedConnections: [claudeWithExtraUsage],
      reportedSignedOut: false,
      sourceId: "claude",
    } as unknown as ThreadPlacementOption;
    const spentPlacement = {
      ...claudePlacement,
      accountName: "Claude Pro",
      harnessInstanceId: "claude-pro",
      observedConnections: [spentClaude],
    } as unknown as ThreadPlacementOption;

    expect(currentConnectionUsage(claudeWithExtraUsage, now)?.limitReached).toBe(false);
    expect(describeConnectionUsage(claudeWithExtraUsage, now)).toBe(
      "5h 100% used · resets Sat 4:00 AM",
    );
    expect(currentConnectionUsage(claudeWithExtraUsage, now, claudeModel)?.limitReached).toBe(
      false,
    );
    expect(usageLimitReached(claudePlacement, claudeModel, now)).toBe(false);
    expect(
      usageLimitNotice({
        now,
        placements: [claudePlacement],
        scope,
        selection: {
          environmentId: "main",
          harnessInstanceId: "claude-max",
          modelSelection: claudeModel,
        },
      }),
    ).toBeNull();
    expect(
      usageLimitAlternative(
        [spentPlacement, claudePlacement],
        {
          accessMode: "approval-required",
          continuationIdentity: null,
          environmentId: "main",
          harnessInstanceId: "claude-pro",
          modelSelection: claudeModel,
        },
        now,
      )?.harnessInstanceId,
    ).toBe("claude-max");
  });

  it("does not mark Copilot with overage enabled as limit reached, while still blocking exhausted scoped pools", () => {
    const copilotWithOverage: HarnessObservedConnection = {
      accountLabel: "octocat",
      connectionSlot: "primary",
      label: "GitHub Copilot",
      status: "connected",
      usage: {
        limitReached: false,
        observedAt: "2026-09-05T00:00:00.000Z",
        windows: [{ label: "monthly", resetsAt: "2026-10-01T00:00:00.000Z", usedPercent: 100 }],
      },
    };
    expect(currentConnectionUsage(copilotWithOverage, now)?.limitReached).toBe(false);
    expect(currentConnectionUsage(copilotWithOverage, now, copilotModel)?.limitReached).toBe(false);

    const modelScopedExhausted: HarnessObservedConnection = {
      accountLabel: "work@example.test",
      connectionSlot: "primary",
      label: "Claude",
      status: "connected",
      usage: {
        limitReached: false,
        observedAt: "2026-09-05T00:00:00.000Z",
        windows: [
          {
            label: "Opus",
            resetsAt: "2026-09-09T00:00:00.000Z",
            scope: {
              kind: "model",
              modelId: ModelIdSchema.parse("claude-opus-5"),
              providerId: ModelProviderIdSchema.parse("anthropic"),
            },
            usedPercent: 100,
          },
        ],
      },
    };
    expect(currentConnectionUsage(modelScopedExhausted, now)?.limitReached).toBe(false);
    expect(
      currentConnectionUsage(modelScopedExhausted, now, {
        modelId: "claude-opus-5",
        providerId: "anthropic",
      })?.limitReached,
    ).toBe(true);
  });
});
