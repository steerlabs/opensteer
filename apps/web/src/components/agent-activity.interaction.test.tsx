import { DeviceIdSchema } from "@opensteer/core";
import {
  cloudComputerDiskFullCode,
  cloudComputerDiskWasFull,
  supportEmail,
} from "@opensteer/control-plane-protocol";
import { PopUpProvider } from "./pop-up.js";
import * as clipboard from "@opensteer/shared/clipboard";
// @vitest-environment happy-dom
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";

import { act, Profiler, StrictMode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  HttpHostClient,
  type UsageLimitRecoveryModel,
} from "@opensteer/client/host";
import {
  TaskHistoryContext,
  ActiveUsageLimitContext,
  type ActiveUsageLimit,
} from "@opensteer/client/react";
import { PersonalDetailSnapshotSchema } from "@opensteer/protocol/personal-sync";
import { TranscriptItemSchema } from "@opensteer/protocol/transcript";
import type {
  AgentCard,
  HostClient,
  MessageEntry,
  PlaceEntry,
  ReasoningEntry,
  RunEntry,
  ToolEntry,
  TranscriptEntry,
} from "@opensteer/client/host";
import {
  MockHostClient,
  MockPersonalHost,
  mockComputerUseToolRefs,
  mockComputerUseTurn,
  withToolStep,
} from "@opensteer/client/mock";
import {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  TabIdSchema,
  createId,
  defaultTaskSymbol,
  ThreadIdSchema,
  type BrowserPageContentPart,
  type Tab,
} from "@opensteer/core";
import { computerUseStops } from "@opensteer/client/integrations";
import {
  createMessageOutboxStorage,
  disposeMessageOutbox,
  initializeMessageOutbox,
} from "@opensteer/client/host";
import {
  foldedWorkFixture,
  mcpPresentationScenarios,
  mcpPresentationTool,
} from "@opensteer/client/test-support";
import { AgentTranscript, ConversationActivity, SubagentSteps } from "./agent-activity.js";
import { rowHeights } from "./virtual-transcript.js";
import type { TranscriptTabSource } from "./transcript-context.js";
import type { WorkspaceNavigation } from "./workspace/navigation.js";
import { useWorkspaceNavigation } from "./workspace/navigation.js";
import { WorkspaceProvider } from "./workspace/workspace-context.js";

/** Chips open places through the workspace's navigation, as they do in the app. */
function TestWorkspace({
  children,
  onShow,
}: {
  readonly children: React.ReactNode;
  readonly onShow?: WorkspaceNavigation["showPlace"];
}) {
  const nav = useWorkspaceNavigation({ deploymentId: null, userId: null });
  return (
    <WorkspaceProvider
      nav={onShow ? { ...nav, showPlace: onShow } : nav}
      openDrawer={() => undefined}
    >
      {children}
    </WorkspaceProvider>
  );
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

let sequence = 0;

function tool(overrides: Partial<Omit<ToolEntry, "step">> = {}): ToolEntry {
  sequence += 1;
  return withToolStep({
    arguments: { command: "/bin/zsh -lc 'pnpm test'" },
    callId: `call-${sequence}`,
    completedAt: "2026-08-16T10:00:04.000Z",
    createdAt: "2026-08-16T10:00:01.000Z",
    id: `tool:run-a:call-${sequence}`,
    integration: null,
    isError: false,
    kind: "tool",
    output: { text: "12 tests passed" },
    runId: "run-a",
    state: "done",
    streamText: "",
    tool: { name: "shell", namespace: "codex" },
    ...overrides,
  });
}

function reasoning(overrides: Partial<ReasoningEntry> = {}): ReasoningEntry {
  return {
    completedAt: null,
    createdAt: "2026-08-16T10:00:02.000Z",
    id: "reasoning:run-a:block-1",
    kind: "reasoning",
    runId: "run-a",
    state: "streaming",
    text: "I am tracing the live rendering path.",
    ...overrides,
  };
}

const run: RunEntry = {
  createdAt: "2026-08-16T10:00:00.000Z",
  error: null,
  id: "run:run-a",
  kind: "run",
  replyMessageId: null,
  runId: "run-a",
  status: "completed",
};

const note: MessageEntry = {
  author: { cause: "test", kind: "platform" },
  body: "Page control is off, so I'll read the public page.",
  createdAt: "2026-08-16T10:00:02.000Z",
  id: "message-note",
  kind: "message",
  messageKind: "assistant",
  runId: "run-a",
};

function mount(entries: TranscriptEntry[]): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  render(root, entries);
  return container;
}

function render(root: Root, entries: TranscriptEntry[]): void {
  act(() =>
    root.render(
      <MemoryRouter initialEntries={["/tasks/thread-1"]}>
        <AgentTranscript entries={entries} />
      </MemoryRouter>,
    ),
  );
}

function click(element: Element | null | undefined): void {
  if (!(element instanceof HTMLElement)) throw new Error("Nothing to click");
  act(() => element.click());
}

function button(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
}

/** A turn's status line, which opens and closes its folded steps. */
function status(container: HTMLElement): HTMLElement {
  const head = container.querySelector<HTMLElement>(".work__head");
  if (!head) throw new Error("No status line");
  return head;
}

