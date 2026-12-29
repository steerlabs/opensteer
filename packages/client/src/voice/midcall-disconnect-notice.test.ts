import { ThreadIdSchema } from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceController, voiceAccount } from "./controller.js";
import { semanticVoice, voiceHost, voiceTestId, voiceTestNow } from "./voice.test-support.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(voiceTestNow);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  const f = voiceHost();
  const voice = semanticVoice();
  const controller = new VoiceController({
    hostClient: f.host,
    media: voice.media,
    createProvider: () => voice.provider,
    createId: () => voiceTestId,
  });
  return {
    ...f,
    ...voice,
    controller,
    dispose: () => {
      controller.dispose();
      f.host.dispose();
    },
  };
}

describe("VoiceController mid-call disconnect notices", () => {
  it("shows a disconnect notice when the call's computer goes offline mid-call", async () => {
    const f = setup();
    await f.controller.start();
    expect(f.controller.getSnapshot().phase).toBe("listening");
    const before = f.host.getSnapshot();
    const account = voiceAccount(before)!;

    f.publish({
      environments: before.environments.map((environment) =>
        environment.id === account.environmentId
          ? {
              ...environment,
              connected: false,
              status: "disconnected",
              can: { ...environment.can, executeTasks: false },
            }
          : environment,
      ),
    });

    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      notice: {
        kind: "connection-lost",
        message: "Voice disconnected.",
        action: null,
      },
    });
    f.dispose();
  });

  it("shows an ended notice when agents stop on the call's computer mid-call", async () => {
    const f = setup();
    await f.controller.start();
    expect(f.controller.getSnapshot().phase).toBe("listening");
    const before = f.host.getSnapshot();
    const account = voiceAccount(before)!;

    f.publish({
      environments: before.environments.map((environment) =>
        environment.id === account.environmentId
          ? {
              ...environment,
              agentsStoppedSince: new Date(voiceTestNow).toISOString(),
            }
          : environment,
      ),
    });

    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      notice: {
        kind: "ended",
        message: "The voice call ended.",
        action: null,
      },
    });
    f.dispose();
  });

  it("shows a computer-removed notice when the call's computer is removed mid-call", async () => {
    const f = setup();
    await f.controller.start();
    expect(f.controller.getSnapshot().phase).toBe("listening");
    const before = f.host.getSnapshot();
    const account = voiceAccount(before)!;
    const threadId = ThreadIdSchema.parse(before.voiceThreadId);

    f.publish({
      environments: before.environments.filter(
        (environment) => environment.id !== account.environmentId,
      ),
      personalSettings: {
        ...before.personalSettings!,
        voiceThreadId: threadId,
        voiceHistories: [
          {
            id: threadId,
            createdAt: new Date(voiceTestNow).toISOString(),
            removed: true,
          },
        ],
      },
    });

    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      notice: {
        kind: "computer-removed",
        message: "The computer used for Voice was removed. Open Voice history to start fresh.",
        action: null,
      },
    });
    f.dispose();
  });

  it("stays silent when the person ends the call", async () => {
    const f = setup();
    await f.controller.start();
    expect(f.controller.getSnapshot().phase).toBe("listening");

    await f.controller.stop();

    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      notice: null,
    });
    f.dispose();
  });

  it("stays silent when the call ends because the person signed out", async () => {
    const f = setup();
    await f.controller.start();
    expect(f.controller.getSnapshot().phase).toBe("listening");

    f.publish({
      session: "authentication-required",
      environments: [],
    });

    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      notice: null,
    });
    f.dispose();
  });
});
