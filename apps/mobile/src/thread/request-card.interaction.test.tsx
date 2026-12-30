// @vitest-environment happy-dom
import { AnswerView } from "../../test-support/answer-view.js";
import { controlledClientSession, scopedTranscriptFixture } from "@opensteer/client/test-support";

import type { SurfaceModel } from "@opensteer/client/host";
import type { Request } from "@opensteer/core";
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThreadMutationGate } from "./thread-mutation-gate.js";

const native = vi.hoisted(() => ({
  alert: vi.fn(),
  bodyHeight: 60 as number | null,
  navigate: vi.fn(),
  pushSubagent: vi.fn(),
}));

vi.mock("./agent-mark.js", () => ({
  AgentEngine: ({ children }: { readonly children: unknown }) => children,
  AskerMark: () => null,
  threadEngine: () => null,
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => <span>Spinner</span>,
  Alert: { alert: native.alert },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  Platform: { OS: "ios", Version: "26" },
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 390 }),
  View: (props: {
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void;
  }) => {
    const { onLayout } = props;
    useEffect(() => {
      if (native.bodyHeight !== null) {
        onLayout?.({ nativeEvent: { layout: { height: native.bodyHeight } } });
      }
    }, []);
    return <AnswerView {...props} />;
  },
}));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_reason: unknown, fallback: string) => fallback,
}));
vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));
vi.mock("../navigation-ref.js", () => ({
  navigationRef: { isReady: () => true, navigate: native.navigate },
  pushSubagent: native.pushSubagent,
}));
vi.mock("../ui/pop-up.js", () => ({ usePopUps: () => ({ show: vi.fn() }) }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  StatusDot: () => null,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./composer-menu.js", () => ({
  NativeMenu: (props: {
    accessibilityLabel: string;
    children?: ReactNode;
    options: readonly { id: string; label: string; onPress: () => void }[];
  }) => (
    <div aria-label={props.accessibilityLabel}>
      {props.children}
      {props.options.map((option) => (
        <button key={option.id} onClick={option.onPress}>
          {option.label}
        </button>
      ))}
    </div>
  ),
}));

const { RequestCard } = await import("./request-card.js");
const { resetRequestSessionsForTests } = await import("./request-session.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const threadId = "thr_00000000-0000-4000-8000-000000000001";

const allow = { hint: "allow-once", id: "allow", label: "Allow once" } as const;
const reject = { hint: "reject-once", id: "reject", label: "Reject" } as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  native.alert.mockClear();
  native.navigate.mockClear();
  native.bodyHeight = 60;
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  resetRequestSessionsForTests();
  vi.useRealTimers();
});

function approval(extra: object = {}, presentation: object = {}): Request {
  return {
    id: "req_00000000-0000-4000-8000-000000000001",
    kind: "harness.approval",
    mode: "live",
    originatingThreadId: threadId,
    payload: { kind: "harness.approval" },
    presentation: {
      detail: "pnpm test",
      kind: "choice",
      options: [allow, reject],
      risk: "medium",
      title: "Run this command?",
      ...presentation,
    },
    requestedBy: "usr_00000000-0000-4000-8000-000000000001",
    requiredActor: "requester",
    reviewedRevision: "17",
    status: "pending",
    ...extra,
  } as unknown as Request;
}

function surfaceOf(request: Request, denied: SurfaceModel["denied"] = null): SurfaceModel {
  return { denied, queued: 0, queuedTitle: null, request, textRole: "message" };
}