describe("AgentTranscript work", () => {
  it("copies the disk support address on desktop and explains a blocked copy", async () => {
    const openExternalUrl = vi.fn();
    vi.stubGlobal("opensteerDesktop", { openExternalUrl });
    const copy = vi
      .spyOn(clipboard, "copyText")
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    try {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      const show = (message: string) =>
        act(() =>
          root.render(
            <MemoryRouter>
              <PopUpProvider>
                <AgentTranscript
                  entries={[
                    {
                      ...run,
                      status: "failed",
                      error: {
                        code: cloudComputerDiskFullCode,
                        message,
                        ownerMessage: message,
                        retryable: false,
                      },
                    },
                  ]}
                />
              </PopUpProvider>
            </MemoryRouter>,
          ),
        );
      show("Write to somebody@example.test.");
      expect(button(container, "Copy support address")).toBeUndefined();
      show(cloudComputerDiskWasFull);
      expect(container.querySelector('a[href^="mailto:"]')).toBeNull();
      const action = button(container, "Copy support address");
      expect(action).toBeDefined();
      expect(copy).not.toHaveBeenCalled();
      await act(async () => action!.click());
      expect(copy).toHaveBeenCalledWith(supportEmail);
      expect(document.body.textContent).toContain("Support address copied");
      await act(async () => action!.click());
      expect(document.body.textContent).toContain("Copy was blocked");
      expect(container.textContent).toContain(supportEmail);
      expect(openExternalUrl).not.toHaveBeenCalled();
    } finally {
      copy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("offers one Fork from here beside Copy only for a finished reply", async () => {
    const fork = vi.fn();
    const source = { title: "Race results", messageId: "answer", open: vi.fn() };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const show = async (id: string, active = false, answer = note, confirmed = true) =>
      act(async () => {
        root.render(
          <MemoryRouter>
            <TaskHistoryContext value={{ fork, edit: vi.fn(), source }}>
              <AgentTranscript
                entries={[
                  {
                    ...run,
                    status: active ? "running" : "completed",
                    replyMessageId: confirmed ? id : null,
                  },
                  { ...answer, id },
                ]}
              />
            </TaskHistoryContext>
          </MemoryRouter>,
        );
      });
    const action = () => container.querySelector('[aria-label="Fork from here"]');
    await show("unfinished", false, note, false);
    expect(action()).toBeNull();
    await show("answer", true);
    expect(action()).toBeNull();
    await show("answer");
    expect(action()?.parentElement?.querySelector('[aria-label="Copy reply"]')).toBeTruthy();
    click(action());
    expect(fork).toHaveBeenCalledWith("answer", true);
    expect(container.querySelectorAll('[aria-label="Fork from here"]')).toHaveLength(1);
    const link = container.querySelector('[data-message-id="answer"] .mark--words');
    expect(link?.textContent).toBe("Forked from Race results");
    click(link);
    expect(source.open).toHaveBeenCalledOnce();
    await show("file", false, {
      ...note,
      body: "",
      attachments: [
        {
          type: "artifact",
          artifactId: createId("attachment"),
          name: "score.txt",
          mediaType: "text/plain",
          sizeBytes: 10,
        },
      ],
    });
    expect(container.querySelector('[aria-label="Copy reply"]')).toBeNull();
    click(action());
    expect(fork).toHaveBeenLastCalledWith("file", true);
  });

  it.each([false, true])(
    "keeps Fork on copied replies and only requests files for the linked reply (conversation: %s)",
    async (conversation) => {
      const fork = vi.fn();
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      const source = { title: "Race results", messageId: "linked", open: vi.fn() };
      for (const [id, link] of [
        ["ordinary", undefined],
        ["earlier", source],
        ["linked", source],
      ] as const) {
        await act(async () => {
          root.render(
            <MemoryRouter>
              <TaskHistoryContext value={{ fork, edit: vi.fn(), source: link }}>
                <AgentTranscript
                  conversation={conversation}
                  entries={[{ ...note, id, runId: null }]}
                />
              </TaskHistoryContext>
            </MemoryRouter>,
          );
        });
        click(container.querySelector('[aria-label="Fork from here"]'));
        expect(fork).toHaveBeenLastCalledWith(id, id === "linked");
      }
    },
  );

  it.each(mcpPresentationScenarios)(
    "presents %s while running and after completion",
    (name, args, active, done) => {
      for (const running of [true, false]) {
        const container = mount([mcpPresentationTool(name, args, running)]);
        if (!running) click(status(container));
        expect(container.querySelector(".trace-line__label")?.textContent).toBe(
          running ? active : done,
        );
      }
    },
  );

  // Failure modes: steps crowd out what the agent wrote; a failed step the
  // agent read and carried on from shows as an alarm on the turn; opening a
  // step's detail opens or closes anything else.
  it("folds to the last word and opens steps and details independently", () => {
    const container = mount([
      run,
      tool(),
      tool({ isError: true, output: { text: "lint failed" }, state: "failed" }),
      note,
      tool({
        arguments: { fresh: true },
        output: { text: "{}" },
        tool: { name: "browser_session_open", namespace: "opensteer" },
      }),
      { ...note, body: "OpenCode is an open-source coding agent.", id: "message-reply" },
    ]);

    const head = status(container);
    expect(head.textContent).toBe("Worked for 3s");
    expect(head.tagName).toBe("BUTTON");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".trace-line__failed")).toBeNull();
    expect(container.textContent).not.toContain("public page");
    expect(container.textContent).toContain("open-source coding agent");
    expect(container.querySelector(".trace-line")).toBeNull();

    // Two commands are one stretch, a group that says what it did and what failed; the agent's
    // note stands between it and the browser step, which is a stretch of one row.
    click(head);
    const commands = button(container, "Ran 2 commands");
    expect(commands?.textContent).toBe("Ran 2 commands1 failed");
    expect(button(container, "Opened a browser")).toBeDefined();
    expect(container.querySelector('a[href="/tasks/thread-1?panel=browser"]')).toBeNull();
    const text = container.textContent!;
    expect(text.indexOf("Ran 2 commands")).toBeLessThan(text.indexOf("public page"));
    expect(text.indexOf("public page")).toBeLessThan(text.indexOf("Opened a browser"));

    click(commands);
    const lines = container.querySelectorAll(".trace-list .trace-line__head");
    expect(lines).toHaveLength(2);
    // The failed step says so in words, and its glyph turns amber; the one that passed says nothing.
    expect(lines[0]?.querySelector(".trace-line__failed")).toBeNull();
    expect(lines[1]?.querySelector(".trace-line__failed")?.textContent).toBe("failed");
    expect(container.querySelectorAll(".trace-list .trace-line--failed")).toHaveLength(1);

    click(lines[1]);
    expect(container.querySelector(".trace-code--command")?.textContent).toBe("pnpm test");
    expect(container.textContent).toContain("lint failed");

    click(commands);
    expect(container.textContent).not.toContain("lint failed");
    click(head);
    expect(container.querySelector(".trace-line")).toBeNull();
    expect(container.textContent).not.toContain("public page");
    expect(container.textContent).toContain("open-source coding agent");
  });

  // The live stretch is one live row: what runs now, shimmering, under the latest thought's line.
  // The reader's opened rows and the thought's node survive completion.
  it("draws the work under way as one live row and keeps opened steps through completion", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const first = tool();
    const thought = reasoning();
    const second = tool({
      callId: "call-live",
      completedAt: null,
      id: "tool:run-a:call-live",
      state: "running",
    });

    render(root, [{ ...run, status: "running" }, first, thought, second]);

    // The status line ticks; what is under way is the live row's to say.
    expect(status(container).textContent).toMatch(/^Working · \d+/u);
    const live = container.querySelector<HTMLButtonElement>(".trace-live");
    expect(live?.getAttribute("aria-expanded")).toBe("false");
    expect(live?.querySelector(".trace-live__thought")?.textContent).toBe(
      "I am tracing the live rendering path.",
    );
    expect(live?.querySelector(".trace-line__label--live")?.textContent).toBe("Running a command");
    expect(container.querySelectorAll(".trace-line__label--live")).toHaveLength(1);
    // Only words under way hold the shade that moves over them.
    expect(container.querySelectorAll(".live-shade")).toHaveLength(1);
    expect(live?.querySelector(".trace-line__label--live > .live-shade")).not.toBeNull();

    // Opened, the stretch lists its rows; a thought's row is its own line, closed until asked.
    click(live);
    expect(container.querySelector(".trace-live")).toBeNull();
    const thoughtRow = button(container, "I am tracing the live rendering path.");
    expect(thoughtRow?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".trace-thought")).toBeNull();
    click(thoughtRow);
    // Opened, the row is titled for the thinking and the whole of it reads below.
    expect(button(container, "Thinking")?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".trace-thought")?.textContent).toContain("live rendering path");
    click(status(container));
    click(status(container));
    expect(button(container, "Thinking")?.getAttribute("aria-expanded")).toBe("true");
    const thoughtNode = container.querySelector(".trace-thought");

    render(root, [
      run,
      first,
      reasoning({ completedAt: "2026-08-16T10:00:04.000Z", state: "done" }),
      { ...second, completedAt: "2026-08-16T10:00:05.000Z", state: "done" },
    ]);

    expect(status(container).textContent).toBe("Worked for 4s");
    expect(container.querySelector(".trace-thought")).toBe(thoughtNode);
    expect(container.querySelector(".trace-thought")?.textContent).toContain("live rendering path");

    click(button(container, "Thought"));
    expect(container.querySelector(".trace-thought")).toBeNull();
  });

  it("starts thoughts collapsed and keeps manual expansion local per thought", () => {
    const container = mount([
      { ...run, status: "running" },
      reasoning({ state: "done", text: "Snapshot thought" }),
    ]);
    const root = roots.at(-1)!;
    click(container.querySelector(".trace-live"));
    expect(container.querySelector(".trace-thought")).toBeNull();
    expect(button(container, "Snapshot thought")?.getAttribute("aria-expanded")).toBe("false");
    click(button(container, "Snapshot thought"));
    expect(container.querySelector(".trace-thought")?.textContent).toBe("Snapshot thought");
    render(root, [
      { ...run, status: "running" },
      reasoning({ state: "done", text: "Snapshot thought" }),
      tool(),
      reasoning({ id: "new-thought", text: "New visible thought" }),
    ]);
    // The manually opened thought stays open; newly arriving thoughts start collapsed.
    expect(container.querySelectorAll(".trace-thought")).toHaveLength(1);
    expect(container.querySelector(".trace-thought")?.textContent).toBe("Snapshot thought");
    expect(button(container, "Thought")?.getAttribute("aria-expanded")).toBe("true");
    expect(button(container, "New visible thought")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("draws a stretch of two or more rows as one group, live or not, prose before it or not", () => {
    const firstNote = { ...note, id: "note-intro", body: "Checking the calendar first." };
    const finalNote = { ...note, id: "note-final", body: "Found the meeting." };
    const antigravityRead = tool({
      callId: "call-read",
      id: "tool:run-a:call-read",
      tool: { namespace: "antigravity", name: "read_file" },
      arguments: { path: "notes/calendar.md" },
    });
    const antigravityPlugin = tool({
      callId: "call-plugin",
      id: "tool:run-a:call-plugin",
      tool: { namespace: "antigravity", name: "mcp_opensteer_plugin_call" },
      arguments: { calls: { path: "gmail.messages_list" } },
    });
    for (const entries of [
      [
        { ...run, status: "running" as const },
        firstNote,
        antigravityRead,
        antigravityPlugin,
        reasoning({ id: "r-mid", state: "streaming", text: "Cross-referencing invite details." }),
        finalNote,
      ],
      [
        run,
        antigravityRead,
        antigravityPlugin,
        reasoning({ id: "r-mid", state: "done", text: "Cross-referencing invite details." }),
        finalNote,
      ],
    ] satisfies TranscriptEntry[][]) {
      const container = mount(entries);
      if (entries[0]?.kind === "run" && entries[0].status === "completed") click(status(container));
      const groups = container.querySelectorAll(".trace-group");
      expect(groups).toHaveLength(1);
      // Settled by the note after it, the stretch is not the work under way.
      expect(container.querySelector(".trace-live")).toBeNull();
      const groupHead = groups[0]!.querySelector<HTMLButtonElement>(".trace-line__head");
      expect(groupHead?.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector(".trace-list")).toBeNull();

      click(groupHead);
      expect(groupHead?.getAttribute("aria-expanded")).toBe("true");
      const listText = container.querySelector(".trace-list")?.textContent ?? "";
      expect(listText).toContain("Read calendar.md");
      expect(listText).toContain("notes/calendar.md");
      expect(listText).not.toContain("Mcp opensteer plugin call");
      expect(listText).toContain("Called gmail.messages_list");
      expect(listText).toContain("Cross-referencing invite details.");
      act(() => roots.pop()!.unmount());
      container.remove();
    }
  });

  // A live turn that wrote its last word and has not begun its next step is thinking: one tail
  // row says so, until the turn waits on the person, or is done.
  it("ends a live trace that is doing nothing visible with the thinking tail", () => {
    const container = mount([{ ...run, status: "running" }, tool(), note]);
    const root = roots.at(-1)!;
    // The tail is the trace's last line, and it says the turn is thinking.
    const tail = () => {
      const last = container.querySelector(".turn__content")?.lastElementChild;
      return last?.matches(".trace-line") && last.textContent === "Thinking" ? last : null;
    };
    expect(tail()?.querySelector(".trace-line__label--live")).not.toBeNull();
    render(root, [{ ...run, status: "waiting" }, tool(), note]);
    expect(tail()).toBeNull();
    render(root, [{ ...run, status: "running" }, tool(), { ...note, streaming: true }]);
    expect(tail()).toBeNull();
    render(root, [run, tool(), note]);
    expect(tail()).toBeNull();
  });

  it("starts historical thoughts compact, titled by what they thought", () => {
    const container = mount([run, reasoning({ state: "done" }), note]);
    expect(container.textContent).toContain(note.body);
    click(status(container));
    expect(container.querySelector(".trace-thought")).toBeNull();
    const row = button(container, "I am tracing the live rendering path.");
    expect(row?.querySelector(".trace-line__label")?.textContent).toBe(
      "I am tracing the live rendering path.",
    );
    click(row);
    expect(row?.querySelector(".trace-line__label")?.textContent).toBe("Thought");
    expect(container.querySelector(".trace-thought")?.textContent).toContain("live rendering path");
  });

  it("tells a live turn in order, then keeps only its last word mounted", () => {
    const first = tool();
    const answer = { ...note, id: "final-answer", body: "Final answer after the work." };
    const container = mount([{ ...run, status: "running" }, note, first, answer]);
    const root = roots.at(-1)!;
    const content = () => [...container.querySelector(".turn__content")!.children];
    const [head, noteNode, stepNode, answerNode] = content();
    expect(noteNode?.textContent).toContain(note.body);
    expect(stepNode?.textContent).toContain("Ran a command");
    expect(answerNode?.textContent).toBe(answer.body);
    render(root, [{ ...run, attempt: 2, replyMessageId: answer.id }, note, first, answer]);
    expect(content()).toEqual([head, answerNode]);
    expect(head?.textContent).toBe("Worked for 3s");
    // A restarted Run says nothing after its reply: the steer or resume note said it in place.
    expect(container.querySelector(".turn-notice")).toBeNull();
    expect(container.textContent).not.toContain("Restart");
    expect(answerNode?.querySelector('[aria-label="Copy reply"]')).not.toBeNull();
    const disclosure = status(container);
    disclosure.focus();
    click(disclosure);
    expect(document.activeElement).toBe(disclosure);
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(content()[0]).toBe(head);
    expect(content()[1]?.textContent).toContain(note.body);
    expect(content()[2]?.textContent).toContain("Ran a command");
    expect(content().at(-1)).toBe(answerNode);
    expect(container.querySelectorAll(".msg--assistant__marks")).toHaveLength(1);
    click(disclosure);
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(content()).toEqual([head, answerNode]);
  });

  it("copies finished code in a streaming list without handing over a partial block", async () => {
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
    const active: RunEntry = { ...run, status: "running" };
    const start =
      "1. Start\n   ```js\n   let n = 2;\n   ```\n2. Repeat\n   ```\n   while (n > 0) {";
    const answer = { ...note, id: "answer", body: start, streaming: true };
    const container = mount([active, note, answer]);
    const root = roots.at(-1)!;
    await act(async () => {
      await import("./markdown.js");
    });
    const block = (index: number) => container.querySelectorAll(".md-block")[index]!;
    const copyCode = (index: number) =>
      act(async () =>
        block(index).querySelector<HTMLButtonElement>('[aria-label="Copy code"]')?.click(),
      );
    expect(block(1).textContent).toContain("while (n > 0) {");
    await copyCode(1);
    expect(copy).not.toHaveBeenCalled();
    await copyCode(0);
    expect(copy).toHaveBeenCalledWith("let n = 2;");

    const body = start + "\n     n--;\n   }\n   ```";
    render(root, [active, note, { ...answer, body }]);
    expect(container.querySelector('[aria-label="Copy reply"]')).toBeNull();
    await copyCode(1);
    expect(copy).toHaveBeenLastCalledWith("while (n > 0) {\n  n--;\n}");

    const final = body + "\n\n" + "The loop runs twice. ".repeat(120) + "Done.";
    render(root, [
      { ...run, replyMessageId: answer.id },
      note,
      { ...answer, body: final, streaming: false },
    ]);
    expect(status(container).getAttribute("aria-expanded")).toBe("false");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Copy reply"]')?.click(),
    );
    expect(copy).toHaveBeenLastCalledWith(final);
    click(status(container));
    await copyCode(1);
    expect(copy).toHaveBeenLastCalledWith("while (n > 0) {\n  n--;\n}");
  });

  it("puts a single copy action on the response after five text-only updates", () => {
    const updates = Array.from({ length: 5 }, (_, index) => ({
      ...note,
      id: "update-" + index,
      body: "Agent " + index + " finished.",
    }));
    const answer = { ...note, id: "report", body: "The complete research report." };
    const container = mount([{ ...run, status: "running" }, ...updates]);
    const root = roots.at(-1)!;
    const copies = () => container.querySelectorAll('[aria-label="Copy reply"]');
    expect(copies()).toHaveLength(0);
    expect(container.textContent).toContain(updates[0]!.body);
    render(root, [{ ...run, replyMessageId: answer.id }, ...updates, answer]);
    expect(copies()).toHaveLength(1);
    expect(container.textContent).not.toContain(updates[0]!.body);
    click(status(container));
    expect(container.textContent).toContain(updates[0]!.body);
    expect(copies()).toHaveLength(1);
    expect(copies()[0]?.closest(".msg--assistant__body")?.textContent).toContain(answer.body);
    click(status(container));
    expect(copies()).toHaveLength(1);
  });

  it("keeps a reader's closed live turn closed when it settles", () => {
    const first = tool();
    const answer = { ...note, id: "final-answer", body: "Final answer." };
    const container = mount([{ ...run, status: "running" }, note, first, answer]);
    const root = roots.at(-1)!;
    click(status(container));
    expect(status(container).getAttribute("aria-expanded")).toBe("false");
    render(root, [run, note, first, answer]);
    expect(status(container).getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).toContain(answer.body);
  });

  it("opens a folded turn for a linked intermediate message", () => {
    const entries = [
      { ...run, replyMessageId: "answer" },
      note,
      tool(),
      ...Array.from({ length: 35 }, (_, i) => ({ ...note, id: `later-${i}`, body: `Later ${i}` })),
      { ...note, id: "answer", body: "Done." },
    ];
    const container = mount(entries);
    expect(container.textContent).not.toContain(note.body);
    act(() =>
      roots.at(-1)!.render(
        <MemoryRouter>
          <AgentTranscript entries={entries} revealMessage={{ id: note.id }} />
        </MemoryRouter>,
      ),
    );
    expect(status(container).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(`[data-message-id="${note.id}"]`)?.textContent).toBe(note.body);
  });

  it("mounts and scrolls to an early linked message in Run details", () => {
    const entries = [
      run,
      note,
      ...Array.from({ length: 35 }, (_, i) => ({ ...note, id: `later-${i}`, body: `Later ${i}` })),
      { ...note, id: "answer", body: "Done." },
    ];
    const container = mount(entries);
    const scroll = vi.fn();
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scroll,
    });
    try {
      act(() =>
        roots.at(-1)!.render(
          <MemoryRouter>
            <ConversationActivity
              anchor={container}
              entries={entries}
              live={false}
              onClose={() => undefined}
              reveal={note.id}
              selection={{ kind: "turn", key: "turn:run:run-a" }}
            />
          </MemoryRouter>,
        ),
      );
      const target = document.querySelector(`[data-message-id="${note.id}"]`);
      expect(target?.textContent).toBe(note.body);
      expect(target?.classList.contains("transcript__found")).toBe(true);
      expect(scroll).toHaveBeenCalledWith({ block: "center" });
      expect(scroll.mock.instances).toContain(target);
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("keeps a manual fold when earlier rows change the start of a selected turn", () => {
    const reply = { ...note, id: "answer", body: "Finished." };
    const settled = { ...run, replyMessageId: reply.id };
    const reveal = { id: note.id };
    const container = mount([]);
    const root = roots.at(-1)!;
    const draw = (entries: TranscriptEntry[]) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <AgentTranscript entries={entries} revealMessage={reveal} />
          </MemoryRouter>,
        ),
      );
    const step = tool();
    draw([settled, step, note, reply]);
    expect(status(container).getAttribute("aria-expanded")).toBe("true");
    click(status(container));
    const joined: MessageEntry = {
      ...note,
      id: "joined",
      messageKind: "input",
      body: "Add this too.",
      author: { kind: "human", principalId: "me", displayName: "Me" },
    };
    draw([settled, joined, step, note, reply]);
    expect(status(container).getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain(note.body);
  });

  it("keeps a selected step visible when the page with its reply arrives", () => {
    const fallback = { ...note, id: "fallback", body: "Fallback last word." };
    const reply = { ...note, id: "named-reply", body: "Named reply." };
    const settled = { ...run, replyMessageId: reply.id };
    const reveal = { id: fallback.id };
    const container = mount([settled, tool(), fallback]);
    const root = roots.at(-1)!;
    const draw = (entries: TranscriptEntry[]) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <AgentTranscript entries={entries} revealMessage={reveal} />
          </MemoryRouter>,
        ),
      );
    const step = tool();
    draw([settled, step, fallback]);
    expect(status(container).getAttribute("aria-expanded")).toBe("false");
    draw([settled, reply, step, fallback]);
    expect(status(container).getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain(fallback.body);
    expect(container.textContent).toContain(reply.body);
  });

  it("does not reapply a visible reveal when the named reply loads later", () => {
    const fallback = { ...note, id: "fallback", body: "Fallback last word." };
    const reply = { ...note, id: "named-reply", body: "Named reply." };
    const settled = { ...run, replyMessageId: reply.id };
    const reveal = { id: fallback.id };
    const container = mount([settled, tool(), fallback]);
    const root = roots.at(-1)!;
    const draw = (entries: TranscriptEntry[]) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <AgentTranscript entries={entries} revealMessage={reveal} />
          </MemoryRouter>,
        ),
      );
    const step = tool();
    draw([settled, step, fallback]);
    expect(status(container).getAttribute("aria-expanded")).toBe("false");
    click(status(container));
    click(status(container));
    draw([settled, reply, step, fallback]);
    expect(status(container).getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain(fallback.body);
    expect(container.textContent).toContain(reply.body);
  });

  it("keeps a result above the latest work without adding a second Copy button", () => {
    const result: MessageEntry = {
      ...note,
      body: "Earlier sources.",
      pages: [
        {
          type: "browser-page",
          sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000802"),
          tabId: BrowserSurfaceIdSchema.parse("tab-1"),
          title: "Sources",
          url: "https://example.com/",
        },
      ],
    };
    const notes = Array.from({ length: 35 }, (_, i) => ({ ...note, id: `step-${i}` }));
    const answer = { ...note, id: "answer", body: "Final report." };
    const container = mount([{ ...run, replyMessageId: answer.id }, result, ...notes, answer]);
    expect(container.textContent).toContain(result.body);
    click(status(container));
    expect(button(container, "Show earlier work")).toBeDefined();
    expect(container.textContent).toContain(result.body);
    expect(container.querySelectorAll('[aria-label="Copy reply"]')).toHaveLength(1);
    expect(
      container.querySelector('[data-message-id="answer"] [aria-label="Copy reply"]'),
    ).not.toBeNull();
  });

  it("windows a long open trace and reveals its earlier rows", () => {
    const notes = Array.from({ length: 32 }, (_, i) => ({
      ...note,
      id: `note-${i}`,
      body: `Trace note ${i}.`,
    }));
    const container = mount([{ ...run, status: "running" }, ...notes]);
    // Thirty items: twenty-nine notes and the thinking tail.
    expect(container.querySelectorAll(".msg--assistant__body")).toHaveLength(29);
    expect(container.textContent).not.toContain("Trace note 2.");
    expect(container.textContent).toContain("Trace note 31.");
    // The control names what it shows, not a count of items a reader never sees.
    click(button(container, "Show earlier work"));
    expect(container.querySelectorAll(".msg--assistant__body")).toHaveLength(32);
    expect(container.textContent).toContain("Trace note 0.");
    expect(button(container, "Show earlier work")).toBeUndefined();
  });

  it("keeps the same status above the reply through writing, waiting, stopping and completion", () => {
    const first = tool();
    const answer = {
      ...note,
      id: "final-answer",
      body: "The answer is arriving.",
      streaming: true,
    };
    const container = mount([{ ...run, status: "running" }, first, note, answer]);
    const root = roots.at(-1)!;
    const statusNode = container.querySelector('[aria-label="Agent status"]');
    const message = container.querySelectorAll(".msg--assistant__body")[1];
    const phases: readonly [RunEntry, string][] = [
      [{ ...run, status: "running" }, "Working ·"],
      // Between attempts it says so; once the next runs, it works and ticks like any other.
      [{ ...run, status: "starting", attempt: 2 }, "Restarting"],
      [{ ...run, status: "running", attempt: 2 }, "Working ·"],
      [{ ...run, status: "waiting" }, "Waiting for you"],
      [{ ...run, status: "running", stopping: true }, "Stopping"],
      [{ ...run, replyMessageId: answer.id }, "Worked"],
    ];
    for (const [phase, label] of phases) {
      render(root, [phase, first, note, { ...answer, streaming: phase.status !== "completed" }]);
      expect(container.querySelector(`[data-message-id="${answer.id}"]`)).toBe(message);
      expect(container.querySelector(".turn__content")?.firstElementChild).toBe(statusNode);
      expect(container.querySelector(".msg--assistant__author, .chat-orb")).toBeNull();
      expect(status(container).textContent).toContain(label);
    }
  });

  // The clock is written into its own text each second: the transcript around it never redraws.
  it("ticks its working clock each second without drawing the transcript again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-08-16T10:00:13.000Z"));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    let commits = 0;
    const draw = (entries: TranscriptEntry[]) =>
      act(() =>
        root.render(
          <Profiler id="transcript" onRender={() => (commits += 1)}>
            <MemoryRouter>
              <AgentTranscript entries={entries} />
            </MemoryRouter>
          </Profiler>,
        ),
      );
    const running = tool({ completedAt: null, state: "running" });
    draw([{ ...run, status: "running" }, running]);
    // Counted from the Run's start, which opens the stretch.
    const label = container.querySelector(".work__label")!;
    expect(label.textContent).toBe("Working · 13s");
    // The line is in the transcript's live region: the ticking words are hidden from a screen
    // reader, which hears "Working" once.
    expect(label.getAttribute("aria-hidden")).toBe("true");
    const spoken = status(container).querySelector(".visually-hidden");
    expect(spoken?.textContent).toBe("Working");
    const drawn = commits;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(label.textContent).toBe("Working · 16s");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(label.textContent).toBe("Working · 1m 16s");
    expect(status(container).querySelector(".visually-hidden")).toBe(spoken);
    expect(spoken?.textContent).toBe("Working");
    expect(commits).toBe(drawn);
    draw([run, { ...running, completedAt: "2026-08-16T10:00:04.000Z", state: "done" }]);
    expect(container.querySelector(".work__label")?.textContent).toBe("Worked for 3s");
  });

  // A search hit or a link to a step inside a group opens that group, and only that one.
  it("opens the group that holds a revealed step", () => {
    const first = tool({ callId: "call-a", id: "tool:run-a:call-a" });
    const target = tool({ callId: "call-b", id: "tool:run-a:call-b" });
    const later = [
      tool({ callId: "call-c", id: "tool:run-a:call-c" }),
      tool({ callId: "call-d", id: "tool:run-a:call-d" }),
    ];
    const entries: TranscriptEntry[] = [
      { ...run, status: "running" },
      first,
      target,
      note,
      ...later,
      { ...note, id: "message-last", body: "Still at it." },
    ];
    const container = mount(entries);
    expect(container.querySelectorAll(".trace-group")).toHaveLength(2);
    expect(container.querySelector(".trace-list")).toBeNull();
    act(() =>
      roots.at(-1)!.render(
        <MemoryRouter>
          <AgentTranscript entries={entries} revealMessage={{ id: target.id }} />
        </MemoryRouter>,
      ),
    );
    const [held, other] = container.querySelectorAll(".trace-group");
    expect(held?.querySelector(".trace-line__head")?.getAttribute("aria-expanded")).toBe("true");
    expect(held?.querySelectorAll(".trace-list .trace-line")).toHaveLength(2);
    expect(other?.querySelector(".trace-list")).toBeNull();
  });

  // A step that never came back says so, quietly and not as a failure; a call still running that
  // is not the live row's (one of parallel calls) shimmers as the live row does.
  it("says a stopped step stopped, and shimmers each step still running", () => {
    const settled = mount([
      run,
      tool({ completedAt: "2026-08-16T10:00:04.000Z", state: "stopped" }),
      { ...note, id: "message-after", body: "It did not come back." },
    ]);
    click(status(settled));
    const stopped = settled.querySelector(".trace-line__stopped");
    expect(stopped?.textContent).toBe("stopped");
    expect(stopped?.closest(".trace-line")?.querySelector(".trace-line__failed")).toBeNull();
    expect(settled.querySelector(".trace-line--failed")).toBeNull();

    const live = mount([
      { ...run, status: "running" },
      tool({ callId: "call-done", id: "tool:run-a:call-done" }),
      tool({ callId: "call-a", completedAt: null, id: "tool:run-a:call-a", state: "running" }),
      tool({ callId: "call-b", completedAt: null, id: "tool:run-a:call-b", state: "running" }),
    ]);
    click(live.querySelector(".trace-live"));
    const rows = [...live.querySelectorAll(".trace-list .trace-line__label")];
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.classList.contains("trace-line__label--live"))).toEqual([
      false,
      true,
      true,
    ]);
    expect(live.querySelector(".trace-line__stopped")).toBeNull();
  });

  // Opening the live row keeps the reader on the same button.
  it("keeps keyboard focus on the live row as it opens and closes", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const first = tool({ callId: "call-a", id: "tool:run-a:call-a" });
    const running = tool({
      callId: "call-b",
      completedAt: null,
      id: "tool:run-a:call-b",
      state: "running",
    });
    render(root, [{ ...run, status: "running" }, first, running]);
    const live = container.querySelector<HTMLButtonElement>(".trace-live")!;
    act(() => live.focus());
    click(live);
    expect(document.activeElement).toBe(live);
    expect(live.getAttribute("aria-expanded")).toBe("true");
    click(live);
    expect(document.activeElement).toBe(live);
    expect(live.classList.contains("trace-live")).toBe(true);
  });

  it("ends a turn that only answered at its answer", () => {
    const answer = { ...note, id: "final-answer", body: "Here is the answer." };
    const container = mount([{ ...run, replyMessageId: answer.id }, answer]);
    expect(container.textContent).toContain(answer.body);
    expect(container.querySelector('[aria-label="Agent status"]')).toBeNull();
  });
});

