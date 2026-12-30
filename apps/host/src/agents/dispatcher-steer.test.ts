import { createId, includedAiModel, includedAiProvider } from "@opensteer/core";
import type { CommandRow } from "@opensteer/database";
import { expect, it, vi } from "vitest";
import { HostCommandDispatcher } from "./dispatcher.js";
import { includedLease } from "./included-ai.js";

async function steer(engine: "disabled" | "removed" | "included", lease?: string) {
  const environmentId = createId("environment");
  const harnessInstanceId = createId("harnessInstance");
  const runId = createId("run");
  const threadId = createId("thread");
  const id = createId("command");
  const included = engine === "included";
  const dispatch = vi.fn();
  const refuseSteer = vi.fn();
  const succeedCommand = vi.fn();
  const dispatcher = new HostCommandDispatcher({
    ...({} as ConstructorParameters<typeof HostCommandDispatcher>[0]),
    includedPolicy: () => includedLease(lease),
    runners: { dispatch } as never,
    store: {
      companyModelRefusal: async () => null,
      getHarnessInstance: async () =>
        engine === "removed"
          ? null
          : {
              id: harnessInstanceId,
              environmentId,
              enabled: included,
              config: included ? { includedAi: true } : {},
              driverKind: "pi",
            },
      listHarnessCatalogs: async () => [],
      loadSteerDispatchInput: async () => ({
        runId,
        threadId,
        run: {
          environmentId,
          harnessInstanceId,
          modelSelection: {
            modelId: includedAiModel,
            providerId: included ? includedAiProvider : "anthropic",
          },
        },
        message: {
          id: createId("message"),
          kind: "input",
          author: { kind: "agent", displayName: "Research", runId: createId("run"), threadId },
          content: [{ type: "text", text: "Use the updated figures." }],
          createdAt: new Date().toISOString(),
        },
      }),
      refuseSteer,
      succeedCommand,
    } as never,
  });
  await dispatcher.dispatch(
    {
      id,
      type: "run.steer",
      environmentId,
      payload: { type: "run.steer", runId, threadId },
    } as CommandRow,
    new AbortController().signal,
  );
  return { id, dispatch, refuseSteer, succeedCommand };
}

it.each(["disabled", "removed"] as const)(
  "delivers text to an existing run after its own engine was %s",
  async (engine) => {
    const { id, dispatch, refuseSteer, succeedCommand } = await steer(engine);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(succeedCommand).toHaveBeenCalledWith(id);
    expect(refuseSteer).not.toHaveBeenCalled();
  },
);

it.each(["ended", undefined])(
  "refuses text to a running included AI when its lease is %s",
  async (lease) => {
    const { id, dispatch, refuseSteer, succeedCommand } = await steer("included", lease);
    expect(refuseSteer).toHaveBeenCalledWith(id, expect.stringContaining("has ended"), undefined);
    expect(dispatch).not.toHaveBeenCalled();
    expect(succeedCommand).not.toHaveBeenCalled();
  },
);

it("still checks the active engine for text on a computer with an included policy", async () => {
  const { id, dispatch, refuseSteer } = await steer("disabled", "key-only");
  expect(refuseSteer).toHaveBeenCalledWith(
    id,
    "The active AI engine is no longer available.",
    undefined,
  );
  expect(dispatch).not.toHaveBeenCalled();
});
