import { AppScreen, type ScreenNavigation, type ScreenView } from "../screen/screen.js";
import { BrowserSurfaceIdSchema, HarnessIdSchema, ThreadIdSchema, createId } from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolEntry } from "../host/client.js";
import { VoiceStartError, type VoiceCall, type VoiceSnapshot as Snapshot } from "./contract.js";
import {
  VoiceController,
  isVoiceThread,
  voiceAccount,
  voiceRecovery,
  type VoiceControllerInput,
} from "./controller.js";
import {
  settle,
  semanticVoice,
  voiceHost,
  voiceTestId,
  voiceTestNow,
} from "./voice.test-support.js";
import { withToolStep } from "../mock/mock-tool-step.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(voiceTestNow);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(
  options: {
    home?: "seeded" | "absent";
    input?: Partial<VoiceControllerInput>;
    view?: () => ScreenView;
    navigate?: (target: ScreenNavigation) => boolean;
  } = {},
) {
  const f = voiceHost(options.home);
  const screen = new AppScreen(
    {
      currentView: options.view ?? (() => ({ threadId: null, tabId: null })),
      ...(options.navigate ? { navigate: options.navigate } : {}),
    },
    f.host,
  );
  const voice = semanticVoice();
  const onStart = vi.fn();
  const controller = new VoiceController({
    hostClient: f.host,
    screen,
    media: voice.media,
    createProvider: () => voice.provider,
    createId: () => voiceTestId,
    onStart,
    ...options.input,
  });
  return {
    ...f,
    ...voice,
    controller,
    screen,
    onStart,
    dispose: () => {
      controller.dispose();
      screen.dispose();
      f.host.dispose();
    },
  };
}

function step(runId: string, state: ToolEntry["state"], name = "tab_list", id = "step"): ToolEntry {
  return withToolStep({
    kind: "tool",
    id,
    callId: id,
    runId,
    createdAt: new Date(voiceTestNow).toISOString(),
    arguments: {},
    integration: null,
    isError: false,
    output: undefined,
    state,
    streamText: "",
    tool: { namespace: "opensteer", name },
  });
}

