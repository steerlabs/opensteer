// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import type { HostToClientMessage } from "@opensteer/protocol";
import {
  PersonalDetailSnapshotSchema,
  type ScopedHostMessage,
} from "@opensteer/protocol/personal-sync";
import { TranscriptItemSchema } from "@opensteer/protocol/transcript";
import { act, createElement, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ToolEntry } from "../host/client.js";
import { HttpHostClient } from "../host/host-session-client.js";
import type { NodeDetailSubscription } from "../host/node-detail.js";
import type {
  ClientLifecycle,
  ClientNetworkPath,
  ClientNetworkState,
  ClientVisibility,
} from "../host/lifecycle.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost, type MockPersonalSocket } from "../mock/mock-personal-host.js";
import { useThreadTranscript } from "./use-thread-transcript.js";
import { useToolOutput } from "./use-tool-output.js";

let root: Root | undefined;
const disposers: (() => void)[] = [];

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

function ToolView(props: {
  readonly client: HttpHostClient;
  readonly threadId: string;
  readonly tool: ToolEntry;
}) {
  const detail = useToolOutput(props.client, props.threadId, props.tool);
  return createElement(
    "div",
    null,
    detail.loading ? "loading" : detail.error ? "error" : (detail.tool.output?.text ?? "empty"),
  );
}

function StepView(props: {
  readonly client: HttpHostClient;
  readonly entryId: string;
  readonly threadId: string;
}) {
  const { entries } = useThreadTranscript(props.client, props.threadId);
  const entry = entries.find((candidate) => candidate.id === props.entryId);
  if (entry?.kind !== "tool") return createElement("div", null, "missing");
  return createElement(ToolView, {
    client: props.client,
    threadId: props.threadId,
    tool: entry,
  });
}

const noSubscription = () => () => undefined;
const nothing = () => null;

/** A subagent's step, from a watch of that subagent, as its pane and the phone's sheet hold it. */
function SubagentStepView(props: {
  readonly client: HttpHostClient;
  readonly entryId: string;
  readonly nodeId: string;
  readonly open: boolean;
  readonly threadId: string;
}) {
  const { client, nodeId, threadId } = props;
  const [watch, setWatch] = useState<NodeDetailSubscription | null>(null);
  useEffect(() => {
    const opened = client.watchNode(threadId, nodeId);
    setWatch(opened);
    return () => opened.release();
  }, [client, nodeId, threadId]);
  const detail = useSyncExternalStore(
    watch?.subscribe ?? noSubscription,
    watch?.getSnapshot ?? nothing,
  );
  const tool = useRef<ToolEntry | null>(null);
  const entry = detail?.entries.find((candidate) => candidate.id === props.entryId);
  if (entry?.kind === "tool") tool.current = entry;
  if (!tool.current) return createElement("div", null, "missing");
  if (!props.open) return createElement("div", null, "closed");
  return createElement(ToolView, { client, threadId, tool: tool.current });
}

function createFixture(options?: {
  readonly holdThreadSync?: boolean;
  readonly subagent?: boolean;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const seed = new MockHostClient({ latencyMs: 0, places: "absent" });
  const host = new MockPersonalHost(seed);
  const threadId = seed.getSnapshot().threads[0]!.id;
  const thread = seed.scopedDetail(threadId)!.thread;
  const revision = String(seed.getSnapshot().revision);
  const nodeId = options?.subagent ? createId("executionNode") : null;
  const item = TranscriptItemSchema.parse({
    id: "tool:check",
    kind: "tool",
    toolCallId: "check",
    step: { kind: "command", effect: "write" } as const,
    tool: { name: "shell", namespace: "codex" },
    view: { status: "done", truncated: true },
    runId: createId("run"),
    attemptId: createId("runAttempt"),
    nodeId,
    position: "1",
    revision,
    createdAt: "2026-08-16T10:00:01.000Z",
    isTurnStart: false,
  });
  vi.spyOn(seed, "scopedDetail").mockImplementation((_threadId, scopeNodeId) =>
    PersonalDetailSnapshotSchema.parse({
      thread,
      items: (scopeNodeId ?? null) === nodeId ? [item] : [],
      activeItems: [],
      pendingRequests: [],
      nextBefore: null,
    }),
  );
  const read = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      ok: true,
      data: {
        item,
        threadId,
        nodeId,
        truncated: false,
        body: {
          kind: "tool",
          arguments: { command: "pnpm test" },
          output: { text: "All 42 tests passed" },
        },
      },
    }),
  );
  let visibility: ClientVisibility = "foreground";
  const backgroundListeners = new Set<() => void>();
  const foregroundListeners = new Set<() => void>();
  const networkListeners = new Set<(state: ClientNetworkState, path: ClientNetworkPath) => void>();
  const lifecycle: ClientLifecycle = {
    getSnapshot: () => ({ network: "online", visibility }),
    onBackground: (listener) => {
      backgroundListeners.add(listener);
      return () => backgroundListeners.delete(listener);
    },
    onForeground: (listener) => {
      foregroundListeners.add(listener);
      return () => foregroundListeners.delete(listener);
    },
    onNetworkChange: (listener) => {
      networkListeners.add(listener);
      return () => networkListeners.delete(listener);
    },
  };
  let holdThreadSync = options?.holdThreadSync === true;
  const held: ScopedHostMessage[] = [];
  let activeSocket: MockPersonalSocket | undefined;
  const client = new HttpHostClient({
    baseUrl: "http://fixture",
    lifecycle,
    webSocketFactory: () => {
      const socket = host.connect();
      activeSocket = socket;
      const deliver = socket.deliver.bind(socket);
      socket.deliver = (frame: HostToClientMessage | ScopedHostMessage) => {
        if (
          holdThreadSync &&
          frame.type === "host.synchronized" &&
          "scope" in frame &&
          frame.scope.kind !== "shell"
        ) {
          held.push(frame);
          return;
        }
        deliver(frame);
      };
      return socket;
    },
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return new URL(url).pathname.endsWith("/transcript.item.get")
        ? read(input, init)
        : host.fetch(input, init);
    },
  });
  disposers.push(() => {
    client.dispose();
    host.dispose();
    seed.dispose();
  });
  return {
    client,
    held,
    item,
    nodeId,
    read,
    threadId,
    setVisibility(next: ClientVisibility) {
      if (visibility === next) return;
      visibility = next;
      for (const listener of next === "background" ? backgroundListeners : foregroundListeners)
        listener();
    },
    setHoldThreadSync(next: boolean) {
      holdThreadSync = next;
    },
    releaseThreadSync() {
      holdThreadSync = false;
      for (const frame of held.splice(0)) activeSocket?.deliver(frame);
    },
  };
}