describe("a Computer use row", () => {
  const slack = (state: "running" | "settled"): TranscriptEntry[] => [
    { ...run, status: state === "running" ? "running" : "completed" },
    ...mockComputerUseTurn({ agent: note.author, runId: "run-a", state }),
  ];

  // Computer use steps are rows like any other: the stretch is one group that names the app and
  // the Mac, and each step says where it happened.
  it("reads as one Slack stretch that opens to its steps", () => {
    const container = mount(slack("settled"));
    expect(status(container).textContent).toBe("Worked for 1m 27s");
    click(status(container));
    const group = container.querySelector<HTMLButtonElement>(".trace-group .trace-line__head");
    expect(group?.textContent).toBe(
      "Looked up tools 3 times and used Slack on Alex's MacBook Pro2 failed",
    );
    for (const reference of mockComputerUseToolRefs) {
      expect(container.innerHTML).not.toContain(reference);
    }

    click(group);
    expect(group?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".trace-list .trace-line")).toHaveLength(13);
    const stop = button(container, "Stopped. Another window of this app came to the front.");
    expect(stop?.textContent).toContain("Slack on Alex's MacBook Pro");
    expect(stop?.querySelector(".trace-line__failed")).toBeNull();
    // A step that failed says so on its own row; the group counts it once.
    const broken = button(
      container,
      "Invalid Act arguments at $.actions[0]: must match exactly one allowed schema",
    );
    expect(broken?.querySelector(".trace-line__failed")?.textContent).toBe("failed");
    expect(button(container, 'Clicked "Opensteer 2", then waited 2000 ms')).toBeDefined();

    click(stop);
    const detail = stop?.closest(".trace-line")?.querySelector(".trace-detail");
    const observation = button(detail as HTMLElement, "Output");
    const input = button(detail as HTMLElement, "Input");
    expect(observation?.getAttribute("aria-expanded")).toBe("false");
    expect(input?.getAttribute("aria-expanded")).toBe("false");
    expect(detail?.querySelector("pre")).toBeNull();
    click(observation);
    expect(detail?.querySelector("pre")?.textContent).toMatch(
      /^Observation 612db06195afcd8b[\s\S]*Nothing was done\. Act on this fresh observation\.$/u,
    );
    // A failure that never reached the app says why in prose, as its row's label.
    click(broken);
    expect(broken?.querySelector(".trace-line__label")?.textContent).toBe(
      "Invalid Act arguments at $.actions[0]: must match exactly one allowed schema",
    );
  });

  it("updates the live row in place while it runs", () => {
    const container = mount(slack("running"));
    expect(container.querySelector(".work__label")?.textContent).toMatch(/^Working · /u);
    const live = container.querySelector<HTMLButtonElement>(".trace-live");
    expect(live?.querySelector(".trace-line__label--live")?.textContent).toBe("Clicking in Slack");
    expect(live?.querySelector(".trace-line__detail")?.textContent).toBe("on Alex's MacBook Pro");
    click(live);
    const steps = [...container.querySelectorAll(".trace-list .trace-line__label")];
    expect(steps.at(-1)?.textContent).toBe("Clicking in Slack");
    expect(steps.at(-2)?.textContent).toBe('Clicked "Opensteer", then waited 500 ms');
  });

  it("keeps installed-app output closed until asked for", () => {
    const container = mount(slack("settled"));
    click(status(container));
    click(container.querySelector(".trace-group .trace-line__head"));
    const [, , found] = container.querySelectorAll(".trace-list .trace-line__head");
    expect(found?.textContent).toContain('Listed installed apps for "Slack"');
    click(found);
    const detail = found?.closest(".trace-line")?.querySelector(".trace-detail");
    const output = button(detail as HTMLElement, "Output");
    expect(output?.getAttribute("aria-expanded")).toBe("false");
    expect(detail?.querySelector("pre")).toBeNull();
    expect(container.innerHTML).not.toMatch(/igr_|itl_/u);
    click(output);
    expect(detail?.querySelector("pre")?.textContent).toContain(
      '"bundleId":"com.tinyspeck.slackmacgap"',
    );
  });
});

