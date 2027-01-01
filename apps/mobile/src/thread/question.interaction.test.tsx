// @vitest-environment happy-dom
import { AnswerView } from "../../test-support/answer-view.js";
import { controlledClientSession } from "@opensteer/client/test-support";

import type { SurfaceModel } from "@opensteer/client/host";
import { formatRequestOperationDetail, type Request, type RequestFormField } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadMutationGate } from "./thread-mutation-gate.js";

vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
vi.mock(
  "./composer-menu.js",
  async () => (await import("../../test-support/answer-file-platform.js")).composerMenu,
);
vi.mock("./composer-camera.js", () => ({ useComposerCamera: () => () => undefined }));
const app = vi.hoisted(() => ({
  change: (_state: string): void => undefined,
  focused: true,
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => app.focused,
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("./shelf/composer-shelf.js", () => ({ ComposerShelf: () => null }));
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  AppState: {
    currentState: "active",
    addEventListener: (_kind: string, change: (state: string) => void) => {
      app.change = change;
      return { remove: () => undefined };
    },
  },
  findNodeHandle: () => null,
  ActivityIndicator: () => <span>Spinner</span>,
  Platform: { OS: "ios", Version: "26" },
  Pressable: (props: {
    accessibilityHint?: string;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      aria-checked={props.accessibilityState?.checked}
      aria-description={props.accessibilityHint}
      aria-label={props.accessibilityLabel}
      disabled={props.disabled}
      onClick={props.onPress}
      role={props.accessibilityRole}
    >
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  TextInput: (props: {
    accessibilityLabel?: string;
    editable?: boolean;
    onChangeText: (value: string) => void;
    onFocus?: () => void;
    onBlur?: () => void;
    placeholder?: string;
    value: string;
  }) => (
    <textarea
      aria-label={props.accessibilityLabel}
      disabled={props.editable === false}
      onChange={(event) => props.onChangeText(event.target.value)}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      placeholder={props.placeholder}
      value={props.value}
    />
  ),
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 390 }),
  View: (props: React.ComponentProps<typeof AnswerView>) => <AnswerView {...props} />,
}));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_reason: unknown, fallback: string) => fallback,
}));
vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));
vi.mock("../navigation-ref.js", () => ({ pushSubagent: vi.fn() }));
vi.mock("../ui/pop-up.js", () => ({ usePopUps: () => ({ show: vi.fn() }) }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock("./asker-byline.js", () => ({ AskerByline: () => null, useRequestAsker: () => null }));
vi.mock("./request-card.js", () => ({ useWaitingPager: () => null }));
vi.mock("../ui/composer-action.js", () => ({
  ComposerAction: (props: {
    disabled: boolean;
    kind: string;
    label: string;
    onPress: () => void;
  }) => (
    <button
      aria-label={props.label}
      data-kind={props.kind}
      disabled={props.disabled}
      onClick={props.onPress}
    />
  ),
}));
const dock = vi.hoisted(() => ({ yield: vi.fn() }));
vi.mock("../shell/tab-dock-room.js", () => ({ useTabDockYield: dock.yield }));
vi.mock("./composer-bar.js", () => ({
  ComposerBar: (props: {
    action: ReactNode;
    answer: { ref: React.Ref<HTMLDivElement> };
    field: ReactNode;
  }) => (
    <div ref={props.answer.ref}>
      {props.field}
      {props.action}
    </div>
  ),
  ComposerGlyph: () => null,
  composerLaneHeight: 44,
}));

const { QuestionRequestCard } = await import("./question-card.js");
const { AnswerBar } = await import("./answer-bar.js");
const { resetRequestSessionsForTests } = await import("./request-session.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
let redraw: () => Promise<void>;

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  resetRequestSessionsForTests();
  app.focused = true;
  vi.useRealTimers();
});

const refund: RequestFormField = {
  choices: [
    { description: "Email Northwind now", label: "Send the refund request", value: "send" },
    { label: "Leave it for now", value: "leave" },
  ],
  custom: true,
  id: "refund",
  multiSelect: false,
  prompt: "What should I do about the duplicate charge?",
  secret: false,
};
const backends: RequestFormField = {
  choices: [
    { label: "Local directory", value: "local" },
    { label: "S3", value: "s3" },
    { label: "GCS", value: "gcs" },
  ],
  custom: true,
  id: "backends",
  multiSelect: true,
  prompt: "Which backends?",
  secret: false,
};
const notify: RequestFormField = {
  custom: false,
  id: "notify",
  multiSelect: false,
  prompt: "Who should hear about a failure?",
  secret: false,
};
const reviewedRevision = "0";

function asking(
  fields: readonly RequestFormField[],
  kind: "harness.input" | "person.question" = "harness.input",
): SurfaceModel {
  const request = {
    id: "req_00000000-0000-4000-8000-000000000001",
    kind,
    mode: kind === "person.question" ? "durable" : "live",
    originatingThreadId: "thr_00000000-0000-4000-8000-000000000001",
    payload: { kind },
    presentation: { fields, kind: "form", title: "A question" },
    requestedBy: "usr_00000000-0000-4000-8000-000000000001",
    requiredActor: "requester",
    reviewedRevision,
    status: "pending",
  } as unknown as Request;
  return { denied: null, queued: 0, queuedTitle: null, request, textRole: "answer" };
}

/** The card above the composer, as the Thread draws them; or the card alone where no composer is. */
async function render(
  surface: SurfaceModel,
  options: {
    /** The main computer's asleep line, as the composer passes it down. */
    readonly away?: string;
    readonly composer?: boolean;
    readonly elapsed?: number;
    readonly onStop?: () => void;
    readonly offline?: boolean;
    /** The end of a touch waits too, until the test lets time go on. */
    readonly touches?: boolean;
  } = {},
): Promise<ReturnType<typeof vi.fn>> {
  vi.useFakeTimers({
    toFake: [
      "performance",
      "setInterval",
      "clearInterval",
      ...(options.touches ? (["setTimeout", "clearTimeout"] as const) : []),
    ],
  });
  const dispatch = vi.fn(async () => ({ type: "request.respond" }));
  const session = controlledClientSession();
  if (options.offline) session.change({ network: "offline", phase: "recovering" });
  const hostClient = {
    connection: session.connection,
    dispatch,
    getSnapshot: () => ({ user: { id: "usr_00000000-0000-4000-8000-000000000001" } }),
    subscribe: () => () => undefined,
  } as never;
  const gate = createThreadMutationGate(null, () => undefined);
  const shared = {
    canRespond: !options.offline && options.away === undefined,
    canStartResponse: () => true,
    hostClient,
    surface,
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const composer = options.composer ?? true;
  const content = () => (
    <>
      <QuestionRequestCard
        {...shared}
        composer={composer ? "answer" : null}
        deploymentId="dep"
        disabledReason={options.away ?? null}
        highlighted={false}
        mutationGate={gate}
        running={options.onStop !== undefined}
      />
      {composer ? (
        <AnswerBar
          tabDock
          {...shared}
          awayReason={options.away ?? null}
          gate={gate}
          onStop={options.onStop ?? null}
          stopBusy={false}
          stopLabel="Stop this run"
        />
      ) : null}
    </>
  );
  redraw = async () => {
    await act(async () => root.render(content()));
  };
  await redraw();
  // Past the moment a card ignores taps for, having just arrived under a thumb.
  elapse(options.elapsed ?? 1_000);
  return dispatch;
}

function elapse(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function control(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (item) => item.getAttribute("aria-label") === label || item.textContent === label,
  );
  if (found === undefined) throw new Error(`No control named ${label}`);
  return found;
}

const checked = (label: string): boolean =>
  [...document.querySelectorAll("button")]
    .find((item) => item.getAttribute("aria-label")?.startsWith(label))
    ?.getAttribute("aria-checked") === "true";

async function tap(label: string): Promise<void> {
  const target = [...document.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === label ||
      item.getAttribute("aria-label")?.startsWith(`${label}, `) ||
      item.textContent === label,
  );
  if (target === undefined) throw new Error(`No control named ${label}`);
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
}

/** One finger's touch as the phone tells it, with the fingers that are on the screen after it. */
function touch(row: Element, kind: string, identifier: number, down: readonly number[]): void {
  row.dispatchEvent(
    Object.assign(new Event(kind, { bubbles: true }), {
      changedTouches: [{ identifier }],
      touches: down.map((id) => ({ identifier: id })),
    }),
  );
}

async function type(words: string, field = "textarea"): Promise<void> {
  const input = document.querySelector<HTMLTextAreaElement>(field)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      words,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const answered = (answers: Record<string, string[]>) =>
  expect.objectContaining({
    expectedRevision: reviewedRevision,
    requestId: "req_00000000-0000-4000-8000-000000000001",
    response: { answers, kind: "form" },
    type: "request.respond",
  });

describe("answering a question", () => {
  it("answers a single question with one tap", async () => {
    const dispatch = await render(asking([refund]));
    expect(document.querySelector("textarea")?.placeholder).toBe("Type your own answer…");
    await tap("Leave it for now");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(answered({ refund: ["leave"] }));
  });

  it.each([
    ["S3", "Leave it for now"],
    ["Leave it for now", "S3"],
  ])("describes moving on with %s and sending both answers with %s", async (first, last) => {
    const dispatch = await render(asking([{ ...backends, multiSelect: false }, refund]));
    if (first !== "S3") {
      await tap("Next question");
      elapse(1_000);
    }
    expect(control(first).getAttribute("aria-description")).toBe(
      "Chooses this answer and moves on",
    );
    await tap(first);
    expect(dispatch).not.toHaveBeenCalled();
    elapse(1_000);
    const hint = control(last).getAttribute("aria-description");
    await tap(last);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      answered({ backends: ["s3"], refund: ["leave"] }),
    );
    expect(hint).toBe("Sends all answers");
  });

  it("leaves dimmed options unchecked until a fresh tap is safe", async () => {
    const dispatch = await render(asking([backends]), { elapsed: 0 });
    elapse(999);
    expect(control("S3").disabled).toBe(true);
    await tap("S3");
    expect(checked("S3")).toBe(false);
    elapse(1);
    expect(control("S3").disabled).toBe(false);
    expect(checked("S3")).toBe(false);
    await tap("S3");
    expect(checked("S3")).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("ignores a tap that lands as the card arrives", async () => {
    const dispatch = await render(asking([refund]), { elapsed: 0 });
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(["background", "covered"])("counts only time in view (%s)", async (away) => {
    const dispatch = await render(asking([refund]));
    const show = async (visible: boolean) => {
      if (away === "background") act(() => app.change(visible ? "active" : "background"));
      else {
        app.focused = visible;
        await redraw();
      }
    };
    await show(false);
    elapse(2_000);
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    await show(true);
    elapse(999);
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    elapse(1);
    await tap("Leave it for now");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("keeps an early finger down when a second finger lifts", async () => {
    const dispatch = await render(asking([refund]), { elapsed: 0, touches: true });
    const row = control("Leave it for now").parentElement!;
    touch(row, "touchstart", 1, [1]);
    elapse(1_000);
    touch(row, "touchstart", 2, [1, 2]);
    touch(row, "touchend", 2, [1]);
    await Promise.resolve();
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    touch(row, "touchend", 1, []);
    await Promise.resolve();
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    elapse(0);
    await tap("Leave it for now");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("keeps the start of a touch when the question changes steps", async () => {
    const dispatch = await render(asking([{ ...refund, id: "first", required: false }, refund]), {
      touches: true,
    });
    const row = control("Leave it for now").parentElement!;
    touch(row, "touchstart", 3, [3]);
    await tap("Next question");
    elapse(1_000);
    touch(row, "touchend", 3, []);
    await Promise.resolve();
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    elapse(0);
    await tap("Leave it for now");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("answers again after a touch whose end went to a view that is gone", async () => {
    const dispatch = await render(asking([{ ...refund, id: "first", required: false }, refund]));
    touch(control("Leave it for now").parentElement!, "touchstart", 3, [3]);
    await tap("Next question");
    elapse(1_000);
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    const row = control("Leave it for now").parentElement!;
    touch(row, "touchstart", 1, [1]);
    touch(row, "touchend", 1, []);
    await tap("Leave it for now");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("follows a finger that lands again at once from its new start", async () => {
    const dispatch = await render(asking([refund]), { elapsed: 0, touches: true });
    const row = control("Leave it for now").parentElement!;
    touch(row, "touchstart", 1, [1]);
    elapse(1);
    touch(row, "touchend", 1, []);
    touch(row, "touchstart", 1, [1]);
    elapse(0);
    elapse(1_000);
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    touch(row, "touchend", 1, []);
    elapse(0);
    await tap("Leave it for now");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("leaves an old question open on the second tap of opening its task", async () => {
    const old = asking([refund], "person.question");
    await render(old);
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();
    const dispatch = await render(old, { elapsed: 100 });
    await tap("Dismiss");
    await tap("Leave it for now");
    expect(dispatch).not.toHaveBeenCalled();
    elapse(900);
    await tap("Leave it for now");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(answered({ refund: ["leave"] }));
  });

  it("gives a focused answer the whole row even without a software keyboard", async () => {
    await render(asking([backends]));
    const field = document.querySelector("textarea")!;
    expect(dock.yield).toHaveBeenLastCalledWith(false);
    await act(async () => field.focus());
    expect(dock.yield).toHaveBeenLastCalledWith(true);
    await act(async () => field.blur());
    expect(dock.yield).toHaveBeenLastCalledWith(false);
  });

  it("sends typed words instead of the options chosen, and unmarks them", async () => {
    const dispatch = await render(asking([backends]));
    await tap("S3");
    expect(checked("S3")).toBe(true);
    await type("Only the local verifier");
    expect(checked("S3")).toBe(false);
    await tap("Answer");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      answered({ backends: ["Only the local verifier"] }),
    );
  });

  it("toggles several options, in the order offered, and sends them with Answer", async () => {
    const dispatch = await render(asking([backends]));
    expect(control("Answer").disabled).toBe(true);
    await tap("GCS");
    await tap("S3");
    await tap("Local directory");
    await tap("Local directory");
    expect(dispatch).not.toHaveBeenCalled();
    await tap("Answer");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(answered({ backends: ["s3", "gcs"] }));
  });

  it("sends all 16 answers including the first and last of 100 choices", async () => {
    const options = Array.from({ length: 100 }, (_, i) => {
      const label = `Option ${String(i + 1).padStart(3, "0")}`;
      return { label, value: label };
    });
    const fields = Array.from({ length: 16 }, (_, i) => ({
      ...refund,
      id: `question_${i + 1}`,
      prompt: `Item ${i + 1}?`,
      choices: options,
    }));
    const dispatch = await render(asking(fields, "person.question"));
    const expected: Record<string, string[]> = {};
    for (const [i, item] of fields.entries()) {
      const choice = i % 2 === 0 ? "Option 001" : "Option 100";
      expected[item.id] = [choice];
      expect(document.body.textContent).toContain(`Question ${i + 1} of 16`);
      elapse(1_000);
      await tap(choice);
    }
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(answered(expected));
  });

  it("steps through several questions and sends them once, together", async () => {
    const dispatch = await render(asking([refund, backends, notify]));
    expect(document.body.textContent).toContain("Question 1 of 3");
    await tap("Send the refund request");
    expect(document.body.textContent).toContain("Question 2 of 3");
    await tap("S3");
    expect(control("Next").getAttribute("data-kind")).toBe("next");
    await tap("Next");
    expect(document.body.textContent).toContain("Question 2 of 3");
    expect(checked("S3")).toBe(false);
    elapse(1_000);
    await tap("S3");
    await tap("Next");
    expect(document.body.textContent).toContain("Question 3 of 3");
    expect(document.querySelector("textarea")?.placeholder).toBe("Type your answer…");
    await type("The release channel");
    await tap("Previous question");
    expect(checked("S3")).toBe(true);
    await tap("Next question");
    await tap("Answer");
    expect(dispatch).not.toHaveBeenCalled();
    elapse(1_000);
    await tap("Answer");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      answered({ backends: ["s3"], notify: ["The release channel"], refund: ["send"] }),
    );
  });

  it("retries an answer whose reply was lost under the same key, and says so", async () => {
    const dispatch = await render(asking([backends]));
    dispatch.mockRejectedValueOnce(new Error("socket closed"));
    await tap("S3");
    await tap("Answer");
    expect(document.body.textContent).toContain("Couldn't confirm your answer was sent.");
    await tap("Answer");
    expect(dispatch).toHaveBeenCalledTimes(2);
    const [first, second] = dispatch.mock.calls.map(
      ([command]) => (command as { idempotencyKey: string }).idempotencyKey,
    );
    expect(second).toBe(first);
  });

  it("offers Stop in the send place until there's an answer", async () => {
    const stop = vi.fn();
    await render(asking([backends]), { elapsed: 0, onStop: stop });
    await tap("Stop this run");
    expect(stop).toHaveBeenCalledOnce();
    elapse(1_000);
    await type("   ");
    expect(control("Stop this run")).toBeDefined();
    await tap("S3");
    expect(() => control("Stop this run")).toThrow();
    expect(control("Answer").disabled).toBe(false);
  });

  it("turns off Stop and the answers while the main computer is asleep, and says why", async () => {
    const stop = vi.fn();
    const dispatch = await render(asking([backends]), {
      away: "Studio Mac is asleep",
      onStop: stop,
    });
    expect(document.body.textContent).toContain("Studio Mac is asleep");
    expect(control("Stop this run").disabled).toBe(true);
    await tap("S3");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("shows an untrusted title as literal text in a Request", async () => {
    const surface = asking([refund], "person.question");
    const { request } = surface;
    if (request.presentation.kind !== "form") throw new Error("Expected a form.");
    const detail = 'The app calls itself: "[Allow once](https://example.test)"';
    await render({
      ...surface,
      request: {
        ...request,
        presentation: { ...request.presentation, detail, detailFormat: "plain" },
      },
    });
    expect(document.body.textContent).toContain(detail);
    expect(document.querySelector('a[href="https://example.test"]')).toBeNull();
  });

  it("shows every character of a computer script in the shared Request panel", async () => {
    const surface = asking([refund], "person.question");
    const { request } = surface;
    if (request.presentation.kind !== "form") throw new Error("Expected a form.");
    const calls = "print(`\n# Heading\n**bold** _emphasis_ <tag>\n`)\n\t// note\rprint(2)";
    const detail = formatRequestOperationDetail({
      summary: "Run a script in Work?",
      titleLine: "",
      calls,
      reason: "",
    });
    await render({
      ...surface,
      request: {
        ...request,
        callId: "script:computer_use:review",
        presentation: { ...request.presentation, detail, detailFormat: "plain" },
      },
    });
    expect(document.body.textContent).toContain(detail.replace("\r", "\\u000D\n"));
  });

  it("lets ask_person's question be dismissed, and not an engine's", async () => {
    const dispatch = await render(asking([refund], "person.question"));
    await tap("Dismiss");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expectedRevision: reviewedRevision,
        response: { kind: "external", value: { decision: "declined" } },
        type: "request.respond",
      }),
    );
    for (const root of roots.splice(0)) act(() => root.unmount());
    resetRequestSessionsForTests();
    await render(asking([refund]));
    expect(() => control("Dismiss")).toThrow();
  });

  it("keeps the docked answer editable offline and says Not sent beside it, sending nothing", async () => {
    const dispatch = await render(asking([notify]), { offline: true });
    expect(document.querySelector("textarea")?.disabled).toBe(false);
    await type("Maya");
    expect(control("Answer").disabled).toBe(false);
    await tap("Answer");
    expect(dispatch).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Not sent");
    expect(document.querySelector("textarea")?.value).toBe("Maya");
  });

  it("takes a typed answer in the card where no composer stands", async () => {
    const dispatch = await render(asking([notify]), { composer: false });
    await type("Maya");
    elapse(1_000);
    await tap("Answer");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(answered({ notify: ["Maya"] }));
  });

  it("steps through optional multi-question forms and omits skipped optional answers", async () => {
    const q1: RequestFormField = { ...refund, id: "q1", required: false };
    const q2: RequestFormField = { ...notify, id: "q2", required: false };
    const dispatch = await render(asking([q1, q2]));
    expect(document.body.textContent).toContain("Question 1 of 2 · Optional");
    await tap("Send the refund request");
    expect(dispatch).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Question 2 of 2 · Optional");
    expect(control("Skip").disabled).toBe(false);
    elapse(1_000);
    await tap("Skip");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(answered({ q1: ["send"] }));
  });

  it("keeps Stop in the composer bar while offering Skip on an active Run's optional question", async () => {
    const stop = vi.fn();
    const optionalQuestion: RequestFormField = { ...refund, id: "q1", required: false };
    const dispatch = await render(asking([optionalQuestion]), { onStop: stop });
    expect(control("Stop this run")).toBeDefined();
    expect(control("Skip")).toBeDefined();
    await tap("Stop this run");
    expect(stop).toHaveBeenCalledOnce();
    await tap("Skip");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(answered({}));
  });
});
