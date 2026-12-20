import { testHostConnection } from "@opensteer/client/test-support";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  accessModeOptions,
  connectionModeDescriptions,
  executionComputers,
  selectionForExecutionComputer,
  showTaskComputerLabel,
  threadPlacementOptions,
  executionAccounts,
  type ExecutionSelection,
  type HostSnapshot,
  type HostClient,
} from "@opensteer/client/host";
import {
  useThreadHandoff,
  type ThreadHandoffController,
  useHostSnapshot,
} from "@opensteer/client/react";
import { MockHostClient } from "@opensteer/client/mock";
import { voiceAccount } from "@opensteer/client/voice";
import { scopedTranscriptFixture } from "@opensteer/client/test-support";
import { HarnessModelDescriptorSchema } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

// Voice's controls animate with Reanimated, which cannot load here; these tests are not about voice.
vi.mock("../voice/controls.js", () => ({
  VoiceDock: () => null,
  VoiceMic: () => null,
}));

import {
  EnvironmentIdSchema,
  ThreadIdSchema,
  createId,
  ExecutionSelectionSchema,
  HarnessInstanceIdSchema,
  type ThreadAccessMode,
} from "@opensteer/core";

import {
  mobile,
  navigation,
  ThreadSettingsScreen,
  NewThreadScreen,
  FirstMessageComposer,
  firstMessageExecution,
  firstMessageBlocker,
} from "./thread-settings.test-support.js";
// The real sheet and catalog against a movable Host snapshot: browsing cannot
// mutate, account changes can end continuation, review cannot reuse stale
// readiness or access declarations, and access must precede execution.
describe("Expo engine/account/model journeys", () => {
  const fixture = new MockHostClient({ automations: "absent", latencyMs: 0 });
  const rawBase = fixture.getSnapshot();
  fixture.dispose();
  // Narrow the fixture's Cursor driver to three access modes (omitting "auto") so
  // these mobile tests continue exercising unsupported-access-mode enforcement.
  const base: HostSnapshot = {
    ...rawBase,
    environments: rawBase.environments.map((environment) => ({
      ...environment,
      harnessDrivers: environment.harnessDrivers.map((driver) =>
        driver.driverKind === "cursor" && "accessModes" in driver && driver.accessModes
          ? {
              ...driver,
              accessModes: driver.accessModes.filter((mode) => mode !== "auto"),
            }
          : driver,
      ),
    })),
  };
  const placements = threadPlacementOptions(base.environments, base.harnesses);
  const codex = placements.find((p) => p.available && p.driverKind === "codex")!;
  const second = placements.find(
    (p) =>
      p.available && p.driverKind === "codex" && p.harnessInstanceId !== codex.harnessInstanceId,
  )!;
  const cursor = placements.find((p) => p.available && p.driverKind === "cursor")!;
  const original = base.threads.find((t) => t.environmentId === codex.environmentId)!;
  let root: Root | undefined;
  let snapshot: HostSnapshot;
  const listeners = new Set<() => void>();

  it("starts a task on the AI last picked", () => {
    const taskChoice = {
      environmentId: EnvironmentIdSchema.parse(cursor.environmentId),
      harnessInstanceId: HarnessInstanceIdSchema.parse(cursor.harnessInstanceId),
      modelSelection: cursor.modelSelection,
    };
    const terra = HarnessModelDescriptorSchema.parse({
      displayName: "GPT-6.1-Terra",
      isDefault: false,
      modelId: "gpt-6.1-terra",
      options: [
        {
          defaultValue: "medium",
          id: "effort",
          label: "Reasoning",
          type: "select",
          values: ["low", "medium", "high"].map((value) => ({ label: value, value })),
        },
      ],
      providerId: "openai",
    });
    const ranked: HostSnapshot = {
      ...base,
      environments: base.environments.map((environment) => ({
        ...environment,
        harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
          catalog.harnessInstanceId === codex.harnessInstanceId && catalog.status === "ready"
            ? {
                ...catalog,
                models: [terra],
              }
            : catalog,
        ),
      })),
      executionPreferences: { ...base.executionPreferences, history: [taskChoice] },
      voiceThreadId: null,
    };

    expect(firstMessageExecution(ranked).selection).toEqual(taskChoice);
  });

  const access = vi.fn(async (threadId: string, mode: ThreadAccessMode) => {
    const updated = {
      ...snapshot.threads.find((thread) => thread.id === threadId)!,
      accessMode: mode,
    };
    move({
      ...snapshot,
      threads: snapshot.threads.map((thread) => (thread.id === threadId ? updated : thread)),
    });
    return updated;
  });
  const execution = vi.fn(
    async (_threadId: string, _choice: unknown, _review?: unknown) => original,
  );
  const remember = vi.fn(async (_choice: unknown) => snapshot.executionPreferences);
  function move(next: HostSnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  let handoff: ThreadHandoffController;
  function PendingChoice() {
    handoff = useThreadHandoff(mobile.hostClient!, original.id, {
      waiting: 2,
      running: snapshot.runQueue.length > 0,
    });
    return null;
  }

  async function mount(draft = false, auto = false, history: readonly ExecutionSelection[] = []) {
    snapshot = {
      ...base,
      connection: "connected",
      session: "authenticated",
      runQueue: [],
      executionPreferences: {
        accessMode: auto ? "auto" : "approval-required",
        favorites: [],
        hiddenModels: [],
        history: history.map((choice) => ExecutionSelectionSchema.parse(choice)),
      },
      threads: [
        {
          ...original,
          status: "idle",
          accessMode: auto ? "auto" : "approval-required",
          environmentId: codex.environmentId,
          harnessInstanceId: codex.harnessInstanceId,
          modelLabel: codex.models[0]!.displayName,
          modelSelection: { ...codex.modelSelection, options: { effort: "high" } },
          continuationIdentity: codex.continuationIdentity,
          providerSessionId: "session-1",
        },
      ],
    };
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    mobile.hostClient = {
      ...scopedTranscriptFixture(() => snapshot, subscribe),
      load: async () => undefined,
      getSnapshot: () => snapshot,
      subscribe,
      watchPersonalResource: () => () => {},
      updateThreadAccess: access,
      updateThreadExecution: execution,
      rememberExecution: remember,
    } as unknown as HostClient;
    Object.assign(mobile.hostClient, { connection: testHostConnection(mobile.hostClient) });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        draft ? (
          <NewThreadScreen route={{ params: { deploymentId: "test-deployment" } }} />
        ) : (
          <>
            <PendingChoice />
            <ThreadSettingsScreen
              route={{ params: { deploymentId: "test-deployment", threadId: original.id } }}
            />
          </>
        ),
      ),
    );
  }
  const button = (text: string) =>
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.startsWith(text));
  async function press(text: string) {
    const target = button(text);
    expect(target, text).toBeDefined();
    await act(async () => target!.click());
  }
  async function browseSecond() {
    const engine = document.querySelector<HTMLButtonElement>('[aria-label="Agent: Codex"]');
    expect(engine).not.toBeNull();
    await act(async () => engine!.click());
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    const title = executionAccounts(placements, {
      environmentId: codex.environmentId,
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: codex.modelSelection,
    }).find((row) => row.placement.harnessInstanceId === second.harnessInstanceId)!.title;
    await press(title);
  }
  afterEach(async () => {
    const artifacts =
      process.env.OPENSTEER_ENGINE_INSPECTION_ARTIFACT_DIR ??
      join(tmpdir(), "opensteer-expo-picker-evidence");
    await mkdir(artifacts, { recursive: true });
    await writeFile(
      join(artifacts, `${expect.getState().currentTestName!.replace(/[^a-z0-9]+/giu, "-")}.json`),
      JSON.stringify(
        {
          journey: expect.getState().currentTestName,
          html: document.body.innerHTML,
          access: access.mock.calls,
          execution: execution.mock.calls,
          remembered: remember.mock.calls,
        },
        null,
        2,
      ) + "\n",
    );
    await act(async () => root?.unmount());
    root = undefined;
    mobile.hostClient = null;
    document.body.replaceChildren();
    listeners.clear();
    access.mockClear();
    execution.mockClear();
    remember.mockClear();
    navigation.goBack.mockClear();
  });

  it("is one list the sheet can size, with nothing pinned beside it", async () => {
    // iOS sizes a form sheet's list to each detent; a sibling pinned below it
    // stays where the smaller detent left it and the list runs on underneath.
    for (const draft of [false, true]) {
      await mount(draft);
      const sheet = document.body.firstElementChild!.firstElementChild!;
      expect(sheet.getAttribute("data-scroll")).toBe("y");
      expect(sheet.nextElementSibling).toBeNull();
      expect(sheet.querySelector('[aria-label="This conversation"]')).not.toBeNull();
      await act(async () => root?.unmount());
      document.body.replaceChildren();
    }
  });

  it("draws the sheets' one bar: Back only on a step inside it, and one Close that only closes", async () => {
    await mount();
    const closes = () => [...document.querySelectorAll<HTMLElement>('[aria-label="Close"]')];
    const back = () => document.querySelector<HTMLElement>('[aria-label="Back"]');
    // Search is the list's own field, never a second control in the bar.
    expect(
      document.querySelector('input[aria-label="Search all AIs"], [aria-label="Search all AIs"]'),
    ).not.toBeNull();
    expect(closes()).toHaveLength(1);
    expect(back()).toBeNull();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    expect(back()).not.toBeNull();
    expect(closes()).toHaveLength(1);
    await act(async () => back()!.click());
    expect(back()).toBeNull();
    expect(navigation.goBack).not.toHaveBeenCalled();
    await act(async () => closes()[0]!.click());
    expect(navigation.goBack).toHaveBeenCalledOnce();
    expect(access).not.toHaveBeenCalled();
    expect(execution).not.toHaveBeenCalled();
  });

  it("waits for a connection for a task or AIs this phone does not hold, and never calls them gone", async () => {
    const gate = () => document.querySelector('[data-testid="connection-gate"]');
    await mount();
    const held = snapshot;
    await act(async () => move({ ...held, connection: "offline", network: "offline" }));
    // What it holds stays, with the connection gone.
    expect(gate()).toBeNull();
    expect(document.querySelector('[aria-label="This conversation"]')).not.toBeNull();
    await act(async () =>
      move({ ...held, connection: "offline", network: "offline", threads: [] }),
    );
    expect(gate()?.textContent).toContain("This task isn't saved on this phone");
    expect(document.body.textContent).not.toContain("deleted");
    await act(async () => move(held));
    expect(gate()).toBeNull();
    expect(document.querySelector('[aria-label="This conversation"]')).not.toBeNull();

    await act(async () => root?.unmount());
    document.body.replaceChildren();
    await mount(true);
    await act(async () =>
      move({ ...snapshot, connection: "offline", harnesses: [], network: "offline" }),
    );
    expect(gate()?.textContent).toContain("Your AIs aren't saved on this phone");
  });

  it("says a choice made offline was not changed, not that the computer closed", async () => {
    await mount(true);
    await act(async () => move({ ...snapshot, connection: "offline", network: "offline" }));
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    await press("Full access");
    expect(document.body.textContent).toContain("Not changed. You're offline.");
    expect(document.body.textContent).not.toContain("no longer open");
  });

  it("stages a different account, supports Undo, and switches only on Send", async () => {
    await mount();
    await browseSecond();
    expect(access).not.toHaveBeenCalled();
    expect(execution).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
    expect(handoff.notice).toContain("Send to transfer context");
    expect(handoff.notice).toContain("Also applies to 2 waiting messages.");
    expect(button("Use Codex")).toBeUndefined();
    await act(async () => handoff.cancel());
    expect(handoff.notice).toBeNull();
    expect(execution).not.toHaveBeenCalled();
    await press("alex@opensteer.test");
    await act(async () => handoff.commit());
    expect(handoff.notice).toBeNull();
    expect(execution).toHaveBeenCalledExactlyOnceWith(
      original.id,
      {
        harnessInstanceId: second.harnessInstanceId,
        modelSelection: { ...second.modelSelection, options: { effort: "high" } },
      },
      { expectedProviderSessionId: "session-1" },
    );
    expect(access).not.toHaveBeenCalled();
  });

  it("signs in to a signed-out account as a step of this sheet, and Back returns to it", async () => {
    await mount();
    const begin = vi.fn(async (command: { readonly type: string }) => ({
      authentication: { status: "not-started" },
      environmentStatus: "connected",
      type: command.type,
    }));
    Object.assign(mobile.hostClient!, {
      dispatch: begin,
      refresh: async () => undefined,
      rpc: {
        "harness.authentication.get": async () => ({
          ok: true,
          data: {
            authentication: { status: "not-started" },
            environmentStatus: "connected",
          },
        }),
      },
    });
    await act(async () =>
      move({
        ...snapshot,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
            catalog.harnessInstanceId === second.harnessInstanceId
              ? {
                  connections: [],
                  detail: "Sign in required",
                  driverKind: catalog.driverKind,
                  harnessInstanceId: catalog.harnessInstanceId,
                  models: [],
                  setupMethods: [
                    { kind: "device-code", label: "Sign in", methodId: "device-code" },
                  ],
                  status: "authentication-required",
                }
              : catalog,
          ),
        })),
      } as HostSnapshot),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    await press("Codex 2");
    // Nothing is presented over the sheet: the sign-in takes its place, under one bar named for
    // it, with Back to the picker and the sheet's one Close.
    expect(document.querySelector("section")).toBeNull();
    expect(
      Array.from(document.querySelectorAll('[role="header"]')).map((title) => title.textContent),
    ).toEqual(["Sign in to Codex"]);
    expect(document.querySelectorAll('[aria-label="Back"]')).toHaveLength(1);
    expect(document.querySelectorAll('[aria-label="Close"]')).toHaveLength(1);
    expect(button("Codex 2")).toBeUndefined();
    await vi.waitFor(
      () =>
        expect(begin, "the sheet never began signing that account in").toHaveBeenCalledWith(
          expect.objectContaining({
            harnessInstanceId: second.harnessInstanceId,
            type: "harness.authentication.begin",
          }),
        ),
      { timeout: 2_000 },
    );

    // Back leaves the sign-in and returns to this conversation's accounts, closing nothing.
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[aria-label="Back"][aria-description^="Returns"]')!
        .click(),
    );
    expect(button("Codex 2")).toBeDefined();
    expect(
      Array.from(document.querySelectorAll('[role="header"]')).map((title) => title.textContent),
    ).toEqual(["This conversation"]);
    expect(navigation.goBack).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "harness.authentication.cancel" }),
    );
  });

  it("closes the whole sheet from the sign-in step's Close", async () => {
    await mount();
    Object.assign(mobile.hostClient!, {
      dispatch: async (command: { readonly type: string }) => ({
        authentication: { status: "not-started" },
        environmentStatus: "connected",
        type: command.type,
      }),
      refresh: async () => undefined,
      rpc: {
        "harness.authentication.get": async () => ({
          ok: true,
          data: {
            authentication: { status: "not-started" },
            environmentStatus: "connected",
          },
        }),
      },
    });
    await act(async () =>
      move({
        ...snapshot,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
            catalog.harnessInstanceId === second.harnessInstanceId
              ? {
                  connections: [],
                  detail: "Sign in required",
                  driverKind: catalog.driverKind,
                  harnessInstanceId: catalog.harnessInstanceId,
                  models: [],
                  setupMethods: [
                    { kind: "device-code", label: "Sign in", methodId: "device-code" },
                  ],
                  status: "authentication-required",
                }
              : catalog,
          ),
        })),
      } as HostSnapshot),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    await press("Codex 2");
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click(),
    );
    expect(navigation.goBack).toHaveBeenCalledOnce();
  });

  it("offers only accounts that can carry a call when one engine supports voice", async () => {
    await mount();
    await act(async () => move({ ...snapshot, voiceThreadId: original.id }));
    expect(document.querySelector('[aria-label^="Engine:"]')).toBeNull();
    expect(button(cursor.models[0]!.displayName)).toBeUndefined();
    await press(codex.models[1]!.displayName);
    expect(execution).toHaveBeenCalledExactlyOnceWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: expect.objectContaining({ modelId: codex.models[1]!.modelId }),
    });
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    const others = executionAccounts(placements, {
      environmentId: codex.environmentId,
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: codex.modelSelection,
    }).find((row) => row.placement.harnessInstanceId === second.harnessInstanceId)!;
    expect(button(others.title)).toBeDefined();
  });

  it.each(["removed", "previous"])("closes editing when the call is %s", async (status) => {
    await mount();
    const id = ThreadIdSchema.parse(original.id);
    await act(async () => move({ ...snapshot, voiceThreadId: id }));
    expect(document.querySelector('[aria-label="This conversation"]')).not.toBeNull();
    const current = status === "removed" ? id : createId("thread");
    await act(async () =>
      move({
        ...snapshot,
        voiceThreadId: current,
        personalSettings: {
          ...snapshot.personalSettings!,
          voiceThreadId: current,
          voiceHistories: [{ id, createdAt: "2026-10-08T10:00:00Z", removed: true }],
        },
      }),
    );
    expect(document.body.textContent).toContain("Their settings can’t be changed.");
    expect(document.querySelector('[aria-label="This conversation"]')).toBeNull();
    expect(execution).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "rechecks another engine's call support (%s) before applying a switch",
    async (stillReady) => {
      await mount();
      const setCalls = (voiceCalls: boolean) =>
        move({
          ...snapshot,
          voiceThreadId: original.id,
          environments: snapshot.environments.map((environment) => ({
            ...environment,
            harnessDrivers: environment.harnessDrivers.map((driver) =>
              driver.driverKind === cursor.driverKind ? { ...driver, voiceCalls } : driver,
            ),
          })),
        });
      await act(async () => setCalls(true));
      await press("Cursor");
      await press(cursor.models[0]!.displayName);
      expect(button("Use Cursor")).toBeDefined();
      await act(async () => setCalls(stillReady));
      await press("Use Cursor");
      if (!stillReady) {
        expect(execution).not.toHaveBeenCalled();
        return;
      }
      expect(execution.mock.calls[0]?.[1]).toMatchObject({
        harnessInstanceId: cursor.harnessInstanceId,
        modelSelection: { modelId: cursor.models[0]!.modelId },
      });
      const selected = voiceAccount({
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          harnessInstanceId: HarnessInstanceIdSchema.parse(cursor.harnessInstanceId),
          modelSelection: cursor.modelSelection,
        })),
      });
      expect(selected).toEqual({
        environmentId: cursor.environmentId,
        harnessInstanceId: cursor.harnessInstanceId,
      });
    },
  );

  it("restores options for the account and model rather than reusing same-model current values", async () => {
    const remembered = {
      environmentId: second.environmentId,
      harnessInstanceId: second.harnessInstanceId,
      modelSelection: {
        ...second.modelSelection,
        options: { effort: "medium", speed: "priority" },
      },
    };
    await mount(false, false, [remembered]);
    await browseSecond();
    expect(execution).not.toHaveBeenCalled();
    await act(async () => handoff.commit());
    expect(execution.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: { options: { effort: "medium", speed: "priority" } },
    });
  });

  it("requires an explicit supported access mode, then updates access before execution", async () => {
    await mount(false, true);
    await press("Cursor");
    await press(cursor.models[0]!.displayName);
    expect(document.body.textContent).toContain("Cursor cannot enforce this mode");
    expect(button("Use Cursor")?.disabled).toBe(true);
    expect(access).not.toHaveBeenCalled();
    expect(execution).not.toHaveBeenCalled();
    await press("Supervised");
    await press("Use Cursor");
    expect(access).toHaveBeenCalledExactlyOnceWith(original.id, "approval-required");
    expect(execution.mock.calls[0]?.[1]).toMatchObject({
      harnessInstanceId: cursor.harnessInstanceId,
    });
    expect(access.mock.invocationCallOrder[0]).toBeLessThan(execution.mock.invocationCallOrder[0]!);
  });

  it("does not change execution when the reviewed access update fails", async () => {
    access.mockRejectedValueOnce(new Error("Access refused"));
    await mount(false, true);
    await press("Cursor");
    await press(cursor.models[0]!.displayName);
    await press("Full access");
    await press("Use Cursor");
    expect(document.body.textContent).toContain("Couldn't confirm this change.");
    expect(execution).not.toHaveBeenCalled();
  });

  it("changes reasoning and model on the same account during a run", async () => {
    await mount();
    await act(async () =>
      move({
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          purpose: "task",
          status: "running",
        })),
        runQueue: [
          { threadId: original.id, status: "running" } as HostSnapshot["runQueue"][number],
        ],
      }),
    );
    await act(async () =>
      document
        .querySelector<HTMLElement>('[role="adjustable"]')!
        .dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
    );
    expect(execution).toHaveBeenCalledExactlyOnceWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: { ...codex.modelSelection, options: { effort: "medium" } },
    });
    await press(codex.models[1]!.displayName);
    expect(execution).toHaveBeenLastCalledWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: expect.objectContaining({ modelId: codex.models[1]!.modelId }),
    });
    expect(access).not.toHaveBeenCalled();
  });

  it("switches accounts while a reply runs, and says the reply finishes first", async () => {
    await mount();
    await act(async () =>
      move({
        ...snapshot,
        runQueue: [{ threadId: original.id } as HostSnapshot["runQueue"][number]],
      }),
    );
    await browseSecond();
    expect(handoff.notice).toContain("The current reply finishes first.");
    await act(async () => handoff.commit());
    expect(execution).toHaveBeenCalledExactlyOnceWith(
      original.id,
      {
        harnessInstanceId: second.harnessInstanceId,
        modelSelection: expect.objectContaining({ modelId: second.modelSelection.modelId }),
      },
      { expectedProviderSessionId: "session-1" },
    );
  });

  it("does not apply a review after the target account disappears", async () => {
    await mount();
    await browseSecond();
    await act(async () =>
      move({
        ...snapshot,
        harnesses: snapshot.harnesses.filter(({ id }) => id !== second.harnessInstanceId),
      }),
    );
    expect(handoff.blocked).toBeTruthy();
    await expect(handoff.commit()).rejects.toThrow();
    expect(execution).not.toHaveBeenCalled();
  });

  it("does not transfer to a replacement login on the same account", async () => {
    await mount();
    await browseSecond();
    await act(async () =>
      move({
        ...snapshot,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
            catalog.status === "ready" && catalog.harnessInstanceId === second.harnessInstanceId
              ? {
                  ...catalog,
                  continuationIdentity: {
                    ...catalog.continuationIdentity,
                    continuationKey: "runner:v1:" + "A".repeat(43),
                  },
                }
              : catalog,
          ),
        })),
      }),
    );
    expect(handoff.blocked).toContain("account changed");
    await expect(handoff.commit()).rejects.toThrow("account changed");
    expect(execution).not.toHaveBeenCalled();
  });

  it("picking the original account clears the transfer without changing settings", async () => {
    await mount();
    await browseSecond();
    expect(handoff.selection?.harnessInstanceId).toBe(second.harnessInstanceId);
    await press("demo@opensteer.test");
    expect(handoff.notice).toBeNull();
    expect(execution).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });

  it("retains an unsent choice offline and rejects a stale session on reconnect", async () => {
    await mount();
    await browseSecond();
    await act(async () => move({ ...snapshot, network: "offline" }));
    expect(handoff.blocked).toContain("Reconnect");
    await expect(handoff.commit()).rejects.toThrow("Reconnect");
    await act(async () =>
      move({
        ...snapshot,
        network: "online",
        threads: snapshot.threads.map((t) => ({ ...t, providerSessionId: "another-session" })),
      }),
    );
    expect(handoff.blocked).toContain("new session");
    await expect(handoff.commit()).rejects.toThrow("new session");
    expect(execution).not.toHaveBeenCalled();
    expect(handoff.selection?.harnessInstanceId).toBe(second.harnessInstanceId);
  });

  it("clears the draft when another device has applied the same choice", async () => {
    await mount();
    await browseSecond();
    const selection = handoff.selection!;
    expect(selection.harnessInstanceId).toBe(second.harnessInstanceId);
    await act(async () =>
      move({ ...snapshot, threads: snapshot.threads.map((t) => ({ ...t, ...selection })) }),
    );
    expect(handoff.selection).toBeUndefined();
    await act(async () => handoff.commit());
    expect(execution).not.toHaveBeenCalled();
  });

  it("keeps the pending choice when the Host refuses the switch", async () => {
    await mount();
    await browseSecond();
    execution.mockRejectedValueOnce(new Error("Conflict"));
    await expect(handoff.commit()).rejects.toThrow("Conflict");
    expect(handoff.selection?.harnessInstanceId).toBe(second.harnessInstanceId);
    expect(execution).toHaveBeenCalledTimes(1);
  });

  it("browses AI chips without mutation and picks a model", async () => {
    await mount(true);
    await press("Cursor");
    expect(remember).not.toHaveBeenCalled();
    await press(cursor.models[0]!.displayName);
    expect(remember).toHaveBeenCalledExactlyOnceWith({
      selection: expect.objectContaining({ harnessInstanceId: cursor.harnessInstanceId }),
    });
    // Models with options keep the sheet open so options can be adjusted in place.
    if (navigation.goBack.mock.calls.length === 0) {
      await press("Done");
    }
    expect(navigation.goBack).toHaveBeenCalled();
  });

  it("blocks a draft's send until the person selects an enforceable access mode", async () => {
    await mount(true, true, [
      {
        environmentId: cursor.environmentId,
        harnessInstanceId: cursor.harnessInstanceId,
        modelSelection: cursor.modelSelection,
      },
    ]);
    await act(async () => root!.unmount());
    const onSend = vi.fn();
    function Draft() {
      const { snapshot: live } = useHostSnapshot(mobile.hostClient!);
      const execution = firstMessageExecution(live);
      const input = useRef<import("@opensteer/client/references").ComposerEditorHandle | null>(
        null,
      );
      const staged = {
        items: [],
        notice: null,
        remove: vi.fn(),
        retry: vi.fn(),
        pick: vi.fn(),
      } as unknown as Parameters<typeof FirstMessageComposer>[0]["staged"];
      return (
        <FirstMessageComposer
          blocker={firstMessageBlocker({
            attachmentsReady: true,
            execution,
          })}
          held={false}
          execution={execution}
          hostClient={mobile.hostClient!}
          inputRef={input}
          onChangeText={() => undefined}
          onChooseAI={() => undefined}
          onSend={onSend}
          placeholder="Task"
          usageScope={{ deploymentId: "deployment-1", userId: "user-1" }}
          quote={null}
          onRemoveQuote={() => undefined}
          savedAttachmentKeys={[]}
          selectionLabel={cursor.models[0]!.displayName}
          sending={false}
          staged={staged}
          text="Start this task"
          avoidKeyboard={false}
        >
          {null}
        </FirstMessageComposer>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<Draft />));
    expect(button("Send message")?.disabled).toBe(true);
    expect(document.body.textContent).toContain("Cursor can't run in Auto");
    const capsule = document.querySelector('[aria-label^="AI: Cursor"]');
    expect(capsule?.getAttribute("aria-description")).toContain(
      "Cursor can't run in Auto. Choose another access mode.",
    );
    expect(document.querySelector('[aria-label^="Access:"]')).toBeNull();
    const { beginFirstMessagePickerAttempt } =
      await import("../thread/first-message-picker-attempt.js");
    const attempt = beginFirstMessagePickerAttempt();
    const accepted = vi.fn();
    void attempt.result.then(accepted);
    await act(async () =>
      root!.render(
        <NewThreadScreen
          route={{ params: { deploymentId: "test-deployment", pickerAttemptId: attempt.id } }}
        />,
      ),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((button) =>
        button.textContent?.startsWith("AutoCursor"),
      )?.disabled,
    ).toBe(true);
    expect(remember).not.toHaveBeenCalled();
    let complete: (() => void) | undefined;
    remember.mockImplementationOnce(async () => {
      move({
        ...snapshot,
        executionPreferences: { ...snapshot.executionPreferences, accessMode: "approval-required" },
      });
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      return snapshot.executionPreferences;
    });
    await press("Supervised");
    expect(remember).toHaveBeenCalledExactlyOnceWith({ accessMode: "approval-required" });
    expect(onSend).not.toHaveBeenCalled();
    // A choice is kept as it is made: the bar's Close is the one way out, never a Done beside it.
    expect(button("Done")).toBeUndefined();
    expect(document.querySelectorAll('[aria-label="Close"]')).toHaveLength(1);
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click(),
    );
    expect(accepted).not.toHaveBeenCalled();
    await act(async () => complete!());
    expect(accepted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ harnessInstanceId: cursor.harnessInstanceId }),
    );
    await act(async () => root!.render(<Draft />));
    expect(button("Send message")?.disabled).toBe(false);
    await press("Send message");
    expect(onSend).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("keeps one single-line AI capsule with full reasoning and access semantics", async () => {
    const { ComposerPills } = await import("../thread/composer-pills.js");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <ComposerPills
          accessMode="auto"
          accessModes={cursor.accessModes}
          disabledReason={null}
          engineName="Cursor"
          modelLabel="Composer 2.5"
          model={codex.models[0]!}
          modelOptions={{ effort: "high" }}
          onOpenModel={() => undefined}
          onPresent={() => undefined}
        />,
      ),
    );
    const capsule = document.querySelector('[aria-label="AI: Cursor · Composer 2.5 · High"]');
    expect(capsule?.textContent).toBe("Composer 2.5 High · Unavailable");
    expect(document.querySelectorAll("button")).toHaveLength(1);
    expect(capsule?.getAttribute("aria-description")).toContain("Access: Auto");
    expect(capsule?.getAttribute("aria-description")).toContain("Cursor cannot enforce this mode");
    expect(capsule?.querySelectorAll('[data-lines="1"][data-ellipsis="tail"]')).toHaveLength(1);
  });

  it("edits the current choice's options and access from the root sheet", async () => {
    await mount();
    await act(async () =>
      move({
        ...snapshot,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
            catalog.harnessInstanceId !== codex.harnessInstanceId
              ? catalog
              : {
                  ...catalog,
                  models: catalog.models.map((model) =>
                    model.modelId !== codex.models[0]!.modelId
                      ? model
                      : {
                          ...model,
                          options: [
                            ...model.options,
                            {
                              type: "toggle" as const,
                              id: "cache",
                              label: "Cache",
                              defaultValue: false,
                            },
                          ],
                        },
                  ),
                },
          ),
        })),
      }),
    );

    expect(document.body.textContent).toContain(codex.models[0]!.displayName);
    await act(async () =>
      document
        .querySelector<HTMLElement>('[role="adjustable"]')!
        .dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
    );
    expect(execution).toHaveBeenCalledExactlyOnceWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: { ...codex.modelSelection, options: { effort: "medium" } },
    });
    expect(navigation.goBack).not.toHaveBeenCalled();
    await press("Fast");
    expect(execution).toHaveBeenLastCalledWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: { ...codex.modelSelection, options: { effort: "high", speed: "priority" } },
    });
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Cache"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle!.click());
    expect(execution).toHaveBeenLastCalledWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: { ...codex.modelSelection, options: { effort: "high", cache: true } },
    });
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    await press("Full access");
    expect(access).toHaveBeenCalledExactlyOnceWith(original.id, "full-access");
    expect(navigation.goBack).not.toHaveBeenCalled();
  });

  it("keeps a released reasoning step shown until its change settles", async () => {
    await mount();
    let settle: (thread: typeof original) => void = () => undefined;
    execution.mockImplementationOnce(
      () => new Promise<typeof original>((resolve) => (settle = resolve)),
    );
    const ladder = () => document.querySelector<HTMLElement>('[role="adjustable"]')!;
    expect(ladder().parentElement!.textContent).toContain("High");
    await act(async () =>
      ladder().dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      ),
    );
    // A slow link must not snap the slider back while the change is on its way.
    expect(ladder().parentElement!.textContent).toContain("Medium");
    // Once it settles the Host's word stands: here it never took the change.
    await act(async () => settle(original));
    expect(ladder().parentElement!.textContent).toContain("High");
  });

  it("returns reasoning to the automatic choice", async () => {
    await mount();
    await act(async () =>
      move({
        ...snapshot,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          harnessCatalogs: environment.harnessCatalogs.map((catalog) => ({
            ...catalog,
            models: catalog.models.map((model) => ({
              ...model,
              options: model.options.map((option) =>
                option.type === "select" && option.id === "effort"
                  ? { ...option, values: [{ value: "auto", label: "Default" }, ...option.values] }
                  : option,
              ),
            })),
          })),
        })),
      }),
    );
    await press("Default");
    expect(execution).toHaveBeenCalledExactlyOnceWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: { ...codex.modelSelection, options: { effort: "auto" } },
    });
    expect(navigation.goBack).not.toHaveBeenCalled();
  });

  it("opens This conversation from the usage notice", async () => {
    await mount();
    const { UsageNotice } = await import("../thread/usage-notice.js");
    const { usageLimitNotice } = await import("@opensteer/client/host");
    const exhausted = {
      ...codex,
      observedConnections: [
        {
          accountLabel: "demo@opensteer.test",
          authKind: "subscription" as const,
          billingLabel: "Pro",
          connectionSlot: "chatgpt",
          label: "ChatGPT",
          status: "connected" as const,
          usage: {
            limitReached: true,
            observedAt: new Date().toISOString(),
            windows: [
              {
                label: "weekly",
                resetsAt: new Date(Date.now() + 86400000).toISOString(),
                usedPercent: 100,
              },
            ],
          },
        },
      ],
    };
    const selection = {
      environmentId: codex.environmentId,
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: codex.modelSelection,
    };
    await act(async () =>
      root!.render(
        <UsageNotice
          notice={usageLimitNotice({
            placements: [exhausted, second],
            selection,
            scope: { deploymentId: "test-deployment", userId: "test-user" },
          })}
          onOpen={() =>
            root!.render(
              <ThreadSettingsScreen
                route={{
                  params: {
                    deploymentId: "test-deployment",
                    threadId: original.id,
                    conversation: true,
                  },
                }}
              />,
            )
          }
        />,
      ),
    );
    expect(document.body.textContent).toContain("Codex usage limit · Resets");
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label^="Codex usage limit"]')!.click(),
    );
    expect(document.body.textContent).toContain("This conversation");
    expect(document.body.textContent).toContain("Account");
  });

  it("shows a failed access mutation without changing the selected access", async () => {
    await mount();
    access.mockRejectedValueOnce(new Error("Access refused"));
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    await press("Full access");
    expect(document.body.textContent).toContain("Couldn't confirm this change.");
    expect(snapshot.threads[0]!.accessMode).toBe("approval-required");
    expect(execution).not.toHaveBeenCalled();
  });

  it("arms a one-message context boundary with Undo and no settings writes", async () => {
    await mount();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    await press("Clear context for next message");
    expect(handoff.freshContext).toBe(true);
    expect(handoff.selection).toBeUndefined();
    expect(handoff.notice).toContain("without earlier messages");
    await act(async () => handoff.cancel());
    expect(handoff.notice).toBeNull();
    expect(execution).not.toHaveBeenCalled();
  });

  it("starts fresh on the current route only after review", async () => {
    await mount();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    await press("Start fresh with Codex");
    expect(execution).not.toHaveBeenCalled();
    await press("Start fresh");
    expect(execution).toHaveBeenCalledExactlyOnceWith(
      original.id,
      expect.objectContaining({ harnessInstanceId: codex.harnessInstanceId }),
      { expectedProviderSessionId: "session-1" },
    );
  });

  it("offers the person's own task all four modes, Auto-accept edits among them", async () => {
    await mount();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    for (const option of accessModeOptions) {
      expect(document.body.textContent).toContain(option.label);
      expect(document.body.textContent).toContain(option.description);
    }
  });

  it("uses connectionModeDescriptions when the task was started by a connected agent or a chat", async () => {
    await mount();
    await act(async () => {
      move({
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === original.id ? { ...thread, startedByOther: true } : thread,
        ),
      });
    });
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );
    expect(document.body.textContent).toContain(connectionModeDescriptions["approval-required"]);
    expect(document.body.textContent).not.toContain(
      "unless a rule you set in the engine already allows it",
    );
  });

  it("scopes new-task execution and NewThread to the chosen computer, re-resolving from history or default", async () => {
    const homeEnv = base.environments.find((env) => env.kind === "main")!;
    const macBookEnv = base.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const macBookClaude = base.harnesses.find((h) => h.environmentId === macBookEnv.id)!;

    // Single-computer view hides picker and task label; two computers show both.
    expect(executionComputers({ environments: [homeEnv], machines: base.machines })).toHaveLength(
      1,
    );
    expect(
      executionComputers({ environments: [homeEnv, macBookEnv], machines: base.machines }),
    ).toHaveLength(2);
    expect(
      showTaskComputerLabel({
        environmentId: homeEnv.id,
        environments: [homeEnv],
        machines: base.machines,
      }),
    ).toBe(false);
    expect(
      showTaskComputerLabel({
        environmentId: homeEnv.id,
        environments: [homeEnv, macBookEnv],
        machines: base.machines,
      }),
    ).toBe(true);
    expect(
      showTaskComputerLabel({
        environmentId: macBookEnv.id,
        environments: [homeEnv, { ...macBookEnv, can: { executeTasks: false }, connected: false }],
        machines: base.machines,
      }),
    ).toBe(true);

    // Default computer is Home, filtering placements to Home only.
    const onHome = firstMessageExecution(base);
    expect(onHome.environmentId).toBe(homeEnv.id);
    expect(onHome.placements.every((p) => p.environmentId === homeEnv.id)).toBe(true);

    // Switching to Alex's MacBook Pro filters placements and resolves to MacBook's default.
    const onMacBook = firstMessageExecution(base, null, macBookEnv.id);
    expect(onMacBook.environmentId).toBe(macBookEnv.id);
    expect(onMacBook.placements.map((p) => p.environmentId)).toEqual([macBookEnv.id]);
    expect(onMacBook.selection).toMatchObject({
      environmentId: macBookEnv.id,
      harnessInstanceId: macBookClaude.id,
    });

    // History for MacBook Pro wins over its default when switching back.
    const macBookHistory = ExecutionSelectionSchema.parse({
      environmentId: EnvironmentIdSchema.parse(macBookEnv.id),
      harnessInstanceId: HarnessInstanceIdSchema.parse(macBookClaude.id),
      modelSelection: {
        modelId: onMacBook.placements[0]!.models.at(-1)!.modelId,
        options: {},
        providerId: onMacBook.placements[0]!.models.at(-1)!.providerId,
      },
    });
    const withHistory: HostSnapshot = {
      ...base,
      executionPreferences: {
        ...base.executionPreferences,
        history: [
          ExecutionSelectionSchema.parse({
            environmentId: EnvironmentIdSchema.parse(homeEnv.id),
            harnessInstanceId: HarnessInstanceIdSchema.parse(codex.harnessInstanceId),
            modelSelection: codex.modelSelection,
          }),
          macBookHistory,
        ],
      },
    };
    expect(
      selectionForExecutionComputer({
        environmentId: macBookEnv.id,
        history: withHistory.executionPreferences.history,
        placements: threadPlacementOptions(withHistory.environments, withHistory.harnesses),
      }),
    ).toMatchObject({
      environmentId: macBookEnv.id,
      harnessInstanceId: macBookClaude.id,
      modelSelection: { modelId: macBookHistory.modelSelection.modelId },
    });

    // Restoring the last used computer from executionPreferences.history picks MacBook Pro directly.
    const restoredMacBook = firstMessageExecution({
      ...base,
      executionPreferences: {
        ...base.executionPreferences,
        history: [macBookHistory],
      },
    });
    expect(restoredMacBook.environmentId).toBe(macBookEnv.id);
    expect(restoredMacBook.blocked).toBeNull();
    expect(restoredMacBook.selection).toMatchObject({
      environmentId: macBookEnv.id,
      harnessInstanceId: macBookClaude.id,
      modelSelection: { modelId: macBookHistory.modelSelection.modelId },
    });

    // If that remembered laptop is removed, firstMessageExecution falls back to Home unblocked.
    const removedLaptopFallback = firstMessageExecution({
      ...base,
      environments: [homeEnv],
      executionPreferences: {
        ...base.executionPreferences,
        history: [macBookHistory],
      },
    });
    expect(removedLaptopFallback.environmentId).toBe(homeEnv.id);
    expect(removedLaptopFallback.blocked).toBeNull();
    expect(removedLaptopFallback.selection?.environmentId).toBe(homeEnv.id);

    // NewThread sheet scoped to MacBook Pro shows only MacBook Pro's engines.
    await mount(true);
    await act(async () => move(withHistory));
    await act(async () =>
      root!.render(
        <NewThreadScreen
          route={{ params: { deploymentId: "test-deployment", environmentId: macBookEnv.id } }}
        />,
      ),
    );
    expect(document.body.textContent).toContain("Claude Code");
    expect(document.body.textContent).not.toContain("GPT-5.6-Sol");

    // Changing a model option on MacBook Pro validates against MacBook Pro's selection rather
    // than global history[0] (which is Home), so adjusting the reasoning slider succeeds.
    const ladder = document.querySelector<HTMLElement>('[role="adjustable"]');
    expect(ladder).not.toBeNull();
    remember.mockClear();
    await act(async () =>
      ladder!.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      ),
    );
    expect(remember).toHaveBeenCalledWith({
      selection: expect.objectContaining({
        environmentId: macBookEnv.id,
        harnessInstanceId: macBookClaude.id,
        modelSelection: expect.objectContaining({
          modelId: macBookHistory.modelSelection.modelId,
        }),
      }),
    });
    expect(document.body.textContent).not.toContain("The selected model or account changed");
  });

  /** Counts the quiet looks at each computer, by the computer. */
  function watchRefresh() {
    const refresh = vi.fn(async (_input: { environmentId: string; force?: boolean }) => ({
      data: {},
      ok: true,
    }));
    Object.assign(mobile.hostClient!, {
      refresh: async () => undefined,
      rpc: { "harness.catalog.refresh": refresh },
    });
    return refresh;
  }

  it("looks again once at each manageable computer the sheet comes to", async () => {
    const home = base.environments.find(({ kind }) => kind === "main")!;
    const laptop = base.environments.find(({ name }) => name === "Alex's MacBook Pro")!;
    await mount(true);
    await act(async () => root!.unmount());
    const refresh = watchRefresh();
    const open = async (environmentId: string) =>
      act(async () =>
        root!.render(
          <NewThreadScreen
            route={{ params: { deploymentId: "test-deployment", environmentId } }}
          />,
        ),
      );
    const reopen = () =>
      (root = createRoot(document.body.appendChild(document.createElement("div"))));
    const asked = () => refresh.mock.calls.map(([input]) => input.environmentId);

    reopen();
    await open(home.id);
    await open(laptop.id);
    await open(home.id);
    expect(asked()).toEqual([home.id, laptop.id]);
    for (const [input] of refresh.mock.calls) expect(input).not.toHaveProperty("force");

    // A sheet opened again is a new look.
    await act(async () => root!.unmount());
    reopen();
    await open(home.id);
    expect(asked()).toEqual([home.id, laptop.id, home.id]);

    // Another person's computer is not theirs to check.
    refresh.mockClear();
    await act(async () => root!.unmount());
    snapshot = {
      ...snapshot,
      environments: snapshot.environments.map((environment) => ({
        ...environment,
        harnessAuthenticationAllowed: false,
      })),
    };
    reopen();
    await open(home.id);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("shows what a blocked account needs on its computer, and none of it in a search", async () => {
    await mount();
    const refresh = watchRefresh();
    const failed = (connected: boolean) =>
      move({
        ...snapshot,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          connected: connected && environment.connected,
          harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
            catalog.harnessInstanceId === codex.harnessInstanceId
              ? {
                  connections: [],
                  detail: "Codex stopped answering",
                  driverKind: catalog.driverKind,
                  harnessInstanceId: catalog.harnessInstanceId,
                  models: [],
                  setupMethods: [],
                  status: "error",
                }
              : catalog,
          ),
        })),
      } as HostSnapshot);
    await act(async () => failed(true));
    const row = () => document.querySelector<HTMLButtonElement>('[aria-label="Try again, Main"]');
    expect(row()?.textContent).toContain("Codex stopped answering");
    refresh.mockClear();
    await act(async () => row()!.click());
    expect(refresh).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ harnessInstanceId: codex.harnessInstanceId }),
    );

    const field = document.querySelector<HTMLInputElement>('[aria-label="Search all AIs"]')!;
    const search = async (query: string) =>
      act(async () => {
        field.value = query;
        field.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
    await search(cursor.models[0]!.displayName);
    expect(row()).toBeNull();
    expect(document.body.textContent).not.toContain("Codex stopped answering");
    await search("");
    expect(row()).not.toBeNull();

    await act(async () => failed(false));
    expect(row()).toBeNull();
    expect(document.body.textContent).toContain("This work location is not connected");
  });
});