async function render(
  surface: SurfaceModel,
  options: {
    readonly canRespond?: boolean;
    readonly dispatch?: ReturnType<typeof vi.fn>;
    readonly driverKind?: string;
    readonly transcripts?: Record<string, readonly object[]>;
    readonly waiting?: readonly Request[];
  } = {},
): Promise<ReturnType<typeof vi.fn>> {
  const dispatch = options.dispatch ?? vi.fn(async () => ({ type: "request.respond" }));
  const session = controlledClientSession();
  if (options.canRespond === false) session.change({ network: "offline", phase: "recovering" });
  const snapshot = {
    harnesses: [{ driverKind: options.driverKind ?? "antigravity", id: "h1" }],
    threads: [{ harnessInstanceId: "h1", id: threadId }],
    transcripts: options.transcripts ?? {},
    waitingRequests: (options.waiting ?? []).map((request) => ({ assignments: [], request })),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <RequestCard
        canRespond={options.canRespond ?? true}
        canStartResponse={() => true}
        deploymentId="dep"
        disabledReason={null}
        highlighted={false}
        hostClient={
          {
            connection: session.connection,
            dispatch,
            getSnapshot: () => snapshot,
            refresh: async () => undefined,
            rpc: { "browser.sources.inspect": vi.fn() },
            subscribe: () => () => undefined,
            ...scopedTranscriptFixture(
              () => snapshot as never,
              () => () => undefined,
            ),
          } as never
        }
        mutationGate={createThreadMutationGate(null, () => undefined)}
        onPresent={() => undefined}
        onSettle={() => undefined}
        surface={surface}
      />,
    );
  });
  return dispatch;
}

function buttons(): HTMLButtonElement[] {
  return [...document.querySelectorAll("button")];
}

function button(label: string): HTMLButtonElement {
  const target = buttons().find(
    (candidate) =>
      candidate.textContent === label || candidate.getAttribute("aria-label") === label,
  );
  if (target === undefined) {
    throw new Error(
      `No ${label} among ${buttons()
        .map((item) => item.textContent)
        .join(", ")}`,
    );
  }
  return target;
}

async function press(label: string): Promise<void> {
  await act(async () => {
    button(label).click();
    await Promise.resolve();
  });
}

/** Past the moment a card ignores a tap for having just arrived. */
function settleArrival(): void {
  vi.advanceTimersByTime(1_000);
}

function text(): string {
  return document.body.textContent ?? "";
}

