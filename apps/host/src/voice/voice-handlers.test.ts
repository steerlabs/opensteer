import { describe, expect, it, vi } from "vitest";
import {
  createId,
  HarnessIdSchema,
  OpensteerError,
  type HarnessInstanceId,
  type Thread,
  type UserId,
} from "@opensteer/core";
import type { HarnessInstanceRecord } from "@opensteer/database";
import type { RunnerIdentity } from "@opensteer/orchestration";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { createVoiceHandlers } from "./voice-handlers.js";
import { testHostApiContext } from "../server/test-host-api-context.js";
const userId = createId("user"),
  environmentId = createId("environment"),
  harnessInstanceId = createId("harnessInstance");
const sessionId = "00000000-0000-4000-8000-000000000001";
const profile: HarnessInstanceRecord = {
  id: harnessInstanceId,
  environmentId,
  driverKind: HarnessIdSchema.parse("codex"),
  sourceId: "openai",
  stateKind: "isolated",
  config: {},
  enabled: true,
  isDefault: false,
  name: "Codex",
  removedAt: null,
  runtimeRevision: 1,
};
function fixture() {
  const call = {
    threadId: createId("thread"),
    runId: createId("run"),
    environmentId,
    sessionId,
    admittedAt: new Date(),
    status: "running" as const,
    threadStatus: "running" as const,
    busy: false as const,
    revokedGrants: [],
    events: [],
  };
  const thread = {
    id: call.threadId,
    providerSessionId: createId("providerSession"),
  } as unknown as Thread;
  const store = {
    startVoiceCall: vi.fn(async () => call),
    resolveVoiceCall: vi.fn(async (): Promise<typeof call | undefined> => call),
    stopVoiceCall: vi.fn(async () => undefined),
    environmentIsAvailableToUser: vi.fn(async () => true),
    listAgentHarnessInstancesForUser: vi.fn(
      async (
        _ownerId: UserId,
        _filter?: {
          id?: HarnessInstanceId;
          limit?: number;
        },
      ): Promise<readonly HarnessInstanceRecord[]> => [profile],
    ),
    openVoiceThread: vi.fn(async () => ({
      threadId: call.threadId,
      environmentId,
      harnessInstanceId,
    })),
    getThreadForOwner: vi.fn(async () => thread),
    getHarnessCatalog: vi.fn(async () =>
      HarnessInstanceCatalogSchema.parse({
        driverKind: "codex",
        harnessInstanceId,
        continuationIdentity: {
          driverKind: "codex",
          continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        },
        models: [
          {
            modelId: "gpt-5.6-sol",
            providerId: "openai",
            displayName: "GPT",
            isDefault: true,
            options: [],
          },
        ],
        status: "ready",
        connections: [
          {
            connectionSlot: "primary",
            label: "ChatGPT",
            status: "connected",
            authKind: "subscription",
          },
        ],
      }),
    ),
  };
  const runner = {
    capabilities: ["agent-tools-plan-v1", "voice-run-v1"],
    modules: {
      agents: {
        harnessDrivers: [
          { driverKind: "codex", readiness: "runtime-check", accessModes: ["full-access"] },
        ],
      },
    },
  };
  const runners = {
    identityForEnvironment: vi.fn(
      (): RunnerIdentity | undefined => runner as unknown as RunnerIdentity,
    ),
    takesNewRuns: vi.fn(() => true),
    canRunHarness: vi.fn(() => true),
    voice: vi.fn(async (): Promise<import("@opensteer/protocol").RunnerVoiceResult> => ({
      ok: true,
      answer: "answer",
    })),
  };
  const threads = {
    configure: vi.fn(async () => ({}) as never),
  };
  return {
    call,
    runner,
    store,
    runners,
    thread,
    threads,
    handlers: createVoiceHandlers({
      store,
      runners,
      threads,
    }),
    context: testHostApiContext(userId),
    input: {
      environmentId,
      harnessInstanceId,
      sessionId,
      offer: "private-offer",
    },
  };
}
describe("Host voice Run relay", () => {
  it("starts a Run and relays SDP only to the Runner", async () => {
    const f = fixture();
    expect(await f.handlers["voice.start"](f.input, f.context)).toEqual({
      ok: true,
      data: {
        answer: "answer",
        threadId: f.call.threadId,
        runId: f.call.runId,
      },
    });
    expect(f.store.startVoiceCall).toHaveBeenCalledWith({
      ownerId: userId,
      execution: expect.objectContaining({ accessModes: ["full-access"] }),
      environmentId,
      harnessInstanceId,
      sessionId,
    });
    expect(f.runners.voice).toHaveBeenCalledWith(
      environmentId,
      userId,
      {
        action: "start",
        sessionId,
        runId: f.call.runId,
        offer: "private-offer",
      },
      f.context.signal,
    );
  });
  it("cleans up a lost relay without blaming the account and preserves a real refusal", async () => {
    const f = fixture();
    f.runners.voice.mockRejectedValueOnce(new Error("Runner did not reply"));
    await expect(f.handlers["voice.start"](f.input, f.context)).rejects.toMatchObject({
      reason: "voice-ended",
    });
    expect(f.store.stopVoiceCall).toHaveBeenCalledExactlyOnceWith(userId, sessionId);
    f.runners.voice.mockResolvedValueOnce({
      ok: false,
      reason: "voice-refused",
      message: "Refused",
    });
    await expect(f.handlers["voice.start"](f.input, f.context)).rejects.toMatchObject({
      reason: "voice-refused",
    });
  });

  it("waits for what is finishing on the Voice Thread, then takes it", async () => {
    const f = fixture();
    f.store.startVoiceCall.mockResolvedValueOnce({
      busy: true,
      revokedGrants: [],
    } as never);
    expect((await f.handlers["voice.start"](f.input, f.context)).ok).toBe(true);
    expect(f.store.startVoiceCall).toHaveBeenCalledTimes(2);
  });
  it("reports a busy conversation without stopping a reply or contacting the voice provider", async () => {
    const f = fixture();
    const now = vi.spyOn(Date, "now");
    try {
      f.store.startVoiceCall.mockImplementationOnce(async () => {
        now.mockReturnValue(Date.now() + 60_000);
        return { busy: true, revokedGrants: [] } as never;
      });
      await expect(f.handlers["voice.start"](f.input, f.context)).rejects.toMatchObject({
        reason: "voice-busy",
      });
      expect(f.store.stopVoiceCall).not.toHaveBeenCalled();
      expect(f.runners.voice).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
  it("creates the Voice Thread for a usable account, and refuses any other", async () => {
    const f = fixture();
    const { environmentId, harnessInstanceId } = f.input;
    expect(
      await f.handlers["voice.open"](
        {
          environmentId,
          harnessInstanceId,
        },
        f.context,
      ),
    ).toEqual({
      ok: true,
      data: {
        threadId: f.call.threadId,
        environmentId,
        harnessInstanceId,
      },
    });
    f.store.environmentIsAvailableToUser.mockResolvedValueOnce(false);
    await expect(
      f.handlers["voice.open"](
        {
          environmentId,
          harnessInstanceId,
        },
        f.context,
      ),
    ).rejects.toMatchObject({
      reason: "voice-account-unavailable",
    });
  });
  it("passes only explicit replacement requests to the store with live account capabilities", async () => {
    const f = fixture();
    const replaceThreadId = createId("thread");
    await f.handlers["voice.open"](
      { environmentId, harnessInstanceId, replaceThreadId, accessMode: "approval-required" },
      f.context,
    );
    expect(f.store.openVoiceThread).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      harnessInstanceId,
      replaceThreadId,
      accessMode: "approval-required",
      ownerId: userId,
      execution: expect.objectContaining({ accessModes: expect.any(Array) }),
    });
    expect(f.threads.configure).not.toHaveBeenCalled();
  });
  it("moves the Voice Thread off an account it can no longer use", async () => {
    const f = fixture();
    const gone = createId("harnessInstance");
    const opened = {
      threadId: f.call.threadId,
      environmentId,
      harnessInstanceId: gone,
    };
    f.store.openVoiceThread.mockResolvedValue(opened);
    f.store.listAgentHarnessInstancesForUser.mockImplementation(async (_owner, filter) =>
      filter?.id === gone ? [] : [profile],
    );
    const account = {
      environmentId,
      harnessInstanceId,
    };
    expect(await f.handlers["voice.open"](account, f.context)).toEqual({
      ok: true,
      data: {
        threadId: f.call.threadId,
        ...account,
      },
    });
    expect(f.threads.configure).toHaveBeenCalledExactlyOnceWith(
      {
        kind: "person",
        userId,
      },
      expect.objectContaining({
        continuation: {
          expectedProviderSessionId: f.thread.providerSessionId,
        },
        harnessInstanceId,
        threadId: f.call.threadId,
        type: "thread.execution.update",
      }),
    );

    // Still usable, it stays, whichever account this device would have picked.
    f.threads.configure.mockClear();
    f.store.listAgentHarnessInstancesForUser.mockImplementation(async (_owner, filter) => [
      {
        ...profile,
        id: filter?.id ?? harnessInstanceId,
      },
    ]);
    expect(await f.handlers["voice.open"](account, f.context)).toEqual({
      ok: true,
      data: {
        threadId: f.call.threadId,
        environmentId,
        harnessInstanceId: gone,
      },
    });
    expect(f.threads.configure).not.toHaveBeenCalled();
  });
  it("stops admission on relay failure and never exposes SDP in errors", async () => {
    const f = fixture();
    f.runners.voice.mockRejectedValue(new Error("private-offer"));
    await expect(f.handlers["voice.start"](f.input, f.context)).rejects.toMatchObject({
      message: "The voice call could not start.",
    });
    expect(f.store.stopVoiceCall).toHaveBeenCalledWith(userId, sessionId);
  });
  it("refuses unusable accounts before admission", async () => {
    const f = fixture();
    f.store.environmentIsAvailableToUser.mockResolvedValue(false);
    await expect(f.handlers["voice.start"](f.input, f.context)).rejects.toBeInstanceOf(
      OpensteerError,
    );
    expect(f.store.startVoiceCall).not.toHaveBeenCalled();
  });
  it("does not pin a first call to an offline, stopped or unsupported computer", async () => {
    const f = fixture();
    const open = () => f.handlers["voice.open"]({ environmentId, harnessInstanceId }, f.context);
    f.runners.identityForEnvironment.mockReturnValueOnce(undefined);
    await expect(open()).rejects.toMatchObject({ reason: "voice-account-unavailable" });
    f.runners.takesNewRuns.mockReturnValueOnce(false);
    await expect(open()).rejects.toMatchObject({ reason: "voice-account-unavailable" });
    f.runners.canRunHarness.mockReturnValueOnce(false);
    await expect(open()).rejects.toMatchObject({ reason: "voice-account-unavailable" });
    f.runner.capabilities.pop();
    await expect(open()).rejects.toMatchObject({ reason: "voice-account-unavailable" });
    expect(f.store.openVoiceThread).not.toHaveBeenCalled();
  });
  it("admits a different realtime driver only while it advertises audio", async () => {
    const f = fixture();
    const driverKind = HarnessIdSchema.parse("native");
    const driver = f.runner.modules.agents.harnessDrivers[0]!;
    driver.driverKind = driverKind;
    f.store.listAgentHarnessInstancesForUser.mockResolvedValue([{ ...profile, driverKind }]);
    const catalog = await f.store.getHarnessCatalog();
    f.store.getHarnessCatalog.mockResolvedValue({ ...catalog, driverKind, connections: [] });
    await expect(f.handlers["voice.start"](f.input, f.context)).rejects.toMatchObject({
      reason: "voice-account-unavailable",
    });
    expect(f.store.startVoiceCall).not.toHaveBeenCalled();
    Object.assign(driver, { voiceCalls: true });
    expect(await f.handlers["voice.start"](f.input, f.context)).toMatchObject({ ok: true });
    expect(f.store.startVoiceCall).toHaveBeenCalledOnce();
  });
  it("authorizes controls by the recorded owner without rechecking accounts", async () => {
    const f = fixture();
    f.store.environmentIsAvailableToUser.mockResolvedValue(false);
    await f.handlers["voice.renew"](
      {
        sessionId,
      },
      f.context,
    );
    await f.handlers["voice.say"](
      {
        sessionId,
        id: "message",
        text: "Hello",
      },
      f.context,
    );
    await f.handlers["voice.context"](
      {
        sessionId,
        view: {
          threadId: null,
          tabId: null,
        },
      },
      f.context,
    );
    expect(f.store.environmentIsAvailableToUser).not.toHaveBeenCalled();
    expect(f.runners.voice).toHaveBeenLastCalledWith(
      environmentId,
      userId,
      {
        action: "context",
        sessionId,
        runId: f.call.runId,
        view: {
          threadId: null,
          tabId: null,
        },
      },
      f.context.signal,
    );
  });
  it("refuses ended or foreign calls and keeps Stop idempotent", async () => {
    const f = fixture();
    f.store.resolveVoiceCall.mockResolvedValue(undefined);
    await expect(
      f.handlers["voice.renew"](
        {
          sessionId,
        },
        f.context,
      ),
    ).rejects.toMatchObject({
      reason: "voice-ended",
    });
    await f.handlers["voice.stop"](
      {
        sessionId,
      },
      f.context,
    );
    await f.handlers["voice.stop"](
      {
        sessionId,
      },
      f.context,
    );
  });
});