describe("VoiceController", () => {
  it("never opens a call or touches media while consent is pending or declined", async () => {
    const permission = Promise.withResolvers<boolean>();
    const f = setup({ input: { authorize: () => permission.promise } });
    const opening = f.controller.start();
    await settle();
    expect(f.provider.open).not.toHaveBeenCalled();
    expect(f.onStart).not.toHaveBeenCalled();
    permission.resolve(false);
    await opening;
    expect(f.provider.open).not.toHaveBeenCalled();
    f.dispose();
  });
  it("waits for a first inventory before deciding if Voice can start, while staying cancellable", async () => {
    const f = setup();
    const ready = f.host.getSnapshot();
    f.publish({
      loadedResources: ready.loadedResources.filter((kind) => kind !== "harness-catalog"),
      environments: [],
    });
    const pending = Promise.withResolvers<void>();
    const refresh = vi.spyOn(f.host, "refresh").mockImplementation(async () => {
      await pending.promise;
      f.publish(ready);
    });
    const opening = f.controller.start();
    await f.controller.start();
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ resources: ["harness-catalog"] });
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "connecting", notice: null });
    expect(f.provider.open).not.toHaveBeenCalled();
    await f.controller.stop();
    pending.resolve();
    await opening;
    expect(f.controller.getSnapshot().phase).toBe("idle");
    expect(f.provider.open).not.toHaveBeenCalled();
    f.publish({ loadedResources: [], environments: [] });
    await f.controller.start();
    expect(f.controller.getSnapshot().phase).toBe("listening");
    expect(f.provider.open).toHaveBeenCalledTimes(1);
    f.dispose();
  });

  it("prefers the main computer on the first call and respects a previous choice elsewhere", () => {
    const f = setup();
    const snapshot = f.host.getSnapshot();
    const account = voiceAccount(snapshot)!;
    const computer = snapshot.environments.find((row) => row.id === account.environmentId)!;
    const harness = snapshot.harnesses.find((row) => row.id === account.harnessInstanceId)!;
    const other = {
      environmentId: createId("environment"),
      harnessInstanceId: createId("harnessInstance"),
    };
    const both = {
      ...snapshot,
      voiceThreadId: null,
      environments: [
        {
          ...computer,
          id: other.environmentId,
          kind: "local" as const,
          harnessCatalogs: computer.harnessCatalogs.map((row) => ({ ...row, ...other })),
        },
        { ...computer, kind: "main" as const },
      ],
      harnesses: [
        ...snapshot.harnesses,
        { ...harness, id: other.harnessInstanceId, environmentId: other.environmentId },
      ],
    };
    expect(voiceAccount(both)).toEqual(account);
    const existing = { ...snapshot.threads[0]!, ...other };
    expect(voiceAccount({ ...both, voiceThreadId: existing.id, threads: [existing] })).toEqual(
      other,
    );
    f.dispose();
  });

  it("uses Voice's own signed-in Codex account, then the first eligible account", () => {
    const f = setup();
    const snapshot = f.host.getSnapshot();
    const selected = voiceAccount(snapshot)!;
    expect(selected).not.toBeNull();
    const home = snapshot.threads[0]!;
    expect(selected).toEqual({
      environmentId: home.environmentId,
      harnessInstanceId: home.harnessInstanceId,
    });
    expect(voiceAccount({ ...snapshot })).not.toBeNull();
    const signedOut = {
      ...snapshot,
      environments: snapshot.environments.map((environment) => ({
        ...environment,
        harnessCatalogs: environment.harnessCatalogs.map((catalog) => ({
          ...catalog,
          connections: catalog.connections.map((connection) => ({
            ...connection,
            authKind: "api-key" as const,
          })),
        })),
      })),
    };
    expect(voiceAccount(signedOut)).toBeNull();
    expect(
      voiceAccount({
        ...snapshot,
        harnesses: snapshot.harnesses.map((harness) => ({ ...harness, enabled: false })),
      }),
    ).toBeNull();
    f.dispose();
  });

  it("gates availability on media and an eligible account before mic access", async () => {
    const f = setup();
    expect(f.controller.getSnapshot().available).toBe(true);
    f.publish({ harnesses: [] });
    await f.controller.start();
    expect(f.provider.open).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot().notice?.kind).toBe("no-account");
    f.dispose();
    const g = setup({ input: { media: null } });
    expect(g.controller.getSnapshot().available).toBe(false);
    await g.controller.start();
    expect(g.provider.open).not.toHaveBeenCalled();
    g.dispose();
  });

  it("reads each phase from the call and the agent's own steps on its hidden Thread", async () => {
    const f = setup();
    const history: Snapshot["phase"][] = [];
    f.controller.subscribe(() => history.push(f.controller.getSnapshot().phase));
    const observe = vi.mocked(f.host.observeThread);
    await f.controller.start();
    const { threadId, runId } = f.call.identity;
    expect(f.onStart).toHaveBeenCalledTimes(1);
    expect(observe, "the call's Thread was never held").toHaveBeenCalledWith(threadId);
    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "listening",
      since: voiceTestNow,
      activity: null,
    });
    expect(f.media.keepAwake).toHaveBeenCalledWith(true);

    f.emit({ type: "hearing", text: "Open my" });
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "hearing", heard: "Open my" });
    f.emit({ type: "heard", turnId: "one", text: "Open my reading list" });
    expect(f.controller.getSnapshot().phase).toBe("thinking");

    // The agent's tool step: the orb names it with a glyph, and a short gap does not flicker.
    f.publish({ transcripts: { [threadId]: [step(runId, "running")] } });
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "thinking", activity: "browser" });
    f.publish({ transcripts: { [threadId]: [step(runId, "done")] } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "thinking", activity: "browser" });
    // Another Run's step on the same Thread is not this call's agent.
    f.publish({ transcripts: { [threadId]: [step(createId("run"), "running")] } });
    await vi.advanceTimersByTimeAsync(600);
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "listening", activity: null });

    f.emit({ type: "speaking", text: "It's open." });
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "speaking", spoken: "It's open." });
    f.emit({ type: "spoke" });
    expect(f.controller.getSnapshot().phase).toBe("listening");

    // Working after the person speaks is bounded when the agent never starts a step.
    f.emit({ type: "heard", turnId: "two", text: "Thanks" });
    expect(f.controller.getSnapshot().phase).toBe("thinking");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.controller.getSnapshot().phase).toBe("listening");
    expect(history).toContain("connecting");

    f.controller.setMuted(true);
    expect(f.call.setMuted).toHaveBeenLastCalledWith(true);
    await f.controller.stop();
    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      since: null,
      muted: false,
      heard: null,
      spoken: null,
    });
    expect(f.call.close).toHaveBeenCalledTimes(1);
    // Both holds end: Chat for the speaker, the call's Thread for its steps.
    expect(f.release).toHaveBeenCalledTimes(observe.mock.calls.length);
    expect(f.media.keepAwake).toHaveBeenLastCalledWith(false);
    f.dispose();
  });

  it("waits for earlier work to go quiet before announcing a missing receipt once", async () => {
    const f = setup();
    await f.controller.start();
    const { threadId, runId } = f.call.identity;
    f.publish({ transcripts: { [threadId]: [step(runId, "running")] } });
    f.emit({ type: "heard", turnId: "next", text: "Show the next task" });
    f.emit({ type: "delivery", confirmed: false, turnId: "next" });
    expect(f.controller.getSnapshot().notice?.kind).toBe("unconfirmed");
    f.publish({ transcripts: { [threadId]: [step(runId, "running")] } });
    f.emit({ type: "speaking", text: "The report is ready" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.call.say).not.toHaveBeenCalled();
    f.emit({ type: "spoke" });
    f.publish({ transcripts: { [threadId]: [step(runId, "done")] } });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "listening",
      notice: { kind: "unconfirmed" },
    });
    expect(f.call.say).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.call.say).toHaveBeenCalledExactlyOnceWith(
      "delivery:next",
      "I couldn't confirm delivery of that request.",
    );
    f.emit({ type: "speaking", text: "I couldn't confirm delivery of that request." });
    f.emit({ type: "spoke" });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.call.say).toHaveBeenCalledOnce();
    f.emit({ type: "delivery", confirmed: true });
    expect(f.controller.getSnapshot().notice).toBeNull();
    f.dispose();
  });

  it("restarts the quiet period when an unrelated update interrupts it", async () => {
    const f = setup();
    await f.controller.start();
    f.emit({ type: "heard", text: "Find my list", turnId: "list" });
    f.emit({ type: "delivery", confirmed: false, turnId: "list" });
    await vi.advanceTimersByTimeAsync(7_000);
    f.emit({ type: "speaking", text: "The report is ready" });
    await vi.advanceTimersByTimeAsync(2_000);
    f.emit({ type: "spoke" });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(f.call.say).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.call.say).toHaveBeenCalledExactlyOnceWith(
      "delivery:list",
      "I couldn't confirm delivery of that request.",
    );
    f.dispose();
  });

  it("suppresses a pending announcement after receipt, dismissal, interruption or hang-up", async () => {
    const f = setup();
    await f.controller.start();
    for (const turnId of ["confirmed", "dismissed", "interrupted", "ended"]) {
      f.emit({ type: "heard", text: "Show my calendar", turnId });
      f.emit({ type: "delivery", confirmed: false, turnId });
      await vi.advanceTimersByTimeAsync(5_000);
      if (turnId === "confirmed") f.emit({ type: "delivery", confirmed: true });
      else if (turnId === "dismissed") f.controller.dismissNotice();
      else if (turnId === "interrupted") f.emit({ type: "speech-started" });
      else await f.controller.stop();
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(f.call.say).not.toHaveBeenCalled();
    f.dispose();
  });

  it("checks the actual account returned by the Host before opening the microphone", async () => {
    const f = setup();
    const account = voiceAccount(f.host.getSnapshot())!;
    Object.defineProperty(f.host, "rpc", {
      value: {
        "voice.open": async () => ({
          ok: true,
          data: {
            ...account,
            threadId: createId("thread"),
            harnessInstanceId: createId("harnessInstance"),
          },
        }),
      },
    });
    const refresh = vi.spyOn(f.host, "refresh").mockResolvedValue(undefined);
    await f.controller.start();
    expect(refresh).toHaveBeenCalledWith({
      resources: ["environment", "harness-catalog", "harness"],
    });
    expect(f.provider.open).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot().notice?.kind).toBe("no-account");
    f.dispose();
  });

  it("opens the Voice Thread before the first call", async () => {
    const f = setup();
    const snapshot = f.host.getSnapshot();
    const threadId = createId("thread");
    f.publish({ voiceThreadId: null });
    const open = vi.fn(async () => ({
      ok: true,
      data: { threadId, ...voiceAccount(snapshot) },
    }));
    Object.defineProperty(f.host, "rpc", { value: { "voice.open": open } });
    await f.controller.start();
    expect(open).toHaveBeenCalledExactlyOnceWith({
      ...voiceAccount(snapshot),
      accessMode: snapshot.executionPreferences.accessMode,
    });
    expect(f.provider.open).toHaveBeenCalledTimes(1);
    f.dispose();
  });

  it("only starts fresh after the person accepts the named replacement with approvals", async () => {
    const authorize = vi.fn(async () => true);
    const f = setup({ input: { authorize } });
    const snapshot = f.host.getSnapshot();
    const previousThreadId = ThreadIdSchema.parse(snapshot.voiceThreadId);
    const account = voiceAccount(snapshot)!;
    const threadId = createId("thread");
    const history = { id: previousThreadId, createdAt: new Date().toISOString(), removed: true };
    const settings = {
      ...snapshot.personalSettings!,
      voiceThreadId: previousThreadId,
      voiceHistories: [history],
    };
    const open = vi.fn(async () => ({ ok: true, data: { threadId, ...account } }));
    Object.defineProperty(f.host, "rpc", { value: { "voice.open": open } });
    f.publish({ personalSettings: settings });
    const recovery = voiceRecovery(f.host.getSnapshot())!;
    expect(recovery).toMatchObject({
      previousThreadId,
      account: { ...account, label: expect.any(String) },
    });
    expect(f.controller.getSnapshot().available).toBe(false);
    await f.controller.start();
    expect(f.controller.getSnapshot().notice?.kind).toBe("computer-removed");
    expect(await f.controller.openThread()).toBe(previousThreadId);
    expect(open).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    await f.controller.startFresh(previousThreadId, recovery.account!);
    expect(authorize).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledExactlyOnceWith({
      ...account,
      replaceThreadId: previousThreadId,
      accessMode: "approval-required",
    });
    expect(f.provider.open).toHaveBeenCalledOnce();
    f.publish({
      voiceThreadId: threadId,
      personalSettings: { ...settings, voiceThreadId: threadId },
    });
    expect(voiceRecovery(f.host.getSnapshot())).toBeNull();
    expect(isVoiceThread(f.host.getSnapshot(), previousThreadId)).toBe(true);
    expect(isVoiceThread(f.host.getSnapshot(), threadId)).toBe(true);
    expect(isVoiceThread(f.host.getSnapshot(), createId("thread"))).toBe(false);
    f.dispose();
  });

  it("keeps Voice on offline Linux until the person retries after reconnecting", async () => {
    const authorize = vi.fn(async () => true);
    const f = setup({ input: { authorize } });
    const snapshot = f.host.getSnapshot();
    const home = voiceAccount(snapshot)!;
    const computer = snapshot.environments.find(({ id }) => id === home.environmentId)!;
    const harness = snapshot.harnesses.find(({ id }) => id === home.harnessInstanceId)!;
    const linux = {
      environmentId: createId("environment"),
      harnessInstanceId: createId("harnessInstance"),
    };
    const thread = { ...snapshot.threads[0]!, ...linux };
    const workspace = {
      ...computer,
      id: linux.environmentId,
      runnerId: createId("runner"),
      kind: "local" as const,
      managedWorkspace: true as const,
      harnessCatalogs: computer.harnessCatalogs.map((row) => ({ ...row, ...linux })),
    };
    const open = vi.fn(async () => ({ ok: true, data: { threadId: thread.id, ...linux } }));
    const wake = vi.fn();
    Object.defineProperty(f.host, "rpc", {
      value: { "voice.open": open, "machines.wakeWorkspace": wake },
    });
    f.publish({
      voiceThreadId: thread.id,
      threads: [thread],
      harnesses: [
        ...snapshot.harnesses,
        { ...harness, id: linux.harnessInstanceId, environmentId: linux.environmentId },
      ],
      environments: [
        ...snapshot.environments,
        {
          ...workspace,
          connected: false,
          status: "disconnected",
          can: { executeTasks: false },
          harnessCatalogs: [],
          harnessDrivers: [],
        },
      ],
    });
    const hint = f.controller.getSnapshot().workspaceHint;
    expect(hint).toContain("Start Linux");
    // A thread-only update reuses the account lookup and must keep its offline hint.
    f.publish({ threads: [{ ...thread, title: "Renamed" }] });
    expect(f.controller.getSnapshot().workspaceHint).toBe(hint);
    expect(f.controller.getSnapshot().available).toBe(false);
    await f.controller.start();
    expect(f.controller.getSnapshot().notice).toMatchObject({
      kind: "workspace-offline",
      message: hint,
    });
    expect(await f.controller.openThread()).toBe(thread.id);
    f.publish({ environments: [...snapshot.environments, workspace] });
    expect(f.controller.getSnapshot()).toMatchObject({
      available: true,
      workspaceHint: null,
      notice: null,
    });
    expect(wake).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(f.onStart).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(f.provider.open).not.toHaveBeenCalled();
    await f.controller.start();
    expect(authorize).toHaveBeenCalledExactlyOnceWith(linux);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(linux));
    expect(f.controller.getSnapshot().phase).toBe("listening");
    f.dispose();
  });

  it.each([
    ["local", false],
    ["local", true],
    ["main", false],
    ["main", true],
  ] as const)(
    "uses the computer from a hidden Voice history before asking to start on a different account (%s, in a browser %s)",
    async (kind, inBrowser) => {
      const authorize = vi.fn(async () => true);
      const f = setup({ input: { authorize, inBrowser } });
      const snapshot = f.host.getSnapshot();
      const id = ThreadIdSchema.parse(snapshot.voiceThreadId);
      const linux = {
        ...snapshot.environments[0]!,
        id: createId("environment"),
        kind,
        connected: false,
        status: "disconnected" as const,
        managedWorkspace: true as const,
        can: { executeTasks: false, wakeWorkspace: true as const },
      };
      const history = {
        id,
        createdAt: "2026-12-12T00:00:00.000Z",
        removed: false,
        environmentId: linux.id,
      };
      const open = vi.fn();
      Object.defineProperty(f.host, "rpc", { value: { "voice.open": open } });
      f.publish({
        environments: kind === "main" ? [linux] : [...snapshot.environments, linux],
        threads: [],
        personalSettings: {
          ...snapshot.personalSettings!,
          voiceThreadId: id,
          voiceHistories: [history],
        },
      });
      await f.controller.start();
      expect(f.controller.getSnapshot().notice?.kind).toBe("workspace-offline");
      expect(f.controller.getSnapshot().workspaceHint).toContain(
        kind === "main" ? "Wake computer" : "Start Linux",
      );
      const hint = f.controller.getSnapshot().workspaceHint;
      expect(hint?.includes("Cloud Computer page on the Opensteer website")).toBe(inBrowser);
      expect(hint?.includes("Settings → Account → Opensteer Cloud Computer")).toBe(!inBrowser);
      expect(f.controller.getSnapshot().notice?.message).toBe(
        f.controller.getSnapshot().workspaceHint,
      );
      expect(open).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(f.provider.open).not.toHaveBeenCalled();
      f.dispose();
    },
  );

  it("checks a hidden conversation before attributing a refusal to offline Linux", async () => {
    const f = setup();
    const snapshot = f.host.getSnapshot();
    const id = ThreadIdSchema.parse(snapshot.voiceThreadId);
    const linux = {
      ...snapshot.environments[0]!,
      id: createId("environment"),
      kind: "local" as const,
      connected: false,
      status: "disconnected" as const,
      can: { executeTasks: false, wakeWorkspace: true as const },
    };
    const open = vi.fn(async () => ({ ok: false, error: { reason: "voice-account-unavailable" } }));
    Object.defineProperty(f.host, "rpc", { value: { "voice.open": open } });
    f.publish({ environments: [...snapshot.environments, linux] });
    await f.controller.start();
    expect(open).toHaveBeenCalledOnce();
    expect(f.controller.getSnapshot().notice?.kind).toBe("check-history");
    const thread = { ...snapshot.threads[0]!, id };
    f.publish({ threads: [{ ...thread, environmentId: linux.id }] });
    expect(f.controller.getSnapshot().notice).toBeNull();
    expect(f.controller.getSnapshot().workspaceHint).toContain("Start Linux");
    f.publish({ threads: [thread] });
    await f.controller.start();
    expect(f.controller.getSnapshot().notice?.kind).toBe("no-account");
    expect(f.controller.getSnapshot().workspaceHint).toBeNull();
    expect(f.provider.open).not.toHaveBeenCalled();
    f.dispose();
  });

  it("never repoints an offline conversation or substitutes an unapproved computer", async () => {
    const authorize = vi.fn(async () => false);
    const f = setup({ input: { authorize } });
    const snapshot = f.host.getSnapshot();
    const previousThreadId = ThreadIdSchema.parse(snapshot.voiceThreadId);
    const account = voiceAccount(snapshot)!;
    const history = { id: previousThreadId, createdAt: new Date().toISOString(), removed: false };
    const settings = { ...snapshot.personalSettings!, voiceThreadId: previousThreadId };
    const open = vi.fn();
    Object.defineProperty(f.host, "rpc", { value: { "voice.open": open } });
    f.publish({
      environments: snapshot.environments.map((environment) => ({
        ...environment,
        connected: false,
      })),
      personalSettings: { ...settings, voiceHistories: [history] },
    });
    expect(voiceRecovery(f.host.getSnapshot())).toBeNull();
    await f.controller.startFresh(previousThreadId, account);
    f.publish({
      personalSettings: { ...settings, voiceHistories: [{ ...history, removed: true }] },
    });
    expect(voiceRecovery(f.host.getSnapshot())).toEqual({ previousThreadId, account: null });
    await f.controller.startFresh(previousThreadId, account);
    f.publish({ environments: snapshot.environments });
    await f.controller.startFresh(createId("thread"), account);
    await f.controller.startFresh(previousThreadId, {
      ...account,
      environmentId: createId("environment"),
    });
    expect(authorize).not.toHaveBeenCalled();
    await f.controller.startFresh(previousThreadId, account);
    expect(authorize).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(f.provider.open).not.toHaveBeenCalled();
    f.dispose();
  });

  it("follows the account the call is on, not the one it would pick now", async () => {
    const f = setup();
    const snapshot = f.host.getSnapshot();
    const account = voiceAccount(snapshot)!;
    const environment = snapshot.environments.find(({ id }) => id === account.environmentId)!;
    const catalog = environment.harnessCatalogs.find(
      ({ harnessInstanceId }) => harnessInstanceId === account.harnessInstanceId,
    )!;
    const harness = snapshot.harnesses.find(({ id }) => id === account.harnessInstanceId)!;
    const other = createId("harnessInstance");
    const both = {
      environments: snapshot.environments.map((item) =>
        item.id === environment.id
          ? {
              ...item,
              harnessCatalogs: [...item.harnessCatalogs, { ...catalog, harnessInstanceId: other }],
            }
          : item,
      ),
      harnesses: [...snapshot.harnesses, { ...harness, id: other }],
    };
    f.publish(both);
    await f.controller.start();
    expect(f.controller.getSnapshot().phase).toBe("listening");

    // Chat moving to the other account changes this device's pick, and nothing about the call.
    f.publish({
      environments: both.environments
        .filter(({ id }) => id === environment.id)
        .map((item) => ({ ...item, harnessCatalogs: [...item.harnessCatalogs].reverse() })),
      harnesses: both.harnesses,
    });
    expect(voiceAccount(f.host.getSnapshot())?.harnessInstanceId).toBe(other);
    expect(f.controller.getSnapshot().phase).toBe("listening");

    f.publish({
      environments: both.environments.map((item) => ({
        ...item,
        harnessCatalogs: item.harnessCatalogs.filter(
          ({ harnessInstanceId }) => harnessInstanceId !== account.harnessInstanceId,
        ),
      })),
    });
    await vi.waitFor(() => expect(f.controller.getSnapshot().phase).toBe("idle"));
    f.dispose();
  });

  it("keeps the call while its viewer and accounts are being read again, and ends it once they are known gone", async () => {
    const f = setup();
    await f.controller.start();
    const before = f.host.getSnapshot();
    // A new history for the same viewer: the client holds nothing until its first cut and reads.
    f.publish({
      user: null,
      deploymentId: null,
      session: "checking",
      environments: [],
      harnesses: [],
      loadedResources: [],
    });
    expect(f.controller.getSnapshot().phase).toBe("listening");
    // The viewer is back; its accounts are not read yet.
    f.publish({
      user: before.user,
      deploymentId: before.deploymentId,
      session: "authenticated",
    });
    expect(f.controller.getSnapshot().phase).toBe("listening");
    f.publish({
      environments: before.environments,
      harnesses: before.harnesses,
      loadedResources: before.loadedResources,
    });
    expect(f.controller.getSnapshot().phase).toBe("listening");
    // Read complete, and the account is not in it.
    f.publish({ harnesses: [] });
    await vi.waitFor(() => expect(f.controller.getSnapshot().phase).toBe("idle"));
    f.dispose();
  });

  it("keeps the call while only some of a new history's account inventories have landed", async () => {
    const f = setup();
    await f.controller.start();
    const before = f.host.getSnapshot();
    // After a reset, each inventory lands on its own: harnesses first, catalogs not yet.
    f.publish({
      environments: before.environments.map((environment) => ({
        ...environment,
        harnessCatalogs: [],
      })),
      harnesses: [],
      loadedResources: ["environment", "harness"],
    });
    expect(f.controller.getSnapshot().phase).toBe("listening");
    f.publish({ loadedResources: ["environment", "harness", "harness-catalog"] });
    await vi.waitFor(() => expect(f.controller.getSnapshot().phase).toBe("idle"));
    f.dispose();
  });

  it("says the call failed when the Voice Thread can't open", async () => {
    const f = setup();
    f.publish({ voiceThreadId: null });
    Object.defineProperty(f.host, "rpc", {
      value: { "voice.open": async () => ({ ok: false }) },
    });
    await f.controller.start();
    expect(f.provider.open).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      notice: { kind: "connection-failed" },
    });
    f.dispose();
  });

  it("keeps the call's work and what needs the person on the snapshot", async () => {
    const f = setup();
    await f.controller.start();
    const { threadId } = f.call.identity;
    // Voice's tasks stand at the top level, parentless: its open delegations tie them to it.
    const delegation = (parentThreadId: string, status = "open") => {
      const id = createId("delegation");
      return [
        id,
        {
          id,
          parentThreadId,
          status,
          createdAt: "2026-11-10T14:00:00.000Z",
          workerThread: { id: createId("thread") },
        },
      ];
    };
    const waiting = (id: string) => ({
      assignments: [],
      request: { id, originatingThreadId: threadId, status: "pending" },
    });
    f.publish({
      assignments: Object.fromEntries([
        delegation(threadId),
        delegation(threadId, "completed"),
        delegation(createId("thread")),
      ]) as never,
      waitingRequests: [waiting("first"), waiting("second")] as never,
    });
    expect(f.controller.getSnapshot()).toMatchObject({
      tasks: 1,
      ask: { kind: "request", requestId: "first", others: 1 },
    });
    // The card the person is reading stays put when an earlier Request appears.
    f.publish({ waitingRequests: [waiting("newer"), waiting("first")] as never });
    expect(f.controller.getSnapshot().ask).toMatchObject({ requestId: "first" });
    const held = f.controller.getSnapshot();
    f.publish({ network: "online" } as never);
    expect(f.controller.getSnapshot()).toBe(held);
    f.publish({ assignments: {}, waitingRequests: [] });
    expect(f.controller.getSnapshot()).toMatchObject({ tasks: 0, ask: null });
    f.dispose();
  });

  it("meters do not redraw snapshots and idle time resets only for the person's utterances", async () => {
    const f = setup();
    await f.controller.start();
    const snapshot = f.controller.getSnapshot();
    const changed = vi.fn();
    const levels = vi.fn();
    f.controller.subscribe(changed);
    f.controller.subscribeLevel(levels);
    f.emit({ type: "level", input: 0.4, output: 0.2 });
    expect(levels).toHaveBeenCalledWith({ input: 0.4, output: 0.2 });
    expect(f.controller.getSnapshot()).toBe(snapshot);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(599_000);
    f.emit({ type: "heard", turnId: "nav", text: "go back" });
    await vi.advanceTimersByTimeAsync(599_000);
    f.emit({ type: "speaking", text: "background speech" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "idle", notice: { kind: "idle" } });
    expect(f.call.close).toHaveBeenCalledTimes(1);
    expect(levels).toHaveBeenLastCalledWith({ input: 0, output: 0 });
    f.dispose();
  });

  it("stops and fences late events when the Host session changes", async () => {
    const f = setup();
    await f.controller.start();
    f.publish({ deploymentId: "another-host" });
    f.emit({ type: "heard", turnId: "late", text: "after stop" });
    expect(f.controller.getSnapshot().phase).toBe("idle");
    expect(f.signal()?.aborted).toBe(true);
    expect(f.call.close).toHaveBeenCalledTimes(1);
    f.dispose();
    expect(f.listeners.size).toBe(0);
  });

  it("cancels connecting, closes late provider calls and does not display a failure notice", async () => {
    const f = setup();
    let connected!: (call: VoiceCall) => void;
    vi.mocked(f.provider.open).mockImplementation(
      () =>
        new Promise((resolve) => {
          connected = resolve;
        }),
    );
    const starting = f.controller.start();
    await settle();
    expect(f.provider.open, "provider never started").toHaveBeenCalledTimes(1);
    await f.controller.stop();
    connected(f.call);
    await starting;
    expect(f.call.close).toHaveBeenCalledTimes(1);
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "idle", notice: null });
    f.dispose();
  });

  it("shows actionable plain notices, dismisses them and maps a call ended elsewhere", async () => {
    const f = setup();
    vi.mocked(f.provider.open).mockRejectedValueOnce(new VoiceStartError("permission-denied"));
    await f.controller.start();
    expect(f.controller.getSnapshot().notice).toEqual({
      kind: "permission-denied",
      message: "Allow microphone access to talk to Opensteer.",
      action: "open-settings",
    });
    f.controller.openMicrophoneSettings();
    expect(f.media.openMicrophoneSettings).toHaveBeenCalledTimes(1);
    f.controller.dismissNotice();
    expect(f.controller.getSnapshot().notice).toBeNull();
    // A refused renewal, say or context closes the call as replaced.
    await f.controller.start();
    f.emit({ type: "closed", reason: "replaced" });
    expect(f.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      notice: { kind: "ended", message: "The voice call ended." },
    });
    await f.controller.start();
    f.emit({ type: "closed", reason: "connection-lost" });
    expect(f.controller.getSnapshot().notice?.message).toBe("Voice disconnected.");
    f.dispose();
  });

  it("keeps hearing visible when voice output ends during the person's utterance", async () => {
    const f = setup();
    await f.controller.start();
    f.emit({ type: "speaking", text: "Hello" });
    f.emit({ type: "hearing", text: "Go" });
    f.emit({ type: "spoke" });
    expect(f.controller.getSnapshot()).toMatchObject({ phase: "hearing", heard: "Go" });
    f.dispose();
  });
});

