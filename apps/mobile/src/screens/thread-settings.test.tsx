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
  threadPlacementOptions,
  executionAccounts,
  newTaskExecution,
  type ExecutionSelection,
  type HostSnapshot,
  type HostClient,
} from "@opensteer/client/host";
import { useHostSnapshot } from "@opensteer/client/react";
import { MockHostClient } from "@opensteer/client/mock";
import { voiceAccount } from "@opensteer/client/voice";
import { scopedTranscriptFixture } from "@opensteer/client/test-support";
import { HarnessModelDescriptorSchema } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock(
  "react-native-gesture-handler",
  async () => (await import("../../test-support/yoga-frames.js")).layoutGestures,
);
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
  freshDrafts,
  mobile,
  navigation,
  ThreadSettingsScreen,
  NewThreadScreen,
  FirstMessageComposer,
  firstMessageBlocker,
} from "./thread-settings.test-support.js";
import { newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId, managerDraftId } from "../home/home-draft.js";
// The real sheet and catalog against a movable Host snapshot: a pick is the draft's own until
// Send, only one on the task's own account reaches the Host at once, and Voice applies directly.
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

    expect(newTaskExecution(ranked, undefined).selection).toEqual(taskChoice);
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
  /** The pick the task's draft, or the new task's, holds for Send. */
  const picked = (draftKey: string = original.id) =>
    mobile.drafts!.readDraft("test-deployment", base.user!.id, draftKey)?.pick;
  const newTask = newTaskDraftKey(homeDraftId);
  const openConversation = () =>
    act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="This conversation"]')!.click(),
    );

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
    await freshDrafts();
    Object.assign(mobile.hostClient, { connection: testHostConnection(mobile.hostClient) });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        draft ? (
          <NewThreadScreen route={{ params: { deploymentId: "test-deployment" } }} />
        ) : (
          <ThreadSettingsScreen
            route={{ params: { deploymentId: "test-deployment", threadId: original.id } }}
          />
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
    await openConversation();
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
    await openConversation();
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

  it("keeps a pick made offline with the draft, for the new task and an open one alike", async () => {
    await mount(true);
    await act(async () => move({ ...snapshot, connection: "offline", network: "offline" }));
    await press("Cursor");
    await press(cursor.models[0]!.displayName);
    expect(picked(newTask)?.selection?.harnessInstanceId).toBe(cursor.harnessInstanceId);
    expect(document.body.textContent).not.toMatch(/offline/iu);
    await act(async () => root!.unmount());
    await mount();
    await act(async () => move({ ...snapshot, connection: "offline", network: "offline" }));
    await browseSecond();
    expect(picked()?.selection?.harnessInstanceId).toBe(second.harnessInstanceId);
  });

  it("picks another account for the next message only, and picking back leaves no pick", async () => {
    await mount();
    await browseSecond();
    expect(picked()).toEqual({
      selection: {
        environmentId: second.environmentId,
        harnessInstanceId: second.harnessInstanceId,
        modelSelection: { ...second.modelSelection, options: { effort: "high" } },
      },
    });
    await press("demo@opensteer.test");
    expect(picked()).toBeUndefined();
    // Nothing asked, staged or sent: the task still runs on what it ran on.
    expect(access).not.toHaveBeenCalled();
    expect(execution).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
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
    await openConversation();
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
    await openConversation();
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
    await openConversation();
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

  it("moves a call to another engine at once, for Voice sends no message to carry a pick", async () => {
    await mount();
    await act(async () =>
      move({
        ...snapshot,
        voiceThreadId: original.id,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          harnessDrivers: environment.harnessDrivers.map((driver) =>
            driver.driverKind === cursor.driverKind ? { ...driver, voiceCalls: true } : driver,
          ),
        })),
      }),
    );
    await press("Cursor");
    await press(cursor.models[0]!.displayName);
    expect(execution).toHaveBeenCalledExactlyOnceWith(original.id, {
      harnessInstanceId: cursor.harnessInstanceId,
      modelSelection: expect.objectContaining({ modelId: cursor.models[0]!.modelId }),
    });
    expect(picked()).toBeUndefined();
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
  });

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
    expect(picked()?.selection?.modelSelection.options).toEqual({
      effort: "medium",
      speed: "priority",
    });
  });

  it("runs an engine that cannot keep the mode in the strictest it has, saying which", async () => {
    await mount(false, true);
    await press("Cursor");
    expect(button(`${cursor.models[0]!.displayName} · Supervised`)).toBeDefined();
    await press(cursor.models[0]!.displayName);
    expect(picked()).toMatchObject({
      accessMode: "approval-required",
      selection: { harnessInstanceId: cursor.harnessInstanceId },
    });
    // The task's own mode stands until the message is sent.
    expect(access).not.toHaveBeenCalled();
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

  it("lets go of the pick once another device made it the task's own", async () => {
    await mount();
    await browseSecond();
    const selection = picked()!.selection!;
    await act(async () =>
      move({ ...snapshot, threads: snapshot.threads.map((t) => ({ ...t, ...selection })) }),
    );
    expect(picked()).toBeUndefined();
    expect(execution).not.toHaveBeenCalled();
  });

  it("says the company's reason in the Home's own words, and to choose another only where one can start", () => {
    const next = newTaskExecution(base, undefined);
    const reason = (runnable: typeof next.runnable) =>
      firstMessageBlocker({
        attachmentsReady: true,
        execution: {
          ...next,
          blocked: {
            environmentId: codex.environmentId,
            harnessInstanceId: codex.harnessInstanceId,
            modelSelection: codex.modelSelection,
          },
          blockedPlacement: {
            ...codex,
            available: false,
            availability: "unavailable",
            detail: "Not allowed by Acme.",
            withheld: true,
          },
          runnable,
          selection: null,
        },
      })?.reason;
    const limit = `${codex.accountName}: Not allowed by Acme.`;
    expect(reason([])).toBe(limit);
    expect(reason([second])).toBe(`${limit} Choose another AI to start.`);
  });

  it("greys out an account that signed out after it was picked, keeping the pick", async () => {
    await mount();
    await browseSecond();
    await act(async () =>
      move({
        ...snapshot,
        harnesses: snapshot.harnesses.filter(({ id }) => id !== second.harnessInstanceId),
      }),
    );
    expect(picked()?.selection?.harnessInstanceId).toBe(second.harnessInstanceId);
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Back"]')?.click());
    expect(document.body.textContent).toContain("Its AI account is no longer here.");
  });

  it("browses AI chips without mutation and picks a model", async () => {
    await mount(true);
    await press("Cursor");
    expect(picked(newTask)).toBeUndefined();
    await press(cursor.models[0]!.displayName);
    expect(picked(newTask)).toMatchObject({
      selection: { harnessInstanceId: cursor.harnessInstanceId },
    });
    expect(remember).not.toHaveBeenCalled();
    // Models with options keep the sheet open so options can be adjusted in place.
    if (navigation.goBack.mock.calls.length === 0) {
      await press("Done");
    }
    expect(navigation.goBack).toHaveBeenCalled();
  });

  it("sends an opened picker's choice only once it closes, in the mode its engine can keep", async () => {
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
      const execution = newTaskExecution(live, picked(newTask));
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
    await act(async () => document.querySelector("textarea")!.focus());
    // Auto is not one of Cursor's modes, so the task would run supervised; nothing asks.
    expect(button("Send message")?.disabled).toBe(false);
    expect(document.querySelector('[aria-label^="AI: Cursor"]')?.textContent).toContain(
      "Supervised",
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
    await openConversation();
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((button) =>
        button.textContent?.startsWith("AutoCursor"),
      )?.disabled,
    ).toBe(true);
    await press("Full access");
    expect(picked(newTask)?.accessMode).toBe("full-access");
    expect(remember).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    // A choice is kept as it is made: the bar's Close is the one way out, never a Done beside it.
    expect(button("Done")).toBeUndefined();
    expect(document.querySelectorAll('[aria-label="Close"]')).toHaveLength(1);
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click(),
    );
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

  it("keeps a managed return in the capsule and its accessible name", async () => {
    const { ComposerPills } = await import("../thread/composer-pills.js");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    for (const returning of ["", "Restarting, about 2 min"]) {
      await act(async () =>
        root!.render(
          <ComposerPills
            accessMode="auto"
            accessModes={null}
            blockedReason="Offline"
            disabledReason={null}
            engineName="OpenAI"
            modelLabel="Astra"
            model={null}
            modelOptions={{}}
            onOpenModel={() => undefined}
            onPresent={() => undefined}
            returning={returning}
          />,
        ),
      );
      const button = container.querySelector("button");
      expect(button?.textContent).toBe(returning ? `Astra ${returning}` : "Astra");
      expect(button?.getAttribute("aria-label")).toBe(
        returning ? `AI: OpenAI · Astra · ${returning}` : "AI: OpenAI · Astra",
      );
      expect(button?.getAttribute("aria-description")).not.toContain("Offline");
    }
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
      modelSelection: { ...codex.modelSelection, options: { effort: "medium", speed: "priority" } },
    });
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Cache"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle!.click());
    expect(execution).toHaveBeenLastCalledWith(original.id, {
      harnessInstanceId: codex.harnessInstanceId,
      modelSelection: {
        ...codex.modelSelection,
        options: { effort: "medium", speed: "priority", cache: true },
      },
    });
    await openConversation();
    await press("Full access");
    // Not sent yet, the pick carries its own mode and the task keeps its one.
    expect(picked()?.accessMode).toBe("full-access");
    expect(access).not.toHaveBeenCalled();
    expect(navigation.goBack).not.toHaveBeenCalled();
  });

  it("shows a released reasoning step at once, and a call's own step until its change settles", async () => {
    await mount();
    const ladder = () => document.querySelector<HTMLElement>('[role="adjustable"]')!;
    const lower = () =>
      act(async () =>
        ladder().dispatchEvent(
          new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
        ),
      );
    expect(ladder().parentElement!.textContent).toContain("High");
    await lower();
    // The draft holds it, whatever the Host has answered.
    expect(ladder().parentElement!.textContent).toContain("Medium");
    expect(picked()?.selection?.modelSelection.options).toMatchObject({ effort: "medium" });

    await act(async () => root!.unmount());
    await mount();
    await act(async () => move({ ...snapshot, voiceThreadId: original.id }));
    let settle: (thread: typeof original) => void = () => undefined;
    execution.mockImplementationOnce(
      () => new Promise<typeof original>((resolve) => (settle = resolve)),
    );
    await lower();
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
    await openConversation();
    await press("Full access");
    expect(document.body.textContent).toContain("Couldn't confirm this change.");
    expect(snapshot.threads[0]!.accessMode).toBe("approval-required");
    expect(execution).not.toHaveBeenCalled();
  });

  it("clears the context for the next message only, with no settings writes", async () => {
    await mount();
    await openConversation();
    expect(document.body.textContent).not.toContain("Start fresh");
    await press("Clear context for the next message");
    expect(picked()).toEqual({ freshContext: true });
    expect(navigation.goBack).toHaveBeenCalled();
    expect(execution).not.toHaveBeenCalled();
  });

  it("offers the person's own task all four modes, Auto-accept edits among them", async () => {
    await mount();
    await openConversation();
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
    await openConversation();
    expect(document.body.textContent).toContain(connectionModeDescriptions["approval-required"]);
    expect(document.body.textContent).not.toContain(
      "unless a rule you set in the engine already allows it",
    );
  });

  it("scopes new-task execution and NewThread to the chosen computer, re-resolving from history or default", async () => {
    const homeEnv = base.environments.find((env) => env.kind === "main")!;
    const macBookEnv = base.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const macBookClaude = base.harnesses.find((h) => h.environmentId === macBookEnv.id)!;

    // One computer needs no picker; two are both offered.
    expect(executionComputers({ environments: [homeEnv], machines: base.machines })).toHaveLength(
      1,
    );
    expect(
      executionComputers({ environments: [homeEnv, macBookEnv], machines: base.machines }),
    ).toHaveLength(2);
    // Default computer is Home, filtering placements to Home only.
    const onHome = newTaskExecution(base, undefined);
    expect(onHome.environmentId).toBe(homeEnv.id);
    expect(onHome.placements.every((p) => p.environmentId === homeEnv.id)).toBe(true);

    // Switching to Alex's MacBook Pro filters placements and resolves to MacBook's default.
    const onMacBook = newTaskExecution({ ...base, chosenEnvironmentId: macBookEnv.id }, undefined);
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
      newTaskExecution({ ...withHistory, chosenEnvironmentId: macBookEnv.id }, undefined).selection,
    ).toMatchObject({
      environmentId: macBookEnv.id,
      harnessInstanceId: macBookClaude.id,
      modelSelection: { modelId: macBookHistory.modelSelection.modelId },
    });

    // Restoring the last used computer from executionPreferences.history picks MacBook Pro directly.
    const restoredMacBook = newTaskExecution(
      {
        ...base,
        executionPreferences: {
          ...base.executionPreferences,
          history: [macBookHistory],
        },
      },
      undefined,
    );
    expect(restoredMacBook.environmentId).toBe(macBookEnv.id);
    expect(restoredMacBook.blocked).toBeNull();
    expect(restoredMacBook.selection).toMatchObject({
      environmentId: macBookEnv.id,
      harnessInstanceId: macBookClaude.id,
      modelSelection: { modelId: macBookHistory.modelSelection.modelId },
    });

    // If that remembered laptop is removed, the draft falls back to Home unblocked.
    const removedLaptopFallback = newTaskExecution(
      {
        ...base,
        environments: [homeEnv],
        executionPreferences: {
          ...base.executionPreferences,
          history: [macBookHistory],
        },
      },
      undefined,
    );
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
    await act(async () =>
      ladder!.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      ),
    );
    expect(picked(newTask)).toMatchObject({
      selection: {
        environmentId: macBookEnv.id,
        harnessInstanceId: macBookClaude.id,
        modelSelection: { modelId: macBookHistory.modelSelection.modelId },
      },
    });
    expect(document.body.textContent).not.toContain("The selected model or account changed");
  });

  it("keeps a pick for the manager being set up off the new task", async () => {
    await mount(true);
    await act(async () =>
      root!.render(
        <NewThreadScreen
          key="manager"
          route={{ params: { deploymentId: "test-deployment", manager: true } }}
        />,
      ),
    );
    await openConversation();
    await press("Full access");
    expect(picked(newTaskDraftKey(managerDraftId))?.accessMode).toBe("full-access");
    expect(picked(newTask)).toBeUndefined();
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
