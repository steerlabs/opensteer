import { harnessUsageLimitFailureCode, ModelSelectionSchema } from "@opensteer/core";
import type { HarnessObservedConnection } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import type { TranscriptEntry } from "./client.js";
import type { ThreadPlacementOption } from "./thread-placement.js";
import { latestUsageLimitRun, usageLimitNotice } from "./usage-notice.js";

const claudeModel = ModelSelectionSchema.parse({
  modelId: "claude-sonnet-5",
  options: {},
  providerId: "anthropic",
});
const codexModel = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {},
  providerId: "openai",
});
const scope = { deploymentId: "deployment-1", userId: "user-1" };
const now = new Date("2026-09-05T00:05:00.000Z").getTime();

function placement(input: {
  readonly accountName: string;
  readonly engineName: string;
  readonly harnessInstanceId: string;
  readonly observedConnections: readonly HarnessObservedConnection[];
}): ThreadPlacementOption {
  return {
    environmentId: "main",
    ...input,
  } as ThreadPlacementOption;
}

describe("usageLimitNotice across account switches", () => {
  it("stays silent on a healthy second account after the previous account hit a usage limit", () => {
    const claude = placement({
      accountName: "Claude Personal",
      engineName: "Claude Code",
      harnessInstanceId: "claude-personal",
      observedConnections: [
        {
          accountLabel: "me@example.test",
          connectionSlot: "primary",
          label: "Claude Code",
          status: "connected",
        },
      ],
    });
    const codexUnmetered = placement({
      accountName: "Codex Work",
      engineName: "Codex",
      harnessInstanceId: "codex-work",
      observedConnections: [
        {
          accountLabel: "work@example.test",
          connectionSlot: "primary",
          label: "Codex",
          status: "connected",
        },
      ],
    });
    const codexMetered = placement({
      accountName: "Codex Pro",
      engineName: "Codex",
      harnessInstanceId: "codex-pro",
      observedConnections: [
        {
          accountLabel: "pro@example.test",
          connectionSlot: "primary",
          label: "Codex",
          status: "connected",
          usage: {
            limitReached: false,
            observedAt: "2026-09-04T23:45:00.000Z",
            windows: [{ label: "5h", resetsAt: "2026-09-05T03:00:00.000Z", usedPercent: 20 }],
          },
        },
      ],
    });
    const refusedRun: TranscriptEntry = {
      createdAt: "2026-09-05T00:00:00.000Z",
      endedAt: "2026-09-05T00:00:05.000Z",
      error: {
        code: harnessUsageLimitFailureCode,
        message: "You've hit your usage limit.",
        retryable: false,
      },
      harnessInstanceId: "claude-personal",
      id: "run:run-1",
      kind: "run",
      replyMessageId: null,
      runId: "run-1",
      status: "failed",
    };

    expect(latestUsageLimitRun([refusedRun])).toBe(refusedRun);
    expect(
      usageLimitNotice({
        entries: [refusedRun],
        now,
        placements: [claude, codexUnmetered, codexMetered],
        scope,
        selection: {
          environmentId: "main",
          harnessInstanceId: "claude-personal",
          modelSelection: claudeModel,
        },
      })?.engineName,
    ).toBe("Claude Code");

    expect(
      usageLimitNotice({
        entries: [refusedRun],
        now,
        placements: [claude, codexUnmetered, codexMetered],
        scope,
        selection: {
          environmentId: "main",
          harnessInstanceId: "codex-work",
          modelSelection: codexModel,
        },
      }),
    ).toBeNull();

    expect(
      usageLimitNotice({
        entries: [refusedRun],
        now,
        placements: [claude, codexUnmetered, codexMetered],
        scope,
        selection: {
          environmentId: "main",
          harnessInstanceId: "codex-pro",
          modelSelection: codexModel,
        },
      }),
    ).toBeNull();
  });
});