describe("what the person sees", () => {
  const chat = ThreadIdSchema.parse(createId("thread"));
  const tab = BrowserSurfaceIdSchema.parse("tab_reading");

  it("sends each changed view once, coalescing changes and retrying an unknown outcome", async () => {
    let view: { threadId: string | null; tabId: string | null } = { threadId: chat, tabId: null };
    const f = setup({ view: () => view });
    await f.controller.start();
    expect(f.call.view).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: chat, tabId: null }),
    );
    const move = async (to: typeof view) => {
      view = to;
      f.screen.refresh();
      await vi.advanceTimersByTimeAsync(250);
    };
    await move(view);
    expect(f.call.view, "an unchanged view was sent again").toHaveBeenCalledTimes(1);

    view = { threadId: null, tabId: tab };
    f.screen.refresh();
    await move({ threadId: chat, tabId: tab });
    expect(f.call.view).toHaveBeenCalledTimes(2);
    expect(f.call.view).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: chat, tabId: tab }),
    );

    // A change made while one is in flight follows it; an unknown outcome is sent again.
    let finish!: () => void;
    f.call.view.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    await move({ threadId: chat, tabId: null });
    await move({ threadId: null, tabId: null });
    expect(f.call.view).toHaveBeenCalledTimes(3);
    f.call.view.mockRejectedValueOnce(new TypeError("offline"));
    finish();
    await settle();
    expect(f.call.view).toHaveBeenCalledTimes(4);
    expect(f.call.view).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: null, tabId: null }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.call.view).toHaveBeenCalledTimes(5);
    expect(f.call.view).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: null, tabId: null }),
    );

    // A refusal already ended the call, so nothing is retried.
    f.call.view.mockRejectedValueOnce(new VoiceStartError("connection-failed"));
    await move({ threadId: chat, tabId: null });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.call.view).toHaveBeenCalledTimes(6);

    // A route parameter that is not an id names nothing, the view last accepted.
    await move({ threadId: "settings", tabId: "" });
    expect(f.call.view).toHaveBeenCalledTimes(6);
    f.dispose();
  });

  it("acknowledges what an agent put on screen during a call, and nothing outside one", async () => {
    let view: ScreenView = { threadId: chat, tabId: null };
    const f = setup({
      view: () => view,
      navigate: (target) => {
        if (target.kind !== "reference" || target.destination.kind !== "task") return false;
        const { threadId } = target.destination;
        view = { threadId, tabId: null, focusedId: threadId, screen: "task" };
        f.screen.refresh();
        return true;
      },
    });
    f.publish({ waitingRequests: [] });
    const shown = vi.fn();
    f.controller.subscribeShown(shown);
    const show = () =>
      f.screen.handle(
        { target: { taskId: ThreadIdSchema.parse(createId("thread")) } },
        new AbortController().signal,
      );
    expect((await show()).status).toBe("changed");
    expect(shown).not.toHaveBeenCalled();
    await f.controller.start();
    expect((await show()).status).toBe("changed");
    expect(shown).toHaveBeenCalledTimes(1);
    await f.controller.stop();
    expect((await show()).status).toBe("changed");
    expect(shown).toHaveBeenCalledTimes(1);
    f.dispose();
  });
});