it("opens the exact phone from its conversation chip and keeps Stop and the steps on the activity line", () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const machine = client.getSnapshot().machines.find((machine) => machine.device?.form === "phone");
  const session = machine?.computerUse?.sessions[0];
  if (!machine || !session) throw new Error("Expected phone session");
  const entries: TranscriptEntry[] = [
    {
      createdAt: session.openedAt,
      error: null,
      id: `run:${session.runId}`,
      kind: "run",
      replyMessageId: null,
      runId: session.runId,
      status: "running",
    },
    tool({
      runId: session.runId,
      state: "running",
      completedAt: null,
      arguments: { arguments: { actions: [{ type: "tap" }] } },
      integration: {
        account: "This phone",
        computerApp: null,
        phone: { computer: machine.name, runnerId: DeviceIdSchema.parse(machine.id) },
        effect: "write",
        integration: "Android phone",
        operation: { name: "act", title: "Act" },
      },
    }),
  ];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <MemoryRouter>
        <TestWorkspace>
          <AgentTranscript
            entries={entries}
            computers={{
              hostClient: client,
              machines: [machine],
            }}
          />
        </TestWorkspace>
      </MemoryRouter>,
    ),
  );
  expect(
    container.querySelector(`button[aria-label="Stop using phone, ${machine.name}"]`)?.textContent,
  ).toBe("Stop using phone");
  expect(container.querySelector('[aria-label^="Watch "]')).toBeNull();
  // The live trace starts open; its disclosure stays beside Stop on the phone.
  const steps = container.querySelector<HTMLButtonElement>("button.computer-now__where");
  expect(steps?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector(".trace-live")).not.toBeNull();
  click(steps);
  expect(steps?.getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector(".trace-live, .trace-line")).toBeNull();
  expect(container.querySelector(".reply-places")).toBeNull();
  act(() =>
    root.render(
      <MemoryRouter>
        <TestWorkspace>
          <AgentTranscript
            entries={entries.map((entry) =>
              entry.kind === "run" ? { ...entry, status: "completed" } : entry,
            )}
            computers={{ hostClient: client, machines: [machine] }}
            browserSessions={{
              tabs: tabStoreFixture([
                tabFixture({
                  tabId: TabIdSchema.parse("phone-tab"),
                  kind: "phone",
                  computer: { computerId: DeviceIdSchema.parse(machine.id), name: machine.name },
                }),
              ]),
              browserProfiles: [],
            }}
          />
        </TestWorkspace>
      </MemoryRouter>,
    ),
  );
  const chip = container.querySelector<HTMLAnchorElement>(`a[aria-label="Open ${machine.name}"]`);
  expect(chip).not.toBeNull();
  // The chip opens the phone's one tab.
  expect(new URL(chip!.href).searchParams.get("tab")).toBe("phone-tab");
  click(chip);
});

describe("task mark bylines", () => {
  it("shows only another agent's identity, including on direct messages", () => {
    const threadId = createId("thread");
    const author = {
      kind: "agent" as const,
      displayName: "Architecture",
      threadId,
      runId: createId("run"),
    };
    const container = mount([]);
    const root = roots.at(-1)!;
    const draw = (message: MessageEntry) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <AgentTranscript
              threadId={threadId}
              entries={[{ ...run, status: "running" }, message]}
            />
          </MemoryRouter>,
        ),
      );
    for (const delivery of [{ direct: true }, {}] as const) {
      for (const current of [note.author, author]) {
        draw({ ...note, author: current, ...delivery });
        expect(container.querySelector(".msg--assistant__author, .chat-orb")).toBeNull();
        expect(container.textContent).not.toContain("Opensteer");
      }
      draw({ ...note, author: { ...author, threadId: createId("thread") }, ...delivery });
      expect(container.querySelectorAll(".msg--assistant__author")).toHaveLength(1);
      expect(container.querySelector(".msg--assistant__author")?.textContent).toBe("Architecture");
      if (!("direct" in delivery))
        expect(container.querySelector(".turn__speaker .work__head")).toBe(status(container));
    }
  });
  it("resolves a live ordinary task and falls back for an unknown author", async () => {
    const mock = new MockHostClient();
    try {
      await mock.load();
      const snapshot = mock.getSnapshot();
      const thread = snapshot.threads.find((thread) => thread.icon === "plane")!;
      const author = {
        kind: "agent" as const,
        displayName: thread.title,
        runId: createId("run"),
        threadId: ThreadIdSchema.parse(thread.id),
      };
      const entry: MessageEntry = { ...note, author, body: "Here is the result." };
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      const draw = async (message: MessageEntry) =>
        act(async () =>
          root.render(
            <MemoryRouter>
              <AgentTranscript entries={[message]} attachmentReader={mock} />
            </MemoryRouter>,
          ),
        );
      await draw(entry);
      expect(
        container.querySelector(".msg--assistant__author .task-mark")?.getAttribute("data-icon"),
      ).toBe("plane");
      await act(async () => {
        await mock.dispatch({
          type: "thread.icon.set",
          threadId: thread.id,
          icon: "hotel",
          idempotencyKey: "byline-icon",
        });
      });
      expect(
        container.querySelector(".msg--assistant__author .task-mark")?.getAttribute("data-icon"),
      ).toBe("hotel");
      await draw({ ...entry, author: { ...author, threadId: createId("thread") } });
      expect(
        container.querySelector(".msg--assistant__author .task-mark")?.getAttribute("data-icon"),
      ).toBe(defaultTaskSymbol);
      expect(container.querySelector(".msg--assistant__author .task-mark svg")).not.toBeNull();
    } finally {
      mock.dispose();
    }
  });
});

it("keeps a silent automatic turn through pending Stop and its kept window", async () => {
  vi.useFakeTimers();
  const client = new MockHostClient({ latencyMs: 0 });
  const machine = client.getSnapshot().machines.find((m) => m.device?.form === "phone")!;
  const session = machine.computerUse!.sessions[0]!;
  const entry: RunEntry = {
    ...run,
    id: `run:${session.runId}`,
    runId: session.runId,
    status: "running",
    startedBy: { kind: "platform", cause: "assignment-result" },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const draw = (stopping: boolean) =>
    act(() =>
      root.render(
        <MemoryRouter>
          <TestWorkspace>
            <AgentTranscript
              conversation
              entries={[{ ...entry, stopping }]}
              computers={{ hostClient: client, machines: [] }}
            />
          </TestWorkspace>
        </MemoryRouter>,
      ),
    );
  draw(false);
  act(() =>
    computerUseStops(client).stop({
      machineName: machine.name,
      sessionId: session.sessionId,
      runId: session.runId,
    }),
  );
  draw(true);
  expect(container.textContent).toContain("Stopping");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(container.textContent).toContain("Stopped using");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3100);
  });
  expect(container.textContent).not.toContain("Stopped using");
}, 10000);

describe("page rail", () => {
  function fixture() {
    const client = new MockHostClient({ latencyMs: 0 });
    const page = tabFixture({
      tabId: TabIdSchema.parse("page-1"),
      title: "Recorded page",
      url: "https://recorded.example/",
      usedBy: [{ taskId: ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001") }],
    });
    const source = { tabs: tabStoreFixture([page]), browserProfiles: [] };
    const closed = { tabs: tabStoreFixture([]), browserProfiles: [] };
    const browserUses = [
      {
        sessionId: "bsn_00000000-0000-4000-8000-000000000001",
        runId: run.runId!,
        tabId: page.tabId,
        threadId: "thread-1",
        firstUsedAt: run.createdAt,
        lastUsedAt: run.createdAt,
      },
    ];
    const stop: PlaceEntry = {
      kind: "place",
      id: "first-stop",
      createdAt: run.createdAt,
      runId: run.runId!,
      tabId: page.tabId,
      title: "Recorded page",
      site: "https://recorded.example",
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const show = vi.fn();
    const draw = (
      entries: TranscriptEntry[],
      sessions: TranscriptTabSource = source,
      conversation = false,
      uses = browserUses,
    ) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <TestWorkspace onShow={show}>
              <AgentTranscript
                entries={entries}
                browserSessions={sessions}
                browserUses={uses}
                conversation={conversation}
                threadId="thr_00000000-0000-4000-8000-000000000001"
              />
            </TestWorkspace>
          </MemoryRouter>,
        ),
      );
    return { client, container, show, draw, stop, source, closed };
  }
  it("opens the exact recorded stop, preserves modifier clicks and makes ended stops non-links", async () => {
    const f = fixture();
    try {
      f.draw([{ ...run, status: "running" }, f.stop]);
      // The stop is a row of the stretch under way, listed once the live row is opened.
      click(f.container.querySelector(".trace-live"));
      const link = f.container.querySelector<HTMLAnchorElement>("a.trace-line__head")!;
      expect(link.textContent).toContain("Recorded page");
      expect(link.textContent).toContain("recorded.example");
      for (const modifier of ["metaKey", "ctrlKey", "shiftKey"]) {
        const event = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          [modifier]: true,
        });
        await act(() => link.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(false);
      }
      expect(f.show).not.toHaveBeenCalled();
      click(link);
      expect(f.show).toHaveBeenCalledExactlyOnceWith(
        { kind: "tab", tabId: f.stop.tabId },
        { byPerson: true },
      );
      f.draw([{ ...run, status: "running" }, f.stop], f.closed);
      expect(f.container.querySelector("a.trace-line__head")).toBeNull();
      expect(f.container.querySelector('.trace-line--ended [role="img"]')).not.toBeNull();
    } finally {
      f.client.dispose();
    }
  });
  it("renders app and phone place entries in the trace and keeps their chips at Run end without usage reads", () => {
    const f = fixture();
    try {
      const windowTab = tabFixture({
        tabId: TabIdSchema.parse("window-1"),
        kind: "window",
        title: "Notes",
      });
      const phoneTab = tabFixture({
        tabId: TabIdSchema.parse("phone-1"),
        kind: "phone",
        title: "Pixel 7",
      });
      const native = { tabs: tabStoreFixture([windowTab, phoneTab]), browserProfiles: [] };
      const app: PlaceEntry = {
        ...f.stop,
        id: "native-app",
        title: "Notes",
        site: null,
        tabId: windowTab.tabId,
      };
      const phone: PlaceEntry = {
        ...f.stop,
        id: "native-phone",
        title: "Pixel 7",
        site: null,
        tabId: phoneTab.tabId,
      };
      f.draw([{ ...run, status: "running" }, app, phone], native, false, []);
      click(f.container.querySelector(".trace-live"));
      const stops = f.container.querySelectorAll(".trace-list .trace-line");
      expect(stops).toHaveLength(2);
      expect(stops[0]!.textContent).toContain("Notes");
      expect(stops[1]!.textContent).toContain("Pixel 7");
      f.draw([run, app, phone], native, false, []);
      expect(f.container.querySelector(".reply-places__words")?.textContent).toBe("1 app, 1 phone");
    } finally {
      f.client.dispose();
    }
  });
  // In progress is said once, by the live row: no stop in the trace pulses.
  it("marks no stop as live, and folds historical stops into their stretch", () => {
    const f = fixture();
    try {
      const newer = { ...f.stop, id: "newest" };
      f.draw([{ ...run, status: "running" }, f.stop, newer]);
      click(f.container.querySelector(".trace-live"));
      expect(f.container.querySelectorAll(".trace-list .trace-line")).toHaveLength(2);
      expect(f.container.querySelector(".live-dot")).toBeNull();
      f.draw([run, f.stop, newer]);
      expect(f.container.querySelector(".trace-line")).toBeNull();
      click(status(f.container));
      // Settled, the stretch reads as one group that names the site, its tab's mark beside it.
      const group = f.container.querySelector(".trace-group .trace-line__head");
      expect(group?.textContent).toBe("Used recorded.example");
      expect(group?.querySelectorAll(".trace-line__marks > *")).toHaveLength(1);
      expect(f.container.querySelectorAll(".trace-list .trace-line")).toHaveLength(2);
      expect(f.container.querySelector(".live-dot")).toBeNull();
    } finally {
      f.client.dispose();
    }
  });
  it.each(["interrupted", "failed"] as const)(
    "keeps a %s reply's pages below its outcome",
    (status) => {
      const f = fixture();
      try {
        f.draw([
          {
            ...run,
            status,
            error:
              status === "failed"
                ? { code: "test", message: "Browser task failed", retryable: false }
                : null,
          },
          note,
        ]);
        const outcome = f.container.querySelector(
          status === "failed" ? ".turn-notice--failed" : ".turn-notice",
        )!;
        expect(outcome).not.toBeNull();
        expect(outcome.nextElementSibling?.classList.contains("surface-chips")).toBe(true);
        expect(f.container.querySelector(".viewfinder")).toBeNull();
      } finally {
        f.client.dispose();
      }
    },
  );
  it.each([false, true])("shows page chips only once settled (Chat: %s)", (conversation) => {
    const f = fixture();
    try {
      f.draw([{ ...run, status: "running" }, note], f.source, conversation);
      expect(f.container.querySelector(".reply-places")).toBeNull();
      f.draw([{ ...run, replyMessageId: note.id }, note], f.source, conversation);
      expect(f.container.querySelector(".reply-places")).not.toBeNull();
    } finally {
      f.client.dispose();
    }
  });
});

