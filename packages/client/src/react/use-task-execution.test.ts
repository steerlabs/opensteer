// @vitest-environment happy-dom
import { ModelSelectionSchema, type ThreadAccessMode } from "@opensteer/core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { HostTransportError } from "../connections/index.js";
import { HostClientRequestError, type HostClient } from "../host/client.js";
import type { DraftPick } from "../host/composer-execution.js";
import type { ExecutionSelection } from "../host/execution-preferences.js";
import type { ThreadPlacementOption } from "../host/thread-placement.js";
import { useTaskExecution, type TaskExecutionControl } from "./use-task-execution.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const selection = (account: string, modelId: string): ExecutionSelection => ({
  environmentId: "home",
  harnessInstanceId: account,
  modelSelection: ModelSelectionSchema.parse({ modelId, options: {}, providerId: "lab" }),
});
const opus = selection("claude", "opus");
const sonnet = selection("claude", "sonnet");
const spark = selection("muse", "spark");
const placement = (account: string, accessModes: readonly ThreadAccessMode[] | null) =>
  ({
    accessModes,
    environmentId: "home",
    harnessInstanceId: account,
    models: [],
  }) as unknown as ThreadPlacementOption;
const placements = [placement("claude", null), placement("muse", ["approval-required"])];
type Task = Parameters<typeof useTaskExecution>[0]["thread"];
const task: Task = {
  id: "thr",
  accessMode: "full-access",
  environmentId: "home",
  harnessInstanceId: opus.harnessInstanceId,
  modelSelection: opus.modelSelection,
};

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

function open() {
  const applied = vi.fn(async (_threadId: string, _execution: unknown) => undefined);
  const access = vi.fn(async (_threadId: string, _mode: ThreadAccessMode) => undefined);
  const client = {
    updateThreadAccess: access,
    updateThreadExecution: applied,
  } as unknown as HostClient;
  const onError = vi.fn();
  let pick: DraftPick | undefined;
  let thread = task;
  let control!: TaskExecutionControl;
  const write = (next: DraftPick | undefined, expected: DraftPick | undefined) => {
    if (JSON.stringify(pick) === JSON.stringify(expected)) pick = next;
  };
  function Probe(props: { readonly pick: DraftPick | undefined; readonly thread: Task }) {
    control = useTaskExecution({
      client,
      draft: { pick: props.pick, write },
      onError,
      outbox: null,
      placements,
      thread: props.thread,
    });
    return null;
  }
  root = createRoot(document.createElement("div"));
  const draw = async () => {
    // Twice, so what an effect wrote is on screen.
    for (let turn = 0; turn < 2; turn++)
      await act(async () => root!.render(createElement(Probe, { pick, thread })));
  };
  return {
    access,
    applied,
    onError,
    get control() {
      return control;
    },
    get pick() {
      return pick;
    },
    draw,
    async choose(next: ExecutionSelection) {
      await act(async () => control.pick(next));
      await draw();
    },
    async move(change: Partial<Task>) {
      thread = { ...thread, ...change };
      await draw();
    },
  };
}

it("shows a pick at once and makes one on the task's own account the task's choice too", async () => {
  const view = open();
  await view.draw();
  await view.choose(sonnet);
  expect(view.control.selection).toEqual(sonnet);
  expect(view.applied).toHaveBeenCalledExactlyOnceWith("thr", {
    harnessInstanceId: "claude",
    modelSelection: sonnet.modelSelection,
  });
  // Send still carries it until the task has it, here or from another device.
  expect(view.control.execution).toMatchObject({ modelSelection: sonnet.modelSelection });
  await view.move({ modelSelection: sonnet.modelSelection });
  expect(view.pick).toBeUndefined();
  expect(view.control.execution).toBeUndefined();
  expect(view.control.selection).toEqual(sonnet);
});

it("leaves another engine to Send, in the strictest mode it has", async () => {
  const view = open();
  await view.draw();
  await view.choose(spark);
  expect(view.applied).not.toHaveBeenCalled();
  expect(view.access).not.toHaveBeenCalled();
  expect(view.control).toMatchObject({
    accessMode: "approval-required",
    execution: { accessMode: "approval-required", harnessInstanceId: "muse" },
    keptAccessMode: "full-access",
  });
  // The task moved on elsewhere meanwhile: this draft's own pick stands.
  await view.move({ modelSelection: sonnet.modelSelection });
  expect(view.control.selection).toEqual(spark);
  // Picking what would run anyway is no pick.
  await view.choose(sonnet);
  expect(view.pick).toBeUndefined();
  expect(view.applied).not.toHaveBeenCalled();
});

it("follows the AI the last waiting message leaves chosen, on whichever device it was sent", async () => {
  const view = open();
  await view.draw();
  await view.move({
    nextExecution: {
      accessMode: "approval-required",
      harnessInstanceId: "muse",
      modelSelection: spark.modelSelection,
    } as NonNullable<Task["nextExecution"]>,
  });
  expect(view.control.selection).toEqual(spark);
  expect(view.control.execution).toBeUndefined();
  await view.choose(opus);
  expect(view.control.execution).toMatchObject({ harnessInstanceId: "claude" });
});

it("keeps the pick when it cannot be applied now, and says only what the Home refused", async () => {
  const view = open();
  await view.draw();
  view.applied.mockRejectedValueOnce(new HostTransportError("unreachable"));
  await view.choose(sonnet);
  expect(view.onError).not.toHaveBeenCalled();
  expect(view.control.execution).toMatchObject({ modelSelection: sonnet.modelSelection });

  const refused = new HostClientRequestError({
    code: "conflict",
    message: "Signed out",
    status: 409,
  });
  view.applied.mockRejectedValueOnce(refused);
  await view.choose(selection("claude", "haiku"));
  expect(view.onError).toHaveBeenCalledExactlyOnceWith(refused);
  expect(view.control.selection.modelSelection.modelId).toBe("haiku");
});

it("sets the access of the pick while there is one, and of the task otherwise", async () => {
  const view = open();
  await view.draw();
  await act(async () => view.control.pickAccessMode("auto"));
  expect(view.access).toHaveBeenCalledExactlyOnceWith("thr", "auto");
  await view.choose(spark);
  // Muse has only one mode, so another is not taken.
  await act(async () => view.control.pickAccessMode("full-access"));
  await view.draw();
  expect(view.control.accessMode).toBe("approval-required");
  expect(view.access).toHaveBeenCalledOnce();
});