it("supplies compact changes and pending request IDs as facts without scripting an interruption", async () => {
  const threadId = createId("thread");
  const requestId = createId("request");
  const focusedId = createId("trigger");
  const view = {
    screen: "automation",
    threadId,
    tabId: null,
    focusedId,
    actions: ["custom/one"],
    actionLabels: { "custom/one": "Private label" },
  };
  const f = setup({ view: () => view });
  f.publish({ waitingRequests: [] });
  await f.controller.start();
  await settle();
  expect(f.call.view).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ screen: "automation", threadId, tabId: null, focusedId }),
  );
  expect(JSON.stringify(f.call.view.mock.calls)).not.toContain("Private label");
  f.publish({
    waitingRequests: [
      {
        assignments: [],
        request: { id: requestId, originatingThreadId: threadId, status: "pending" },
      },
    ] as never,
  });
  await vi.advanceTimersByTimeAsync(251);
  expect(f.call.view).toHaveBeenLastCalledWith({
    screen: "automation",
    threadId,
    tabId: null,
    focusedId,
    waitingRequestIds: [requestId],
  });
  expect(f.call.say).not.toHaveBeenCalled();
  f.dispose();
});

it("allows a different WebRTC-capable harness and does not infer audio from just a ready text catalog", () => {
  const f = setup();
  const initial = f.host.getSnapshot();
  const selected = voiceAccount(initial)!;
  const makeSnapshot = (voiceCalls: boolean) => {
    const driverKind = HarnessIdSchema.parse("native");
    const snapshot = {
      ...initial,
      harnesses: initial.harnesses
        .filter((row) => row.id === selected.harnessInstanceId)
        .map((row) => ({ ...row, driverKind })),
      environments: initial.environments
        .filter((row) => row.id === selected.environmentId)
        .map((row) => ({
          ...row,
          harnessDrivers: row.harnessDrivers.map((driver) => ({
            ...driver,
            driverKind,
            voiceCalls,
          })),
          harnessCatalogs: row.harnessCatalogs
            .filter((entry) => entry.harnessInstanceId === selected.harnessInstanceId)
            .map((entry) => ({ ...entry, driverKind, connections: [] })),
        })),
    };
    return snapshot;
  };
  expect(voiceAccount(makeSnapshot(false))).toBeNull();
  expect(voiceAccount(makeSnapshot(true))).toEqual(selected);
  const {
    environments: [computer],
  } = makeSnapshot(true);
  for (const change of [
    { connected: false },
    { can: { executeTasks: false } },
    { agentsStoppedSince: new Date().toISOString() },
    { harnessDrivers: [] },
    { harnessDrivers: computer!.harnessDrivers.map((driver) => ({ ...driver, accessModes: [] })) },
    { harnessCatalogs: computer!.harnessCatalogs.map((catalog) => ({ ...catalog, models: [] })) },
  ]) {
    expect(
      voiceAccount({
        ...makeSnapshot(true),
        voiceThreadId: null,
        environments: [{ ...computer!, ...change }],
      }),
    ).toBeNull();
  }
  f.dispose();
});