describe("the usage limit a Thread waits on", () => {
  const model: UsageLimitRecoveryModel = {
    runId: "run-a",
    driverKind: "codex",
    chatGptKind: "personal",
    title: "ChatGPT usage limit reached",
    timing: "Resets Dec 21, 5:28 PM",
    detail: null,
    resetAt: "2026-12-21T22:28:00.000Z",
    resetPassed: false,
    canSchedule: true,
    scheduled: false,
    resuming: false,
    resumeActionLabel: "Resume at reset",
    holdsMessages: true,
  };
  const limited: RunEntry = {
    ...run,
    status: "failed",
    error: { code: "harness_usage_limit", message: "Limit reached.", retryable: true },
  };
  const setThreadLimitRecovery = vi.fn(async () => ({}));
  const signIn = vi.fn();
  const switchAccount = { title: "Codex 2", disabled: false, run: vi.fn(async () => true) };
  function draw(limit: Partial<ActiveUsageLimit> = {}, conversation = false) {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() =>
      root.render(
        <MemoryRouter>
          <ActiveUsageLimitContext
            value={{ canRespond: true, model, signIn, switchAccount, ...limit }}
          >
            <AgentTranscript
              attachmentReader={{ setThreadLimitRecovery } as unknown as HostClient}
              conversation={conversation}
              entries={[limited]}
              threadId="thread-1"
            />
          </ActiveUsageLimitContext>
        </MemoryRouter>,
      ),
    );
    return container;
  }
  const offered = (container: HTMLElement) =>
    [...container.querySelectorAll(".turn-notice__actions > *")].map((item) => [
      item.textContent,
      item.classList.contains("btn--ghost") ? "quiet" : "plate",
    ]);
  const press = (container: HTMLElement, label: string) =>
    act(async () => button(container, label)!.click());

  it.each([false, true])(
    "says it in the turn it stopped (conversation: %s)",
    async (conversation) => {
      setThreadLimitRecovery.mockClear();
      const container = draw({}, conversation);
      const notice = container.querySelector(".turn-notice")!;
      expect(notice.classList.contains("turn-notice--failed")).toBe(false);
      expect(notice.querySelector(".turn-notice__title")?.textContent).toBe(
        "ChatGPT usage limit reached · Resets Dec 21, 5:28 PM",
      );
      expect(notice.querySelector(".turn-notice__icon .provider-logo")).not.toBeNull();
      expect(offered(container)).toEqual([
        ["Resume at reset", "plate"],
        ["Manage usage", "quiet"],
        ["Switch to Codex 2", "quiet"],
      ]);
      expect(notice.querySelector("a")?.getAttribute("href")).toBe(CHATGPT_USAGE_URL);
      expect(container.textContent).not.toContain("sending again may work");

      await press(container, "Resume at reset");
      expect(setThreadLimitRecovery).toHaveBeenCalledWith({
        threadId: "thread-1",
        runId: "run-a",
        resetAt: model.resetAt,
        autoResume: true,
      });
      await press(container, "Switch to Codex 2");
      expect(switchAccount.run).toHaveBeenCalled();
    },
  );

  it("can be called off while it waits, and offers nothing once it goes on", () => {
    const scheduled = { ...model, scheduled: true, resumeActionLabel: "Cancel auto-resume" };
    expect(offered(draw({ model: scheduled, switchAccount: null }))).toEqual([
      ["Cancel auto-resume", "quiet"],
      ["Manage usage", "quiet"],
    ]);
    const resuming = { ...scheduled, timing: "Resuming…", resuming: true, resumeActionLabel: null };
    const container = draw({ model: resuming });
    expect(container.querySelector(".turn-notice__title")?.textContent).toBe(
      "ChatGPT usage limit reached · Resuming…",
    );
    expect(container.querySelector(".turn-notice__actions")).toBeNull();
  });

  it("opens the sign-in to one's own AI when the free model is used up", async () => {
    const container = draw({
      model: {
        ...model,
        chatGptKind: null,
        detail: "Sign in to your own AI to go on.",
        driverKind: null,
        needsOwnAi: true,
        resumeActionLabel: null,
        timing: null,
      },
      switchAccount: null,
    });
    expect(offered(container)).toEqual([["Sign in to your AI", "plate"]]);
    await press(container, "Sign in to your AI");
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("copies a workspace's request, says so, and says under the actions what failed", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const container = draw({
      model: {
        ...model,
        chatGptKind: "workspace",
        detail: "Ask your workspace admin.",
        timing: null,
        resetAt: null,
        canSchedule: false,
        resumeActionLabel: null,
      },
      switchAccount: null,
    });
    expect(offered(container)).toEqual([["Copy request for admin", "plate"]]);
    expect(container.querySelector(".turn-notice__message")?.textContent).toBe(
      "Ask your workspace admin.",
    );
    await press(container, "Copy request for admin");
    expect(writeText).toHaveBeenCalledWith(CHATGPT_WORKSPACE_ADMIN_REQUEST);
    expect(container.querySelector(".turn-notice__message")?.textContent).toBe(
      "Request copied. Send it to your workspace admin.",
    );
    expect(offered(container)).toEqual([["Copy again", "quiet"]]);
    writeText.mockRestore();

    setThreadLimitRecovery.mockRejectedValueOnce(new Error("offline"));
    const failing = draw();
    await press(failing, "Resume at reset");
    expect(failing.querySelector(".inline-failure")?.textContent).toMatch(/Couldn.t/u);
  });

  it("leaves only what needs no Host to a reader who can't answer", () => {
    expect(offered(draw({ canRespond: false }))).toEqual([["Manage usage", "quiet"]]);
  });
});

it("reports its rows as drawn, so a reading position is measured on the rows on screen", () => {
  const asked = {
    author: { displayName: "Me", kind: "human", userId: "me" },
    body: "Map the subreddits",
    createdAt: "2026-08-16T10:00:00.000Z",
    id: "message-asked",
    kind: "message",
    messageKind: "input",
    runId: "run-a",
  } as MessageEntry;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const rowItems = {
    current: new Map<string, string | undefined>() as ReadonlyMap<string, string | undefined>,
  };
  for (const conversation of [false, true]) {
    act(() =>
      root.render(
        <MemoryRouter>
          <AgentTranscript
            conversation={conversation}
            entries={[asked, { ...run, replyMessageId: note.id }, note]}
            rowItemsRef={rowItems}
          />
        </MemoryRouter>,
      ),
    );
    const drawn = [...container.querySelectorAll<HTMLElement>("[data-transcript-row]")].map(
      (row) => row.dataset.transcriptRow,
    );
    // A conversation draws the reply that answers a message under a key of its own.
    expect([...rowItems.current.keys()]).toEqual(drawn);
    expect(rowItems.current.get(drawn[0]!)).toBe(asked.id);
    expect(rowItems.current.get(drawn.at(-1)!)).toEqual(expect.any(String));
  }
  expect([...rowItems.current.keys()].some((key) => key.startsWith("turn:after:"))).toBe(true);
});

it("draws nothing for a silent automatic turn, and its source and failure when it fails", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <MemoryRouter>
        <AgentTranscript
          conversation
          entries={[
            {
              ...run,
              status: "completed",
              replyMessageId: null,
              startedBy: { kind: "platform", cause: "automatic" },
              startedAt: run.createdAt,
              endedAt: "2026-08-16T10:02:00.000Z",
            },
          ]}
        />
      </MemoryRouter>,
    ),
  );
  expect(container.textContent).toBe("");
  act(() =>
    root.render(
      <MemoryRouter>
        <AgentTranscript
          conversation
          entries={[
            {
              ...run,
              status: "failed",
              error: { code: "failed", message: "Could not relay", retryable: false },
              replyMessageId: null,
              startedBy: { kind: "platform", cause: "automatic" },
            },
          ]}
        />
      </MemoryRouter>,
    ),
  );
  expect(container.textContent).toContain("Could not relay");
  expect(container.querySelector(".turn-source")).not.toBeNull();
});

it("loads output only on expansion, retries a failure, and reuses it when reopened", async () => {
  const seed = new MockHostClient({ latencyMs: 0, places: "absent" });
  const host = new MockPersonalHost(seed);
  const threadId = seed
    .getSnapshot()
    .threads.find(({ title }) => title === "Subagents everywhere")!.id;
  const thread = seed.scopedDetail(threadId)!.thread;
  const revision = String(seed.getSnapshot().revision);
  const item = TranscriptItemSchema.parse({
    id: "tool:check",
    kind: "tool",
    toolCallId: "check",
    step: { kind: "command", effect: "write" } as const,
    tool: { name: "shell", namespace: "codex" },
    view: { status: "done", truncated: true },
    runId: createId("run"),
    attemptId: createId("runAttempt"),
    nodeId: null,
    position: "1",
    revision,
    createdAt: "2026-08-16T10:00:01.000Z",
    isTurnStart: false,
  });
  vi.spyOn(seed, "scopedDetail").mockReturnValue(
    PersonalDetailSnapshotSchema.parse({
      thread,
      items: [item],
      activeItems: [],
      pendingRequests: [],
      nextBefore: null,
    }),
  );
  const read = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json(
        {
          ok: false,
          error: { code: "internal", message: "The item could not be read", retryable: false },
        },
        { status: 500 },
      ),
    )
    .mockImplementation(async () =>
      Response.json({
        ok: true,
        data: {
          item,
          threadId,
          nodeId: null,
          truncated: false,
          body: {
            kind: "tool",
            arguments: { command: "pnpm test" },
            output: { text: "whole lazy output" },
          },
        },
      }),
    );
  const client = new HttpHostClient({
    baseUrl: "http://fixture",
    webSocketFactory: host.connect,
    fetch: (input, options) =>
      new URL(String(input)).pathname.endsWith("/transcript.item.get")
        ? read(input, options)
        : host.fetch(input, options),
  });
  try {
    client.activateThread(threadId);
    await client.load();
    const entry = await vi.waitFor(() => {
      const held = client
        .getThreadTranscript(threadId)
        ?.getSnapshot()
        .entries.find(({ id }) => id === item.id);
      if (held?.kind !== "tool") throw new Error("Missing scoped tool card");
      return held;
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <MemoryRouter>
          <AgentTranscript entries={[entry]} attachmentReader={client} threadId={threadId} />
        </MemoryRouter>,
      ),
    );
    expect(read).not.toHaveBeenCalled();
    click(status(container));
    expect(read).not.toHaveBeenCalled();
    await act(async () => click(container.querySelector(".trace-line__head")));
    expect(read).toHaveBeenCalledTimes(1);
    const route = new URL(String(read.mock.calls[0]?.[0]));
    expect(JSON.parse(route.searchParams.get("input")!)).toMatchObject({
      threadId,
      itemId: item.id,
    });
    expect(container.textContent).toContain("Couldn't load this output.");
    await act(async () => click(button(container, "Try again")));
    expect(container.textContent).toContain("whole lazy output");
    click(container.querySelector(".trace-line__head"));
    await act(async () => click(container.querySelector(".trace-line__head")));
    expect(container.textContent).toContain("whole lazy output");
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    client.dispose();
    host.dispose();
  }
});

it("keeps an edited message's history a click away after a Run took it", async () => {
  const listMessageRevisions = vi.fn(async () => ({
    hasMore: false,
    revisions: [
      {
        author: { displayName: "Me", kind: "human" as const, userId: "me" },
        content: [{ text: "Check the integration shard", type: "text" as const }],
        createdAt: "2026-08-16T10:00:01.000Z",
        deviceLabel: "Chrome on Mac",
        revision: 1,
      },
      {
        author: { displayName: "Me", kind: "human" as const, userId: "me" },
        content: [{ text: "Check the shard", type: "text" as const }],
        createdAt: "2026-08-16T10:00:00.000Z",
        deviceLabel: null,
        revision: 0,
      },
    ],
  }));
  const client = { listMessageRevisions } as unknown as MockHostClient;
  const edit = { editedAt: "2026-08-16T10:00:01.000Z", revision: 1 };
  const own = {
    author: { displayName: "Me", kind: "human", userId: "me" },
    body: "Check the integration shard",
    createdAt: "2026-08-16T10:00:00.000Z",
    edit,
    id: "message-own",
    kind: "message",
    messageKind: "input",
    runId: "run-a",
  } as MessageEntry;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <AgentTranscript
          attachmentReader={client}
          entries={[own]}
          threadId="thread-1"
          viewerUserId="me"
        />
      </MemoryRouter>,
    ),
  );
  const marks = [...container.querySelectorAll<HTMLButtonElement>(".waiting__edited")];
  expect(marks.map((mark) => mark.textContent)).toEqual(["Edited"]);
  await act(async () => click(marks[0]));
  expect(listMessageRevisions).toHaveBeenCalledWith("thread-1", "message-own", undefined);
  expect(document.body.textContent).toContain("Check the shard");
});