describe("RequestCard", () => {
  it("reopens a waiting question after losing reception and answers it once", async () => {
    const request = approval({}, { title: "Read the course site?", detail: "Read two articles" });
    const dispatch = vi.fn(async () => ({ type: "request.respond" }));
    const leave = () => {
      act(() => roots.pop()!.unmount());
      document.body.replaceChildren();
    };
    await render(surfaceOf(request), { dispatch, waiting: [request] });
    expect(text()).toContain("Read the course site?");
    leave();
    await render(surfaceOf(request), { dispatch, waiting: [request], canRespond: false });
    settleArrival();
    await press("Allow");
    expect(dispatch).not.toHaveBeenCalled();
    expect(text()).toContain("Not sent. You're offline.");
    leave();

    await render(surfaceOf(request), { dispatch, waiting: [request] });
    settleArrival();
    expect(text()).toContain("Read the course site?");
    expect(dispatch).not.toHaveBeenCalled();
    await press("Allow");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "request.respond",
        requestId: request.id,
        response: { kind: "choice", optionId: "allow" },
      }),
    );
  });

  it("answers an approval in one tap, with the system's words", async () => {
    const dispatch = await render(surfaceOf(approval()));
    settleArrival();
    expect(text()).toContain("Run this command?");
    expect(text()).toContain("pnpm test");
    await press("Allow");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        requestId: approval().id,
        response: { kind: "choice", optionId: "allow" },
        type: "request.respond",
      }),
    );
  });

  it("ignores a tap that lands as the card arrives, so a thumb can't approve by accident", async () => {
    const dispatch = await render(surfaceOf(approval()));
    await press("Allow");
    await press("Don’t Allow");
    expect(dispatch).not.toHaveBeenCalled();
    settleArrival();
    await press("Don’t Allow");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("drops Medium risk, which every ordinary command carries, and says High", async () => {
    await render(surfaceOf(approval()));
    expect(text()).not.toContain("risk");
  });

  it("offers Allow only while the whole request fits, and otherwise the rest of it", async () => {
    native.bodyHeight = 400;
    const dispatch = await render(surfaceOf(approval()));
    settleArrival();
    expect(buttons().some(({ textContent }) => textContent === "Allow")).toBe(false);
    await press("Review");
    expect(native.navigate).toHaveBeenCalledExactlyOnceWith(
      "RequestSheet",
      expect.objectContaining({ full: true, requestId: approval().id, threadId }),
    );
    // Refusing needs no reading, so it stays.
    await press("Don’t Allow");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("offers no Allow before the card has been measured", async () => {
    native.bodyHeight = null;
    await render(surfaceOf(approval()));
    settleArrival();
    expect(button("Allow").disabled).toBe(true);
  });

  it("asks the system again before allowing something high risk", async () => {
    const dispatch = await render(surfaceOf(approval({}, { risk: "high" })));
    settleArrival();
    await press("Allow…");
    expect(dispatch).not.toHaveBeenCalled();
    expect(native.alert).toHaveBeenCalledOnce();
    const buttonsAsked = native.alert.mock.calls[0]?.[2] as {
      text: string;
      onPress?: () => void;
    }[];
    expect(buttonsAsked.map(({ text }) => text)).toEqual(["Cancel", "Allow"]);
    await act(async () => buttonsAsked[1]?.onPress?.());
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("keeps the rarer answers in the menu", async () => {
    const run = { hint: "allow-for-run", id: "run", label: "Allow for this Run" } as const;
    const dispatch = await render(surfaceOf(approval({}, { options: [allow, run, reject] })));
    settleArrival();
    await press("Allow for this Run");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ response: { kind: "choice", optionId: "run" } }),
    );
  });

  it("doesn't let a menu's answer around reading or being asked again", async () => {
    const run = { hint: "allow-for-run", id: "run", label: "Allow for this Run" } as const;
    native.bodyHeight = 400;
    const clipped = await render(surfaceOf(approval({}, { options: [allow, run, reject] })));
    expect(document.body.textContent).not.toContain("Allow for this Run");
    expect(clipped).not.toHaveBeenCalled();
    for (const root of roots.splice(0)) act(() => root.unmount());
    resetRequestSessionsForTests();
    native.bodyHeight = 60;
    const risky = await render(
      surfaceOf(approval({}, { options: [allow, run, reject], risk: "high" })),
    );
    settleArrival();
    await press("Allow for this Run");
    expect(risky).not.toHaveBeenCalled();
    expect(native.alert).toHaveBeenCalledOnce();
  });

  it("takes a reason only from an engine that passes it on", async () => {
    await render(surfaceOf(approval()), { driverKind: "codex" });
    await press("Don’t Allow and say why…");
    expect(native.navigate).toHaveBeenCalledExactlyOnceWith(
      "RequestSheet",
      expect.objectContaining({ reason: true }),
    );
  });

  it("doesn't offer a reason to an engine that would drop it", async () => {
    await render(surfaceOf(approval()), { driverKind: "grok" });
    expect(text()).not.toContain("say why");
  });

  it("says who answers instead of offering what can't be done", async () => {
    const dispatch = await render(surfaceOf(approval(), "requester"));
    expect(text()).toContain("Only the person who started this task can answer.");
    expect(buttons()).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // Disabled buttons with no reason read as broken: a tap is answered beside them instead.
  it("answers a tap while offline without sending it", async () => {
    const dispatch = await render(surfaceOf(approval()), { canRespond: false });
    settleArrival();
    expect(button("Allow").disabled).toBe(false);
    await press("Allow");
    expect(dispatch).not.toHaveBeenCalled();
    expect(text()).toContain("Not sent. You're offline.");
    expect(text()).not.toContain("Reconnecting");
  });

  it("retries a lost answer under the same key, and says so in today's words", async () => {
    const dispatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("network lost"))
      .mockResolvedValueOnce({ type: "request.respond" });
    await render(surfaceOf(approval()), { dispatch });
    settleArrival();
    await press("Allow");
    expect(text()).toContain("Couldn't confirm your answer was sent.");
    await press("Allow");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[0]?.[0].idempotencyKey).toBe(
      dispatch.mock.calls[1]?.[0].idempotencyKey,
    );
  });

  it("keeps a title that explains the question in view", async () => {
    const request = approval({
      kind: "harness.input",
      payload: { kind: "harness.input" },
      presentation: {
        fields: [{ id: "q", multiSelect: false, prompt: "Which branch?", secret: false }],
        kind: "form",
        title: "Choose where to deploy",
      },
    });
    // A question only its asker can answer is read here; the asker answers in their composer.
    await render(surfaceOf(request, "requester"));
    expect(text()).toContain("Choose where to deploy");
    expect(text()).toContain("Which branch?");
  });

  it("opens the sheet for a form that collects a secret", async () => {
    const request = approval({
      kind: "harness.input",
      payload: { kind: "harness.input" },
      presentation: {
        fields: [{ id: "q", multiSelect: false, prompt: "Which token?", secret: true }],
        kind: "form",
        title: "A question",
      },
    });
    await render(surfaceOf(request));
    await press("Answer");
    expect(native.navigate).toHaveBeenCalledWith(
      "RequestSheet",
      expect.objectContaining({ requestId: request.id }),
    );
  });

  it("pages through what else is waiting, each going to the Thread that asked", async () => {
    const other = approval(
      {
        id: "req_00000000-0000-4000-8000-000000000002",
        originatingThreadId: "thr_00000000-0000-4000-8000-000000000002",
      },
      { title: "Change these files?" },
    );
    await render(surfaceOf(approval()), { waiting: [approval(), other] });
    expect(text()).toContain("1/2");
    expect(button("Previous request").disabled).toBe(true);
    await press("Next request");
    expect(native.navigate).toHaveBeenCalledExactlyOnceWith("Thread", {
      deploymentId: "dep",
      requestId: other.id,
      threadId: other.originatingThreadId,
    });
  });

  it("sends a connected agent's ask to its view, and the Home's own to its sheet", async () => {
    const grok = "mcn_00000000-0000-4000-8000-000000000001";
    const agentAsk = approval(
      {
        id: "req_00000000-0000-4000-8000-000000000003",
        originatingThreadId: null,
        originatingConnectionId: grok,
      },
      { title: "Run a script in Shopping?" },
    );
    const homeAsk = approval(
      { id: "req_00000000-0000-4000-8000-000000000004", originatingThreadId: null },
      { title: "Sign in to github.com?" },
    );
    // This task's ask stands between them: back is the agent's, on is the Home's.
    await render(surfaceOf(approval()), { waiting: [agentAsk, approval(), homeAsk] });
    expect(text()).toContain("2/3");
    await press("Previous request");
    expect(native.navigate).toHaveBeenLastCalledWith("AgentView", {
      deploymentId: "dep",
      connectionId: grok,
      requestId: agentAsk.id,
    });
    await press("Next request");
    expect(native.navigate).toHaveBeenLastCalledWith("RequestSheet", {
      deploymentId: "dep",
      requestId: homeAsk.id,
    });
  });

  // A question has one place: the card names the subagent that asked and the
  // one it runs in, and opens the asker, whose own view holds it too.
  it("names the subagent that asked, beside where it stands in the queue, and opens it", async () => {
    const node = (nodeId: string, title: string, parentNodeId: string | null) => ({
      kind: "node",
      nodeId,
      nodeKind: "subagent",
      parentNodeId,
      title,
    });
    const asked = approval({ originatingNodeId: "node_child" }, { title: "Run stripe listen?" });
    const other = approval(
      { id: "req_00000000-0000-4000-8000-000000000002" },
      { title: "Change these files?" },
    );
    native.pushSubagent.mockClear();
    await render(surfaceOf(asked), {
      transcripts: {
        [threadId]: [
          node("node_parent", "Trace the payment flow", null),
          node("node_child", "Check webhook retries", "node_parent"),
        ],
      },
      waiting: [asked, other],
    });
    expect(text()).toContain("Check webhook retries · in Trace the payment flow");
    expect(text()).toContain("1/2");
    await press("Asked by subagent Check webhook retries, in Trace the payment flow. Open it");
    expect(native.pushSubagent).toHaveBeenCalledExactlyOnceWith({
      deploymentId: "dep",
      nodeId: "node_child",
      threadId,
    });
  });

  it("says nothing about a queue when this is the only one", async () => {
    await render(surfaceOf(approval()), { waiting: [approval()] });
    expect(text()).not.toContain("1/");
    expect(document.body.querySelector('[aria-label="Next request"]')).toBeNull();
  });
});
