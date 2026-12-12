import { AiSharing, type AiSharingPrompt } from "@opensteer/client/ai-sharing";
import { describe, expect, it, vi } from "vitest";
import { authorizeAiSharing } from "./ai-sharing.js";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Linking: {},
  Platform: { OS: "ios", select: () => undefined },
  StyleSheet: { create: <T>(styles: T) => styles },
  View: "View",
}));
vi.mock("./primitives.js", () => ({}));
vi.mock("./sheet.js", () => ({}));

const host = {
  getSnapshot: () => ({
    deploymentId: "deployment",
    user: { id: "person" },
    environments: [],
    harnesses: [
      {
        enabled: true,
        driverKind: "claude",
        environmentId: "computer",
        id: "a",
        sourceId: "anthropic",
      },
      {
        enabled: true,
        driverKind: "codex",
        environmentId: "computer",
        id: "b",
        sourceId: "openai",
      },
    ],
  }),
} as never;

function gate(answers: boolean[]) {
  const asked: AiSharingPrompt[] = [];
  const sharing = new AiSharing({
    records: [],
    save: () => {},
    confirm: async (prompt) => {
      asked.push(prompt);
      return answers.shift() ?? false;
    },
    now: () => "2026-11-06T12:00:00.000Z",
  });
  return { asked, sharing };
}

describe("live voice permission", () => {
  it("asks for content once and asks about audio for each call's own provider", async () => {
    const { asked, sharing } = gate([true, true, true]);
    for (const harnessInstanceId of ["a", "b", "a"]) {
      expect(
        await authorizeAiSharing(sharing, host, { environmentId: "computer", harnessInstanceId }),
      ).toBe(true);
    }
    expect(asked).toEqual([
      { companies: ["Anthropic", "OpenAI"], scope: "content" },
      { companies: ["Anthropic"], scope: "audio" },
      { companies: ["OpenAI"], scope: "audio" },
    ]);
  });

  it("never asks about audio once content is declined", async () => {
    const { asked, sharing } = gate([false]);
    expect(
      await authorizeAiSharing(sharing, host, {
        environmentId: "computer",
        harnessInstanceId: "a",
      }),
    ).toBe(false);
    expect(asked.map((prompt) => prompt.scope)).toEqual(["content"]);
  });

  it("won't grant another provider the first one's microphone permission", async () => {
    const { asked, sharing } = gate([true, true, false]);
    expect(
      await authorizeAiSharing(sharing, host, {
        environmentId: "computer",
        harnessInstanceId: "b",
      }),
    ).toBe(true);
    expect(
      await authorizeAiSharing(sharing, host, {
        environmentId: "computer",
        harnessInstanceId: "a",
      }),
    ).toBe(false);
    expect(asked.at(-1)).toEqual({ companies: ["Anthropic"], scope: "audio" });
  });
});