describe("a message's pages", () => {
  // Failure mode: the screen works out which tabs a transcript names from the rows it was given,
  // so a page only the opened message names, past those its preview carries, keeps the title and
  // the link it had when the message was opened.
  it("follow their tabs, the pages an opened message adds to its preview too", async () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      await mock.load();
      const threadId = "thr_00000000-0000-4000-8000-000000000005";
      mock.activateThread(threadId);
      const viewer = createId("user");
      const pages = [
        "mock-tab-0-0",
        "mock-tab-4-0",
        "mock-tab-8-0",
        "mock-tab-11-0",
        "mock-tab-3-0",
      ].map((tabId, index): BrowserPageContentPart => ({
        type: "browser-page",
        sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000802"),
        tabId: BrowserSurfaceIdSchema.parse(tabId),
        title: `Page ${index}`,
        url: `https://pages.example/${index}`,
      }));
      const author = {
        displayName: "Me",
        kind: "human",
        principalId: viewer,
        userId: viewer,
      } as const;
      // The row carries the preview: its words and the first page alone.
      const preview: MessageEntry = {
        ...note,
        author,
        body: "Everything I read about it",
        id: "message-pages",
        itemId: "message-pages",
        messageKind: "input",
        pages: pages.slice(0, 1),
        previewTruncated: true,
        runId: null,
      };
      const read = vi.spyOn(mock, "readTranscriptItem").mockResolvedValue({
        body: {
          kind: "message",
          message: {
            author,
            content: [{ type: "text", text: preview.body }, ...pages],
            createdAt: preview.createdAt,
            id: preview.id,
            kind: "input",
            runId: null,
            sequence: "1",
            threadId,
          },
        },
      } as unknown as Awaited<ReturnType<MockHostClient["readTranscriptItem"]>>);
      const { tabs, browserProfiles } = mock.getSnapshot();
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      await act(async () =>
        root.render(
          <MemoryRouter>
            <TestWorkspace>
              <AgentTranscript
                attachmentReader={mock}
                browserSessions={{ tabs, browserProfiles }}
                entries={[preview]}
                threadId={threadId}
                viewerUserId={viewer}
              />
            </TestWorkspace>
          </MemoryRouter>,
        ),
      );
      const chips = () => [...container.querySelectorAll(".msg--user__pages .surface-chip")];
      const titles = () =>
        chips().map((chip) => chip.querySelector(".surface-chip__title")?.textContent);
      expect(titles()).toEqual(["Your reading list"]);
      await act(async () =>
        container.querySelector<HTMLButtonElement>(".message-fold__toggle")!.click(),
      );
      await vi.waitFor(() => expect(titles()).toHaveLength(5));
      expect(read).toHaveBeenCalledWith(threadId, preview.id, undefined);
      expect(titles()[4]).toBe("Launch brief");
      const retitle = (change: (rows: Tab[]) => Tab[]) =>
        act(() => tabs.replaceRows(change([...tabs.rows.values()]), tabs.complete));
      retitle((rows) =>
        rows.map((tab) =>
          tab.tabId === "mock-tab-3-0" ? { ...tab, title: "Launch brief v2" } : tab,
        ),
      );
      expect(titles()[4]).toBe("Launch brief v2");
      // Closed, it is named as it was sent and opens nothing.
      retitle((rows) => rows.filter((tab) => tab.tabId !== "mock-tab-3-0"));
      expect(titles()[4]).toBe("Page 4");
      expect(chips()[4]?.classList.contains("surface-chip--ended")).toBe(true);
    } finally {
      mock.dispose();
    }
  });
});

describe("a message still on this device", () => {
  it("offers Edit and Don't send for files alone, and Edit takes it back", async () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    const records = new Map<string, string>();
    const outbox = initializeMessageOutbox(mock, {
      storage: createMessageOutboxStorage({
        read: async (key) => records.get(key) ?? null,
        write: async (key, value) => void records.set(key, value),
        remove: async (key) => void records.delete(key),
      }),
      drafts: { restore: async () => "restored" },
    });
    const restoreDraft = vi.spyOn(outbox, "restoreDraft").mockResolvedValue("restored");
    try {
      const viewer = createId("user");
      const entry: MessageEntry = {
        kind: "message",
        id: "files-only",
        clientSendKey: "files-only",
        createdAt: new Date().toISOString(),
        messageKind: "input",
        runId: null,
        policy: "queue",
        body: "",
        attachments: [
          {
            type: "artifact",
            artifactId: createId("attachment"),
            name: "photo.jpg",
            mediaType: "image/jpeg",
            sizeBytes: 10,
          },
        ],
        author: { kind: "human", userId: viewer, principalId: viewer, displayName: "You" },
        localDelivery: { phase: "waiting", attempted: false },
      };
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      await act(async () =>
        root.render(
          <MemoryRouter>
            <AgentTranscript entries={[entry]} attachmentReader={mock} viewerUserId={viewer} />
          </MemoryRouter>,
        ),
      );
      const control = (name: string) =>
        [...container.querySelectorAll("button")].find((item) => item.textContent === name);
      expect(control("Don't send")).toBeDefined();
      await act(async () => control("Edit")!.click());
      expect(restoreDraft).toHaveBeenCalledWith("files-only");
    } finally {
      disposeMessageOutbox(mock);
      mock.dispose();
    }
  });
});

describe("virtual transcript slots", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function openSlots({ strict = false, followTail = false } = {}) {
    const observed: Element[] = [];
    const removed: Element[] = [];
    const watching = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(node: Element) {
          if (!node.classList.contains("transcript__virtual-slot")) return;
          observed.push(node);
          watching.set(node, this.callback);
        }
        unobserve(node: Element) {
          if (!node.classList.contains("transcript__virtual-slot")) return;
          removed.push(node);
          watching.delete(node);
        }
        disconnect() {
          for (const [node, callback] of watching) {
            if (callback === this.callback) watching.delete(node);
          }
        }
      },
    );
    const entries = Array.from({ length: 100 }, (_, index): MessageEntry => ({
      ...note,
      runId: null,
      id: `slot-${index}`,
      createdAt: new Date(Date.UTC(2026, 7, 16, 10, index)).toISOString(),
    }));
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    document.body.append(scroller);
    const root = createRoot(scroller);
    roots.push(root);
    const getScroller = () => scroller;
    const slots = () => [...scroller.querySelectorAll<HTMLElement>(".transcript__virtual-slot")];
    const show = (activity: "idle" | "working", messages = entries) => {
      const transcript = (
        <MemoryRouter>
          <AgentTranscript
            activity={activity}
            conversation
            entries={messages}
            followTail={followTail}
            scroller={getScroller}
          />
        </MemoryRouter>
      );
      return act(async () => {
        root.render(strict ? <StrictMode>{transcript}</StrictMode> : transcript);
        await import("./markdown.js");
      });
    };
    return { entries, observed, removed, root, scroller, show, slots, watching };
  }

  it("changes observation only for slots entering and leaving the window", async () => {
    const { observed, removed, scroller, show, slots, watching } = openSlots();
    await show("idle");
    const before = slots();
    expect(before.length).toBeGreaterThan(1);
    expect(before.every((slot) => watching.has(slot))).toBe(true);
    observed.length = 0;
    removed.length = 0;
    await show("working");
    expect(scroller.querySelector(".typing")).not.toBeNull();
    expect(slots()).toHaveLength(before.length);
    expect(before.every((slot) => slot.isConnected)).toBe(true);
    expect.soft([observed.length, removed.length], `${before.length} retained`).toEqual([0, 0]);

    const focused = before[0]!.querySelector<HTMLElement>("[data-transcript-row]")!;
    focused.tabIndex = -1;
    act(() => focused.focus());
    observed.length = 0;
    removed.length = 0;
    await act(async () => {
      scroller.scrollTop = 3000;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    const after = slots();
    const exits = before.filter((slot) => !after.includes(slot));
    const entries = after.filter((slot) => !before.includes(slot));
    expect(exits.length).toBeGreaterThan(0);
    expect(entries.length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(focused);
    expect(watching.has(before[0]!)).toBe(true);
    expect.soft([observed.length, removed.length]).toEqual([entries.length, exits.length]);
    expect(entries.every((slot) => observed.includes(slot))).toBe(true);
    expect(exits.every((slot) => removed.includes(slot))).toBe(true);
    expect(watching.size).toBe(after.length);
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    act(() => elsewhere.focus());
    expect(focused.isConnected).toBe(false);
    expect(watching.has(before[0]!)).toBe(false);
  });

  it("keeps a retained row at its viewport offset when history is prepended", async () => {
    const { entries, scroller, show, slots } = openSlots();
    await show("idle", entries.slice(1));
    const anchor = slots()[2]!;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 400));
    vi.spyOn(anchor, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, slots().indexOf(anchor) * 66 - scroller.scrollTop, 600, 66),
    );
    await act(async () => {
      scroller.scrollTop = 140;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(anchor.getBoundingClientRect().top).toBe(-8);
    await show("idle");
    expect(scroller.scrollTop).toBe(206);
    expect(anchor.getBoundingClientRect().top).toBe(-8);
  });

  it("measures tail growth after strict ref replay and releases slots on unmount", async () => {
    const { root, show, slots, watching } = openSlots({ strict: true, followTail: true });
    for (let pass = 0; pass < 2; pass++) {
      await show("idle");
      const drawn = slots();
      expect(drawn.length).toBeGreaterThan(1);
      expect(watching.size).toBe(drawn.length);
      expect(drawn.every((slot) => watching.has(slot))).toBe(true);
      const target = drawn.at(-1)!;
      const key =
        target.querySelector<HTMLElement>("[data-transcript-row]")!.dataset.transcriptRow!;
      const height = 110 + pass;
      vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, height));
      const entry: ResizeObserverEntry = {
        target,
        borderBoxSize: [],
        contentBoxSize: [],
        contentRect: target.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      };
      act(() => watching.get(target)!([entry], {} as ResizeObserver));
      expect(rowHeights.peek(600, key)).toBe(height);
      act(() => root.render(null));
      expect(watching.size).toBe(0);
    }
  });
});

describe("arrival motion", () => {
  // Failure mode: every turn rises in whenever it mounts, so opening or returning to a task with a
  // long report composites the whole turn (hundreds of ms), as does each row scrolled into view.
  it("moves only a row live work appends, never rows there when shown, history, a repair or a new cut", async () => {
    const message = (index: number): MessageEntry => ({
      ...note,
      runId: null,
      body: `Update ${index}`,
      createdAt: new Date(Date.UTC(2026, 7, 16, 10, index)).toISOString(),
      id: `arrival-${index}`,
    });
    const range = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => message(from + index));
    const scroller = document.createElement("div");
    document.body.append(scroller);
    const root = createRoot(scroller);
    roots.push(root);
    // The live conversation's newest rows, of the cut given; null for a window of history.
    const show = async (entries: MessageEntry[], liveCut: string | null = "1:1") =>
      act(async () => {
        root.render(
          <MemoryRouter initialEntries={["/tasks/arrival"]}>
            <AgentTranscript entries={entries} liveCut={liveCut} scroller={() => scroller} />
          </MemoryRouter>,
        );
      });
    const settle = () => {
      for (const slot of scroller.querySelectorAll(".transcript__virtual-slot--arrived"))
        act(() => {
          slot.dispatchEvent(new Event("animationend"));
        });
    };
    const moving = () =>
      [...scroller.querySelectorAll(".transcript__virtual-slot--arrived")].map((slot) =>
        slot.querySelector("[data-message-id]")?.getAttribute("data-message-id"),
      );
    await show(range(10, 20));
    expect(moving()).toEqual([]);
    // A page of history lands above: nothing arrives.
    await show(range(0, 20));
    expect(moving()).toEqual([]);
    // Live work appends one row: it rises in, once.
    await show(range(0, 21));
    expect(moving()).toEqual(["arrival-20"]);
    act(() => {
      scroller
        .querySelector(".transcript__virtual-slot--arrived")!
        .dispatchEvent(new Event("animationend"));
    });
    await show(range(0, 21));
    expect(moving()).toEqual([]);
    // Two at once rise in too; more than that is a catch-up, not live work.
    await show(range(0, 23));
    expect(moving()).toEqual(["arrival-21", "arrival-22"]);
    for (const slot of scroller.querySelectorAll(".transcript__virtual-slot--arrived"))
      act(() => {
        slot.dispatchEvent(new Event("animationend"));
      });
    await show(range(0, 26));
    expect(moving()).toEqual([]);
    // A jump or a new cut replaces the window: none of its rows arrive.
    await show(range(40, 50));
    expect(moving()).toEqual([]);
    // Nor when the new window overlaps the old and ends in a row never shown: rows left the front.
    await show(range(42, 51));
    expect(moving()).toEqual([]);
    // Nor when it moves back over rows shown before and ends past them.
    await show(range(30, 52));
    expect(moving()).toEqual([]);
    await show(range(30, 53));
    expect(moving()).toEqual(["arrival-52"]);
    settle();
    // A repair installs a new cut that keeps every row and adds one: it was read, not appended.
    await show(range(30, 54), "1:2");
    expect(moving()).toEqual([]);
    await show(range(30, 55), "1:2");
    expect(moving()).toEqual(["arrival-54"]);
    settle();
    // While temporarily unsynchronized, newly read rows do not animate as arrivals; only live work
    // after synchronization does.
    await show(range(30, 55), null);
    await show(range(30, 56), null);
    expect(moving()).toEqual([]);
    await show(range(30, 57), "1:2");
    expect(moving()).toEqual([]);
    await show(range(30, 58), "1:2");
    expect(moving()).toEqual(["arrival-57"]);
    settle();
    // A reconnect resumes from its cursor without a new snapshot: while it catches up there is no
    // live cut, and the row its replay appends was missed, not arriving.
    await show(range(30, 58), null);
    await show(range(30, 59), "2:2");
    expect(moving()).toEqual([]);
    await show(range(30, 60), "2:2");
    expect(moving()).toEqual(["arrival-59"]);
  });
});

