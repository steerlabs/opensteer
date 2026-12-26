// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  groupTranscriptEntries,
  taskWorkView,
  threadActivity,
  threadActivityIndicator,
  threadStartWait,
  threadStopTarget,
  transcriptVoice,
  type MessageEntry,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  mcpPresentationScenarios,
  mcpPresentationTool,
  threadActivityScenarios,
  withAccountPreparing,
} from "@opensteer/client/test-support";
import { composerView, type ComposerState } from "./composer-model.js";
import { Message, TranscriptGroupRow, WorkingIndicator } from "./transcript.js";

// The indicator is drawn by the real component with DOM hosts; the platform
// primitives and animation drivers are outside this check.
vi.mock("../ui/page-presence.js", () => ({ useScreenPresence: () => ({ shown: true }) }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("./settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26" },
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children }: { children?: ReactNode }) => <button>{children}</button>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => <div data-working>{children}</div>,
  },
  LayoutAnimationConfig: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../ui/reduce-motion.js", () => ({ useReduceMotion: () => true }));
vi.mock("../ui/motion.js", () => ({ appear: undefined, exit: undefined }));
vi.mock("./app-card.js", () => ({ AppCard: () => null }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  StatusDot: ({ live }: { live?: boolean }) => <i data-dot={live ? "breathing" : "still"} />,
  TypingDots: () => null,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: (props: { readonly active: boolean; readonly children?: ReactNode }) => (
    <span data-shimmer={props.active}>{props.children}</span>
  ),
}));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => <i data-chat-orb /> }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("./message-hold.js", () => ({
  MessageHold: (props: { children: ReactNode }) => props.children,
  MessageMore: (props: { reportId: string }) => <i data-report={props.reportId} />,
}));
vi.mock("../ui/copy-mark.js", () => ({ CopyMark: () => null }));
vi.mock("./attachment-views.js", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    MessageAttachments: () => null,
    TranscriptHostClientContext: React.createContext(null),
  };
});
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
  PlainProse: ({ text }: { text: string }) => <p>{text}</p>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

// The seeded Thread, on the account the mock names Codex.
const seeded = { harnessLabel: "Codex", id: "thr_00000000-0000-4000-8000-000000000004" };

const idleComposer: ComposerState = {
  attachments: 0,
  attachmentsReady: true,
  canRespond: true,
  disabledReason: null,
  focused: false,
  pendingCommand: false,
  presenting: false,
  readOnly: false,
  running: false,
  sending: false,
  text: "",
  textHidden: false,
  voice: false,
};

describe("a Thread's activity on the phone", () => {
  function mount(node: ReactNode) {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(node));
    return container;
  }

  it.each(mcpPresentationScenarios)(
    "presents %s while running and after completion",
    (name, args, active, done) => {
      for (const running of [true, false]) {
        const group = groupTranscriptEntries([mcpPresentationTool(name, args, running)])[0]!;
        const container = mount(
          <TranscriptGroupRow
            group={group}
            open={true}
            onToggleOpen={() => {}}
            highlightRequestId={null}
            onOpenStep={() => {}}
            onOpenThread={() => {}}
            spacingTop={0}
            viewerUserId={null}
          />,
        );
        expect(container.textContent).toContain(running ? active : done);
      }
    },
  );

  it.each([true, false])(
    "attributes connection input to its agent (conversation=%s)",
    (conversation) => {
      const message: MessageEntry = {
        author: { kind: "connection", connectionId: "mcn_external", displayName: "Research agent" },
        body: "Check these sources",
        createdAt: "2026-11-03T10:00:00.000Z",
        id: "message-connection",
        kind: "message",
        messageKind: "input",
        runId: null,
      };
      const group = { kind: "message", key: message.id, entry: message } as const;
      expect(transcriptVoice(group, "owner")).toBe("input");
      const container = mount(
        <Message
          conversation={conversation}
          message={message}
          onReply={undefined}
          open={true}
          onToggle={() => {}}
          onOpenThread={() => {}}
          viewerUserId="owner"
        />,
      );
      expect(container.textContent).toContain("Research agent");
      expect(container.textContent).toContain(message.body);
    },
  );

  it.each([
    ["with words", "The migration is ready."],
    ["with nothing but files", ""],
  ])("keeps what an agent wrote in a task reportable, %s", (_name, body) => {
    const message: MessageEntry = {
      author: { kind: "platform", cause: "run-recovery" },
      body,
      createdAt: "2026-11-03T10:00:00.000Z",
      id: "message-reply",
      kind: "message",
      messageKind: "assistant",
      runId: null,
    };
    const props = {
      conversation: false,
      message,
      onOpenThread: () => {},
      onReply: undefined,
      onToggle: () => {},
      open: true,
      viewerUserId: "owner",
    };
    const finished = mount(<Message {...props} />);
    expect(finished.querySelector("[data-report]")?.getAttribute("data-report")).toBe(message.id);

    const streaming = mount(<Message {...props} message={{ ...message, streaming: true }} />);
    expect(streaming.querySelector("[data-report]")).toBeNull();
  });

  // The row vanished once the pill showed; only its motion should stop.
  // Its words alone say it, shimmering as the status line's do, with no dot beside them.
  it("keeps the working line through an outage, holding its words still", () => {
    const indicator = { kind: "status", label: "Working" } as const;
    const live = mount(<WorkingIndicator indicator={indicator} />);
    expect(live.querySelector("[data-dot]")).toBeNull();
    expect(live.querySelector("[data-shimmer]")?.getAttribute("data-shimmer")).toBe("true");
    const out = mount(<WorkingIndicator indicator={indicator} live={false} />);
    expect(out.querySelector("[data-working]")?.textContent).toBe("Working");
    expect(out.querySelector("[data-shimmer]")?.getAttribute("data-shimmer")).toBe("false");
  });

  it.each(threadActivityScenarios(seeded).map((scenario) => [scenario.name, scenario] as const))(
    "shows the line and Stop every client shows when %s",
    (_name, scenario) => {
      const client = new MockHostClient({ latencyMs: 0 });
      const snapshot = client.getSnapshot();
      client.dispose();
      const summary = snapshot.threads.find(({ id }) => id === seeded.id);
      const harness = snapshot.harnesses.find(({ id }) => id === summary?.harnessInstanceId);
      if (!summary || !harness) throw new Error("The seeded Thread is missing.");
      const environments = scenario.accountPreparing
        ? withAccountPreparing(snapshot.environments, harness)
        : snapshot.environments;
      // What the Thread screen derives and hands to the transcript and composer.
      const thread = { ...summary, status: scenario.status, work: scenario.work ?? summary.work };
      const activity = threadActivity({
        entries: scenario.entries,
        runQueue: scenario.runQueue,
        thread,
      });
      const startHold =
        threadStartWait({ environments, runQueue: scenario.runQueue, thread })?.label ?? null;
      const indicator = threadActivityIndicator(activity, {
        conversation: false,
        groups: groupTranscriptEntries(scenario.entries, { startHold }),
        startHold,
        workLine: taskWorkView(thread).line,
      });
      const running =
        taskWorkView(thread).stoppable ||
        threadStopTarget({ runQueue: scenario.runQueue, thread }) !== null;

      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      act(() => root.render(indicator ? <WorkingIndicator indicator={indicator} /> : null));
      expect(container.querySelector("[data-working]")?.textContent ?? null).toBe(
        scenario.expected.line,
      );

      const stop = composerView({ ...idleComposer, running }).action === "stop";
      expect(!stop ? "absent" : activity === "stopping" ? "disabled" : "enabled").toBe(
        scenario.expected.stop,
      );
    },
  );
});