it("reloads tool output after backgrounding and returning to foreground", async () => {
  const fixture = createFixture();
  await fixture.client.load();
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(StepView, {
        client: fixture.client,
        entryId: fixture.item.id,
        threadId: fixture.threadId,
      }),
    );
  });
  await vi.waitFor(() => expect(container.textContent).toBe("All 42 tests passed"));
  expect(fixture.read).toHaveBeenCalledTimes(1);

  await act(async () => {
    fixture.setVisibility("background");
  });
  await vi.waitFor(() =>
    expect(fixture.client.getThreadTranscript(fixture.threadId)?.getSnapshot().synchronized).toBe(
      false,
    ),
  );

  await act(async () => {
    fixture.setVisibility("foreground");
  });
  await vi.waitFor(() =>
    expect(fixture.client.getThreadTranscript(fixture.threadId)?.getSnapshot().synchronized).toBe(
      true,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toBe("All 42 tests passed"), {
    timeout: 500,
  });
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

it("loads tool output once the thread finishes synchronizing after opening early", async () => {
  const fixture = createFixture();
  fixture.client.activateThread(fixture.threadId);
  await fixture.client.load();
  await vi.waitFor(() =>
    expect(fixture.client.getThreadTranscript(fixture.threadId)?.getSnapshot().synchronized).toBe(
      true,
    ),
  );
  // Leave the thread retained in memory (like a cached task reopened on a slow link).
  fixture.client.deactivateThread(fixture.threadId);
  expect(fixture.client.getThreadTranscript(fixture.threadId)?.getSnapshot().synchronized).toBe(
    false,
  );

  fixture.setHoldThreadSync(true);
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(StepView, {
        client: fixture.client,
        entryId: fixture.item.id,
        threadId: fixture.threadId,
      }),
    );
  });
  expect(fixture.client.getThreadTranscript(fixture.threadId)?.getSnapshot().synchronized).toBe(
    false,
  );
  expect(container.textContent).toBe("loading");

  await act(async () => {
    fixture.releaseThreadSync();
  });
  await vi.waitFor(() =>
    expect(fixture.client.getThreadTranscript(fixture.threadId)?.getSnapshot().synchronized).toBe(
      true,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toBe("All 42 tests passed"), {
    timeout: 500,
  });
  expect(fixture.read).toHaveBeenCalledTimes(1);
});

/** Shows a subagent's step, once that subagent's own transcript has been read. */
async function showSubagentStep(open: boolean) {
  const fixture = createFixture({ subagent: true });
  await fixture.client.load();
  const nodeId = fixture.nodeId!;
  const watch = fixture.client.watchNode(fixture.threadId, nodeId);
  disposers.unshift(watch.release);
  const container = document.createElement("div");
  root = createRoot(container);
  const show = (next: boolean) =>
    act(async () => {
      root!.render(
        createElement(SubagentStepView, {
          client: fixture.client,
          entryId: fixture.item.id,
          nodeId,
          open: next,
          threadId: fixture.threadId,
        }),
      );
    });
  await show(open);
  const status = (expected: "loading" | "ready") =>
    vi.waitFor(() => expect(watch.getSnapshot().status).toBe(expected));
  await status("ready");
  return { ...fixture, container, show, status };
}

it("reloads a subagent's tool output after backgrounding and returning to foreground", async () => {
  const step = await showSubagentStep(true);
  await vi.waitFor(() => expect(step.container.textContent).toBe("All 42 tests passed"));
  expect(step.read).toHaveBeenCalledTimes(1);

  await act(async () => step.setVisibility("background"));
  await step.status("loading");
  await act(async () => step.setVisibility("foreground"));
  await step.status("ready");
  await vi.waitFor(() => expect(step.container.textContent).toBe("All 42 tests passed"), {
    timeout: 500,
  });
  expect(step.read).toHaveBeenCalledTimes(2);
});

it("loads a subagent's tool output once its own transcript has caught up", async () => {
  const step = await showSubagentStep(false);
  await vi.waitFor(() => expect(step.container.textContent).toBe("closed"));
  await act(async () => step.setVisibility("background"));
  await step.status("loading");

  // Back in front, the conversation is connected, and the subagent's transcript still catches up.
  step.setHoldThreadSync(true);
  await act(async () => step.setVisibility("foreground"));
  await vi.waitFor(() => expect(step.held.length).toBeGreaterThan(0));
  await step.show(true);
  expect(step.container.textContent).toBe("loading");
  expect(step.read).not.toHaveBeenCalled();

  await act(async () => step.releaseThreadSync());
  await step.status("ready");
  await vi.waitFor(() => expect(step.container.textContent).toBe("All 42 tests passed"), {
    timeout: 500,
  });
  expect(step.read).toHaveBeenCalledTimes(1);
});