describe("a message the reader opened", () => {
  // Failure mode: every transcript is virtualized, so a message opened with Show more folds again
  // once focus has moved on and its row scrolls out of view and back.
  it("stays open when its row scrolls out of view and is drawn again", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 7, 16, 10, minute)).toISOString();
    const words = "Check every shard, then the flaky ones again. ".repeat(40);
    const viewer = createId("user");
    const sam = createId("user");
    const opened: MessageEntry[] = [
      {
        ...note,
        author: { displayName: "Me", kind: "human", principalId: viewer, userId: viewer },
        body: words,
        createdAt: at(0),
        id: "opened-own",
        messageKind: "input",
        previewTruncated: true,
        runId: null,
      },
      {
        ...note,
        author: { displayName: "Sam", kind: "human", principalId: sam, userId: sam },
        body: words,
        createdAt: at(1),
        id: "opened-input",
        messageKind: "input",
        previewTruncated: true,
        runId: null,
      },
      {
        ...note,
        author: { cause: "run-recovery", kind: "platform" },
        body: words,
        createdAt: at(2),
        id: "opened-recovery",
        messageKind: "continuation",
        runId: null,
      },
    ];
    const after = Array.from({ length: 120 }, (_, index): MessageEntry => ({
      ...note,
      body: `Update ${index}`,
      createdAt: at(3 + index),
      id: `opened-after-${index}`,
      runId: null,
    }));
    const scroller = document.createElement("div");
    let scrollTop = 0;
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 800 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const elsewhere = document.createElement("button");
    document.body.append(scroller, elsewhere);
    const root = createRoot(scroller);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/tasks/opened"]}>
          <AgentTranscript
            entries={[...opened, ...after]}
            scroller={() => scroller}
            viewerUserId={viewer}
          />
        </MemoryRouter>,
      );
      await import("./markdown.js");
    });
    const row = (id: string) => scroller.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    const toggle = (id: string) =>
      row(id)?.querySelector<HTMLButtonElement>(".message-fold__toggle, .update-line__toggle");
    const scrollTo = (top: number) =>
      act(async () => {
        scrollTop = top;
        scroller.dispatchEvent(new Event("scroll"));
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    for (const { id } of opened) {
      expect(toggle(id)?.getAttribute("aria-expanded"), id).toBe("false");
      act(() => {
        toggle(id)!.focus();
        toggle(id)!.click();
      });
      expect(toggle(id)?.getAttribute("aria-expanded"), id).toBe("true");
    }
    act(() => elsewhere.focus());
    await scrollTo(6000);
    for (const { id } of opened) expect(row(id), id).toBeNull();
    await scrollTo(0);
    for (const { id } of opened) expect(toggle(id)?.getAttribute("aria-expanded"), id).toBe("true");
  });
});

describe("a long transcript's bodies", () => {
  it("draws only the rows in and near view of any transcript it scrolls, each parsed at once", async () => {
    const makeEntries = (count: number, thread: string): MessageEntry[] =>
      Array.from({ length: count }, (_, index) => ({
        ...note,
        runId: null,
        body: `Update **${index}**`,
        createdAt: new Date(Date.UTC(2026, 7, 16, 10, index)).toISOString(),
        id: `${thread}-message-${index}`,
      }));
    for (const [thread, count] of [
      ["short", 45],
      ["long", 100],
    ] as const) {
      const scroller = document.createElement("div");
      document.body.append(scroller);
      const root = createRoot(scroller);
      roots.push(root);
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={[`/tasks/${thread}`]}>
            <AgentTranscript entries={makeEntries(count, thread)} scroller={() => scroller} />
          </MemoryRouter>,
        );
        await import("./markdown.js");
      });
      const body = (index: number) =>
        scroller.querySelector(`[data-message-id="${thread}-message-${index}"]`);
      // Without layout the window stands at the top, and the newest rows stay held at the tail.
      await vi.waitFor(() =>
        expect(body(count - 1)?.querySelector("strong")?.textContent).toBe(`${count - 1}`),
      );
      expect(body(2)?.querySelector("strong")?.textContent).toBe("2");
      expect(scroller.querySelectorAll("[data-transcript-row]").length).toBeLessThan(
        Math.min(count, 60),
      );
      expect(scroller.querySelectorAll(".transcript__spacer").length).toBeGreaterThan(0);
      expect(body(count - 12)).toBeNull();
    }
  });

  it("draws a task switched back to from its finished replies, without parsing them again", async () => {
    const { drawnBlocks } = await import("./markdown.js");
    const report = (turn: number) =>
      Array.from(
        { length: 6 },
        (_, section) =>
          `## Finding ${turn}.${section}\n\nThe **source** says [more](https://example.com/${turn}/${section}).\n\n` +
          "```ts\nconst value = " +
          `${turn * 10 + section}` +
          ";\n```",
      ).join("\n\n");
    const entries: MessageEntry[] = Array.from({ length: 10 }, (_, turn) => ({
      ...note,
      runId: null,
      body: report(turn),
      createdAt: new Date(Date.UTC(2026, 7, 16, 10, turn)).toISOString(),
      id: `switch-report-${turn}`,
    }));
    const open = async () => {
      const scroller = document.createElement("div");
      document.body.append(scroller);
      const root = createRoot(scroller);
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={["/tasks/switch"]}>
            <AgentTranscript entries={entries} scroller={() => scroller} />
          </MemoryRouter>,
        );
        await import("./markdown.js");
      });
      await vi.waitFor(() =>
        expect(scroller.querySelector('[data-message-id="switch-report-9"] h2')).not.toBeNull(),
      );
      const drawn = scroller.querySelector(".transcript")?.innerHTML ?? scroller.innerHTML;
      act(() => root.unmount());
      scroller.remove();
      return drawn;
    };
    const parsed = vi.spyOn(drawnBlocks, "set");
    const first = await open();
    const firstParses = parsed.mock.calls.length;
    expect(firstParses).toBeGreaterThan(0);
    const again = await open();
    expect(parsed.mock.calls.length).toBe(firstParses);
    expect(again).toBe(first);
  });

  it("renders full assistant replies without an expand button in Task and Chat modes", async () => {
    const longBody = `${"Full assistant answer line. ".repeat(80)}FINAL_WORD`;
    const fullReply: MessageEntry = {
      ...note,
      runId: null,
      id: "assistant-long",
      body: longBody,
      previewTruncated: false,
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    for (const conversation of [false, true]) {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={["/tasks/thread-1"]}>
            <AgentTranscript conversation={conversation} entries={[fullReply]} />
          </MemoryRouter>,
        );
        await import("./markdown.js");
      });
      await vi.waitFor(() => expect(container.textContent).toContain("FINAL_WORD"));
      expect(container.textContent).not.toContain("Read full reply");
      expect(container.textContent).not.toContain("Show full message");
    }
  });

  it("pins tail scrollTop across height resizes while following, and yields immediately when the user scrolls up", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          callbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const entries: MessageEntry[] = Array.from({ length: 100 }, (_, index) => ({
      ...note,
      runId: null,
      body: `Message ${index}`,
      createdAt: new Date(Date.UTC(2026, 7, 16, 10, index)).toISOString(),
      id: `message-${index}`,
    }));
    const scroller = document.createElement("div");
    let scrollHeight = 10_000;
    const clientHeight = 800;
    let scrollTop = 0;
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollHeight: { configurable: true, get: () => scrollHeight },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(scrollHeight - clientHeight, value));
        },
      },
    });
    document.body.append(scroller);
    const root = createRoot(scroller);
    roots.push(root);
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={["/tasks/thread-tail"]}>
            <AgentTranscript entries={entries} followTail scroller={() => scroller} />
          </MemoryRouter>,
        );
        await import("./markdown.js");
      });
      expect(scrollTop).toBe(scrollHeight - clientHeight);

      // Simulate height shrink followed by height growth while following tail.
      scrollHeight = 9_400;
      scrollTop = Math.min(scrollTop, scrollHeight - clientHeight);
      await act(async () => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(scrollTop).toBe(scrollHeight - clientHeight);

      scrollHeight = 10_600;
      await act(async () => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(scrollTop).toBe(scrollHeight - clientHeight);

      // User scrolls up while scrollHeight and clientHeight are unchanged: must not snap back.
      scrollTop = 8_500;
      scroller.dispatchEvent(new Event("scroll"));
      await act(async () => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(scrollTop).toBe(8_500);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("deferred turn work hydration", () => {
  it("loads deferred work on demand when a settled turn is expanded and retries on failure", async () => {
    const start = "2026-08-16T10:00:00.000Z";
    const end = "2026-08-16T10:05:00.000Z";
    const runId = createId("run");
    const replyId = createId("message");
    const entries: TranscriptEntry[] = [
      {
        createdAt: start,
        endedAt: end,
        error: null,
        id: `run:${runId}`,
        kind: "run",
        replyMessageId: replyId,
        runId,
        startedAt: start,
        status: "completed",
      },
      tool({
        arguments: { command: "ls" },
        callId: "call-1",
        completedAt: "2026-08-16T10:00:02.000Z",
        createdAt: start,
        deferredWork: { endedAt: end, itemCount: 25, startedAt: start },
        id: "tool:anchor",
        runId,
      }),
      {
        ...note,
        body: "All done.",
        createdAt: end,
        id: replyId,
        runId,
      },
    ];
    let resolveLoad!: (value: boolean) => void;
    let rejectLoad!: (error: unknown) => void;
    const loadDeferredWork = vi
      .fn<(anchorItemId: string) => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve, reject) => {
            resolveLoad = resolve;
            rejectLoad = reject;
          }),
      )
      .mockResolvedValueOnce(true);

    const hostClient = { loadDeferredWork } as unknown as HostClient;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/tasks/thread-deferred"]}>
          <AgentTranscript
            attachmentReader={hostClient}
            entries={entries}
            threadId="thread-deferred"
          />
        </MemoryRouter>,
      );
      await import("./markdown.js");
    });

    // Collapsed initially: does not fetch deferred work until expanded.
    expect(loadDeferredWork).not.toHaveBeenCalled();
    const toggle = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Worked for 5m"),
    );
    expect(toggle).toBeDefined();

    await act(async () => {
      toggle!.click();
    });
    expect(loadDeferredWork).toHaveBeenCalledTimes(1);
    expect(loadDeferredWork).toHaveBeenCalledWith("thread-deferred", "tool:anchor");
    expect(container.textContent).toContain("Loading steps…");

    // Rejecting shows retry button and retries cleanly.
    await act(async () => {
      rejectLoad(new Error("offline"));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Try again");
    const retry = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Try again"),
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.click();
    });
    expect(loadDeferredWork).toHaveBeenCalledTimes(2);
    void resolveLoad;
  });

  it("hydrates deferred work in Chat ConversationActivity and surfaces Retry when hydration returns false", async () => {
    const start = "2026-08-16T10:00:00.000Z";
    const end = "2026-08-16T10:05:00.000Z";
    const runId = createId("run");
    const replyId = createId("message");
    const entries: TranscriptEntry[] = [
      {
        createdAt: start,
        endedAt: end,
        error: null,
        id: `run:${runId}`,
        kind: "run",
        replyMessageId: replyId,
        runId,
        startedAt: start,
        status: "completed",
      },
      tool({
        arguments: { command: "ls" },
        callId: "call-chat-1",
        completedAt: "2026-08-16T10:00:02.000Z",
        createdAt: start,
        deferredWork: { endedAt: end, itemCount: 25, startedAt: start },
        id: "tool:chat-anchor",
        runId,
      }),
      {
        ...note,
        body: "Chat reply.",
        createdAt: end,
        id: replyId,
        runId,
      },
    ];
    const loadDeferredWork = vi
      .fn<(threadId: string, anchorItemId: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const hostClient = { loadDeferredWork } as unknown as HostClient;
    const anchorEl = document.createElement("button");
    document.body.append(anchorEl);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/tasks/chat-deferred"]}>
          <ConversationActivity
            anchor={anchorEl}
            entries={entries}
            hostClient={hostClient}
            live
            onClose={() => undefined}
            selection={{ kind: "latest" }}
            threadId="chat-deferred"
          />
        </MemoryRouter>,
      );
      await import("./markdown.js");
    });

    expect(loadDeferredWork).toHaveBeenCalledTimes(1);
    expect(loadDeferredWork).toHaveBeenCalledWith("chat-deferred", "tool:chat-anchor");
    expect(document.body.textContent).toContain("Try again");

    const retry = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Try again"),
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.click();
    });
    expect(loadDeferredWork).toHaveBeenCalledTimes(2);
  });
});

describe("a turn whose work folds into several stretches", () => {
  async function opened() {
    const work = await foldedWorkFixture();
    function Turn() {
      const { entries } = useSyncExternalStore(work.source.subscribe, work.source.getSnapshot);
      return (
        <AgentTranscript
          attachmentReader={work.client}
          entries={entries}
          threadId={work.threadId}
        />
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Turn />
        </MemoryRouter>,
      );
      await import("./markdown.js");
    });
    await act(async () => click(status(container)));
    return { ...work, container };
  }

  it("reads each stretch once, and again only the one that failed when asked to retry", async () => {
    const { anchorIds, container, dispose, landed, reads } = await opened();
    const answer = async (index: number) => {
      await act(async () => reads[index]!.answer());
      expect(landed(index)).toBe(true);
    };
    try {
      expect(reads.map(({ anchorId }) => anchorId)).toEqual(anchorIds);
      await answer(0);
      expect(reads).toHaveLength(3);
      expect(container.textContent).toContain("Loading steps…");
      await act(async () => reads[1]!.fail());
      expect(container.textContent).toContain("Couldn’t load steps");
      await act(async () => click(button(container, "Try again")));
      expect(reads.map(({ anchorId }) => anchorId)).toEqual([...anchorIds, anchorIds[1]]);
      await answer(2);
      expect(container.textContent).toContain("Loading steps…");
      await answer(3);
      expect(reads).toHaveLength(4);
      expect(container.textContent).not.toContain("Loading steps…");
      expect(container.textContent).not.toContain("Couldn’t load steps");
    } finally {
      await act(async () => dispose());
    }
  });
});

describe("the trace's live marks", () => {
  it("keeps the clock still while the current action shimmers", () => {
    const container = mount([
      { ...run, status: "running" },
      tool({ state: "running", completedAt: null }),
    ]);
    const root = roots.at(-1)!;
    const shimmers = () => container.querySelector(".work")?.classList.contains("work--live");
    expect(shimmers()).toBe(false);
    expect(container.querySelectorAll(".trace-line__label--live")).toHaveLength(1);
    for (const phase of [
      { ...run, status: "waiting" as const },
      { ...run, status: "running" as const, stopping: true },
      { ...run, status: "running" as const, background: true },
      { ...run, status: "queued" as const },
      run,
    ]) {
      render(root, [phase, tool()]);
      expect(shimmers()).toBe(false);
    }
  });

  // The hairline sets off what the status line opened; a line that opens nothing has none.
  it("draws the hairline under the status line only while it is an open toggle", () => {
    const words = mount([{ ...run, status: "running" }, note]);
    expect(words.querySelector(".work__toggle")).toBeNull();
    expect(words.querySelector(".work--open")).toBeNull();

    const steps = mount([run, tool(), note]);
    expect(steps.querySelector(".work--open")).toBeNull();
    click(status(steps));
    expect(steps.querySelector(".work--open")).not.toBeNull();
    click(status(steps));
    expect(steps.querySelector(".work--open")).toBeNull();
  });

  // A thought the Run left open when it ended is over: it reads as what it thought, never "Thinking".
  it("reads a thought an interrupted Run left open as done", () => {
    const container = mount([
      { ...run, status: "interrupted" },
      reasoning({ state: "streaming" }),
      note,
    ]);
    expect(status(container).getAttribute("aria-expanded")).toBe("true");
    const row = button(container, "I am tracing the live rendering path.");
    expect(row).toBeDefined();
    expect(row?.querySelector(".trace-line__label--live")).toBeNull();
    click(row);
    expect(row?.querySelector(".trace-line__label")?.textContent).toBe("Thought");
    expect(container.textContent).not.toContain("Thinking");
  });
});

describe("Run details", () => {
  function details(entries: TranscriptEntry[], live: boolean): void {
    const anchor = document.createElement("div");
    document.body.append(anchor);
    const root = createRoot(anchor);
    roots.push(root);
    act(() =>
      root.render(
        <MemoryRouter>
          <ConversationActivity
            anchor={anchor}
            entries={entries}
            live={live}
            onClose={() => undefined}
            selection={{ kind: "latest" }}
          />
        </MemoryRouter>,
      ),
    );
  }
  const body = () => document.querySelector(".activity__body");

  // Its steps leave the reply out, so while the reply is written they are not what the Run is
  // doing: no thinking line after them, and no live row.
  it("ends its steps with nothing live while the reply is being written", () => {
    // With no step running, the live row says the agent is thinking, never a finished step.
    details([{ ...run, status: "running" }, tool()], true);
    expect(body()?.querySelector(".trace-live .trace-line__label--live")?.textContent).toBe(
      "Thinking",
    );
    act(() => roots.pop()!.unmount());
    document.body.replaceChildren();

    const reply = { ...note, id: "reply", body: "Here is the answer", streaming: true };
    details([{ ...run, status: "running" }, tool(), note, reply], true);
    expect(body()?.textContent).toContain(note.body);
    expect(body()?.textContent).not.toContain(reply.body);
    expect(body()?.textContent).not.toContain("Thinking");
    expect(body()?.querySelector(".trace-line__label--live")).toBeNull();
  });

  it("keeps a step open when it is drawn again", () => {
    const step = tool();
    const anchor = document.createElement("div");
    document.body.append(anchor);
    const root = createRoot(anchor);
    roots.push(root);
    const draw = (entries: TranscriptEntry[]) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <ConversationActivity
              anchor={anchor}
              entries={entries}
              live={false}
              onClose={() => undefined}
              selection={{ kind: "latest" }}
            />
          </MemoryRouter>,
        ),
      );
    draw([run, step, note]);
    click(button(document.body, "Ran a command"));
    expect(document.querySelector(".trace-code--command")).not.toBeNull();
    // Gone from the list and back, as a step is when a long list scrolls it away and back.
    draw([run, note]);
    expect(document.querySelector(".trace-code--command")).toBeNull();
    draw([run, step, note]);
    expect(document.querySelector(".trace-code--command")?.textContent).toBe("pnpm test");
  });
});

describe("a subagent's steps", () => {
  function card(overrides: Partial<AgentCard> = {}): AgentCard {
    return {
      announcement: "",
      children: [],
      detail: [],
      endedAt: null,
      key: "node:child",
      kind: "subagent",
      lastKnown: false,
      line: null,
      modelLabel: null,
      moving: true,
      nodeId: "child",
      noun: "Subagent",
      opens: null,
      origin: "subagent",
      parentNodeId: null,
      requestId: null,
      startedAt: "2026-08-16T10:00:01.000Z",
      stopSupported: false,
      stopping: false,
      task: null,
      title: "Check the tool output",
      tone: "working",
      word: "Working",
      workflow: null,
      ...overrides,
    };
  }
  const said = (body: string) => ({
    createdAt: "2026-08-16T10:00:03.000Z",
    id: `said-${body}`,
    kind: "message" as const,
    nodeId: "node-a",
    text: body,
  });
  function steps(
    entries: Parameters<typeof SubagentSteps>[0]["entries"],
    active = true,
  ): { container: HTMLElement; draw: (next: typeof entries) => void } {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const draw = (next: typeof entries) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <SubagentSteps active={active} entries={next} live />
          </MemoryRouter>,
        ),
      );
    draw(entries);
    return { container, draw };
  }
  const lastLine = (container: HTMLElement) =>
    container.querySelector(".turn__content")?.lastElementChild ?? null;

  // With no steps yet the pane's own progress line says what it is doing: the trace draws nothing.
  it("draws nothing before its first step", () => {
    expect(steps([]).container.childElementCount).toBe(0);
  });

  // A subagent at work whose trace ends in what it said is still at work: the tail says so.
  it("ends a trace at work in its thinking line, whatever came last", () => {
    const { container } = steps([tool(), said("Found the client.")]);
    expect(lastLine(container)?.textContent).toBe("Thinking");
    expect(lastLine(container)?.querySelector(".trace-line__label--live")).not.toBeNull();
    expect(steps([tool(), said("Done.")], false).container.textContent).not.toContain("Thinking");
  });

  it("says it is waiting on the subagents it started when they are all that is at work", () => {
    const { container } = steps([
      tool(),
      { kind: "agent", card: card() },
      {
        kind: "agent",
        card: card({ endedAt: "2026-08-16T10:00:05.000Z", key: "node:done", tone: "finished" }),
      },
    ]);
    expect(lastLine(container)?.textContent).toBe("Waiting on 1 subagent");
  });

  // Only the end of its trace can be the work under way: one live line, never two.
  it("draws only its last stretch as live", () => {
    const { container } = steps([
      tool(),
      tool(),
      said("Now the client."),
      tool({ completedAt: null, state: "running" }),
    ]);
    expect(container.querySelectorAll(".trace-line__label--live")).toHaveLength(1);
    expect(container.querySelectorAll(".trace-live")).toHaveLength(1);
    expect(button(container, "Ran 2 commands")).toBeDefined();
  });

  it("keeps a step open when it is drawn again", () => {
    const step = tool();
    const { container, draw } = steps([step], false);
    click(button(container, "Ran a command"));
    expect(container.querySelector(".trace-code--command")).not.toBeNull();
    draw([]);
    draw([step]);
    expect(container.querySelector(".trace-code--command")?.textContent).toBe("pnpm test");
  });
});

describe("multi-answer folding in web transcript", () => {
  const fullAnswer: MessageEntry = {
    ...note,
    body: "Across recent threads, builders split writing and reviewing across different model families to break self-preference bias, run isolated git worktrees per agent, and cap automated review loops.",
    createdAt: "2026-08-16T10:00:02.000Z",
    id: "msg-answer-1",
    phase: "final_answer",
  };
  const trailingNote: MessageEntry = {
    ...note,
    body: "Double checked the links above.",
    createdAt: "2026-08-16T10:00:05.000Z",
    id: "msg-answer-2",
  };

  it.each(["interrupted", "failed", "completed"] as const)(
    "keeps ordinary Fork on an earlier reply when the Run is %s",
    (status) => {
      const fork = vi.fn();
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      const replyMessageId = status === "completed" ? trailingNote.id : null;
      const entries = [{ ...run, status, replyMessageId }, fullAnswer, tool(), trailingNote];
      const draw = (conversation: boolean) =>
        act(() =>
          root.render(
            <MemoryRouter>
              <TaskHistoryContext value={{ fork, edit: vi.fn() }}>
                <AgentTranscript conversation={conversation} entries={entries} />
              </TaskHistoryContext>
            </MemoryRouter>,
          ),
        );
      const action = (id: string) =>
        container.querySelector(`[data-message-id="${id}"] [aria-label="Fork from here"]`);
      draw(true);
      click(action(fullAnswer.id));
      expect(fork).toHaveBeenCalledWith(fullAnswer.id, false);
      if (replyMessageId) {
        click(action(replyMessageId));
        expect(fork).toHaveBeenLastCalledWith(replyMessageId, true);
      }
      draw(false);
      expect(action(fullAnswer.id)).toBeNull();
      expect(!!action(trailingNote.id)).toBe(!!replyMessageId);
    },
  );

  it("keeps earlier explicit final answers visible when folded in both task and conversation views", () => {
    const entries: TranscriptEntry[] = [
      { ...run, replyMessageId: trailingNote.id },
      tool(),
      fullAnswer,
      tool(),
      trailingNote,
    ];
    const taskView = mount(entries);
    expect(taskView.textContent).toContain("Across recent threads");
    expect(taskView.textContent).toContain("Double checked the links above.");
    expect(taskView.textContent).not.toContain("Ran a command");
    expect(taskView.querySelectorAll('[aria-label="Copy reply"]')).toHaveLength(1);
    expect(
      taskView.querySelector('[data-message-id="msg-answer-2"] [aria-label="Copy reply"]'),
    ).not.toBeNull();

    const conversation = document.createElement("div");
    document.body.append(conversation);
    const root = createRoot(conversation);
    roots.push(root);
    act(() =>
      root.render(
        <MemoryRouter initialEntries={["/tasks/thread-1"]}>
          <AgentTranscript conversation entries={entries} />
        </MemoryRouter>,
      ),
    );
    expect(conversation.querySelector('[data-message-id="msg-answer-1"]')).not.toBeNull();
    expect(conversation.querySelector('[data-message-id="msg-answer-2"]')).not.toBeNull();
  });

  it("retains an earlier explicit final answer on an interrupted run", () => {
    const entries: TranscriptEntry[] = [
      { ...run, status: "interrupted", replyMessageId: null },
      fullAnswer,
      tool(),
      trailingNote,
    ];
    const taskView = mount(entries);
    expect(taskView.textContent).toContain("Across recent threads");
    expect(taskView.textContent).toContain("Double checked the links above.");
  });
});

it("draws what a chat says as it comes, and keeps each bubble when the answer ends it", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const draw = (...entries: TranscriptEntry[]) =>
    act(() =>
      root.render(
        <MemoryRouter>
          <AgentTranscript chat conversation entries={entries} />
        </MemoryRouter>,
      ),
    );
  const bubbles = () => [...container.querySelectorAll<HTMLElement>(".reply")];
  const typing = () => container.querySelector(".typing");
  const live: RunEntry = { ...run, personWaiting: true, status: "running" };
  const said = (id: string, body: string): MessageEntry => ({ ...note, id, body });
  const [first, second, answer] = [
    said("one", "On it."),
    said("two", "Found your flight."),
    said("three", "You fly Friday at 9."),
  ];
  draw(live, first);
  expect(bubbles().map((bubble) => bubble.dataset.messageId)).toEqual(["one"]);
  expect(typing()?.previousElementSibling).toBe(bubbles()[0]);

  draw(live, first, tool(), second);
  draw(live, first, tool(), second, answer);
  const drawn = bubbles();
  draw({ ...live, replyMessageId: answer.id, status: "completed" }, first, tool(), second, answer);
  expect(bubbles()).toEqual(drawn);
  expect(typing()).toBeNull();
  // Only what came while it was on screen arrives; what was there just stands.
  expect(drawn.map((bubble) => bubble.classList.contains("reply--arrived"))).toEqual([
    false,
    true,
    true,
  ]);
});
