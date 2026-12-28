import { DeviceIdSchema, idleTaskWork } from "@opensteer/core";
import { TranscriptItemSchema } from "@opensteer/protocol/transcript";
import { describe, expect, it } from "vitest";
import {
  BrowserPageContentPartSchema,
  BrowserSurfaceIdSchema,
  createId,
  createToolArguments,
  ModelSelectionSchema,
  type IntegrationCallSubject,
} from "@opensteer/core";
import { computerUseActHeadline, formatComputerUseResultHead } from "@opensteer/protocol";
import type {
  DelegationEntry,
  MessageEntry,
  NodeEntry,
  PlaceEntry,
  ReasoningEntry,
  RequestReceiptEntry,
  RunEntry,
  SelectionEntry,
  ToolEntry,
  TranscriptEntry,
} from "./client.js";
import {
  observedPosition,
  incomingTranscriptMessages,
  activityFeedPresentation,
  conversationActivityTurn,
  conversationTurn,
  chatRows,
  conversationActivities,
  chatLeavesOut,
  conversationRows,
  isRunRestarting,
  silentRunLabel,
  conversationTurnRevealing,
  activityStepHead,
  groupTranscriptEntries,
  passwordsSetupOffer,
  toolBody,
  toolArgumentsText,
  toolPresentation,
  toolStatusLabel,
  turnFolds,
  transcriptRowHolds,
  turnState,
  turnComputer,
  turnOpen,
  turnWords,
  workRows,
  liveTurnWords,
  thoughtTitle,
  traceHolds,
  traceWindow,
  traceWindowItems,
  turnTrace,
  workSummary,
  type TraceItem,
  type TranscriptGroup,
  type Turn,
  type WorkGroup,
} from "./agent-activity-model.js";
import { sameTranscriptGroup, turnReplyIds } from "./task-responses.js";
import { threadActivityIndicator, threadWatch } from "./thread-activity.js";
import { drawnTranscriptRowKeys } from "./transcript-projection.js";
import { visibleTranscript } from "./transcript.js";
import { transcriptCard } from "./transcript-item-view.js";
import {
  mockComputerUseSlack,
  mockComputerUseSubject,
  mockComputerUseToolRefs,
  mockComputerUseTurn,
} from "../mock/mock-computer-use-transcript.js";
import { withToolStep } from "../mock/mock-tool-step.js";

let sequence = 0;

function at(second: number): string {
  return new Date(Date.UTC(2026, 7, 16, 10, 0, second)).toISOString();
}

function tool(overrides: Partial<Omit<ToolEntry, "step">> = {}): ToolEntry {
  sequence += 1;
  return withToolStep({
    arguments: {},
    callId: `call-${sequence}`,
    completedAt: at(4),
    createdAt: at(1),
    id: `tool:run-a:call-${sequence}`,
    integration: null,
    isError: false,
    kind: "tool",
    output: undefined,
    runId: "run-a",
    state: "done",
    streamText: "",
    tool: { name: "shell", namespace: "codex" },
    ...overrides,
  });
}

function command(text: string, overrides: Partial<Omit<ToolEntry, "step">> = {}): ToolEntry {
  return tool({ arguments: { command: text }, ...overrides });
}

function reasoning(overrides: Partial<ReasoningEntry> = {}): ReasoningEntry {
  sequence += 1;
  return {
    completedAt: at(3),
    createdAt: at(0),
    id: `reasoning:run-a:block-${sequence}`,
    kind: "reasoning",
    runId: "run-a",
    state: "done",
    text: "Inspect the relevant files.",
    ...overrides,
  };
}

function message(overrides: Partial<MessageEntry> = {}): MessageEntry {
  sequence += 1;
  return {
    author: { cause: "test", kind: "platform" },
    body: "Done.",
    createdAt: at(5),
    id: `message-${sequence}`,
    kind: "message",
    messageKind: "assistant",
    runId: "run-a",
    ...overrides,
  };
}

function input(overrides: Partial<MessageEntry> = {}): MessageEntry {
  return message({
    author: { displayName: "Owner", kind: "human", principalId: "user:user-1" },
    body: "Look this up",
    messageKind: "input",
    ...overrides,
  });
}

function run(overrides: Partial<RunEntry> = {}): RunEntry {
  return {
    createdAt: at(0),
    error: null,
    id: "run:run-a",
    kind: "run",
    replyMessageId: null,
    runId: "run-a",
    status: "completed",
    ...overrides,
  };
}

function request(overrides: Partial<RequestReceiptEntry> = {}): RequestReceiptEntry {
  sequence += 1;
  return {
    createdAt: at(2),
    id: `request:request-${sequence}`,
    kind: "request",
    outcome: "Allowed",
    requestId: `request-${sequence}`,
    requestKind: "harness.approval",
    runId: "run-a",
    title: "Run pnpm test",
    ...overrides,
  };
}

function delegation(overrides: Partial<DelegationEntry> = {}): DelegationEntry {
  return {
    childRunId: "run-child",
    childThread: { id: "thread-child", title: "Sales Agent" },
    createdAt: at(5),
    delegationId: "delegation-1",
    delivery: { resultMessageId: createId("message"), status: "delivered" },
    failure: null,
    id: "delegation:delegation-1",
    kind: "delegation",
    outcome: "completed",
    resultPreview: "Inspection complete.",
    runId: "run-a",
    taskPreview: "Inspect the sales integrations.",
    ...overrides,
  };
}

function node(overrides: Partial<NodeEntry> = {}): NodeEntry {
  sequence += 1;
  return {
    completedAt: null,
    createdAt: at(1),
    effort: null,
    id: `node:${sequence}`,
    kind: "node",
    model: null,
    nodeId: `node_${sequence}`,
    nodeKind: "subagent",
    originCallId: null,
    parentNodeId: null,
    phaseIndex: null,
    phases: [],
    progress: null,
    prompt: "Research",
    result: null,
    runId: "run-a",
    status: "running",
    title: "Research",
    ...overrides,
  };
}

function page(id: string, site: string): PlaceEntry {
  return {
    createdAt: at(1),
    id,
    kind: "place",
    runId: "run-a",
    site: `https://${site}/`,
    tabId: BrowserSurfaceIdSchema.parse(`tab-${site}`),
    title: site,
  };
}

/** What a turn's live line says, as the task list reads it. */
function liveWords(turn: Turn): string | null {
  return liveTurnWords([{ key: "turn", kind: "turn", turn }]);
}

/** A trace's items, each by what it shows. */
function traceShape(items: readonly TraceItem[]): unknown[] {
  return items.map((item) =>
    item.kind === "row"
      ? item.row.kind
      : item.kind === "group"
        ? { group: item.group.rows.map((row) => row.kind), summary: item.group.summary }
        : { thinking: item.label },
  );
}

/** The one group a trace of these entries draws. */
function onlyGroup(entries: readonly Turn["work"][number][]): WorkGroup {
  const [item, ...rest] = turnTrace(workRows(entries), null);
  if (item?.kind !== "group" || rest.length > 0) throw new Error("Expected one group");
  return item.group;
}

function turns(entries: readonly TranscriptEntry[]): Turn[] {
  return groupTranscriptEntries(entries).flatMap((group) =>
    group.kind === "turn" ? [group.turn] : [],
  );
}

function shape(groups: readonly TranscriptGroup[]): unknown[] {
  return groups.map((group) =>
    group.kind === "turn"
      ? {
          key: group.key,
          reply: group.turn.reply?.id ?? null,
          run: group.turn.run?.status ?? null,
          work: group.turn.work.map((entry) => entry.id),
        }
      : `${group.kind}:${group.entry.id}`,
  );
}

describe("groupTranscriptEntries", () => {
  it("keeps model, reasoning and account changes out of the conversation, including saved history", () => {
    const selected: SelectionEntry = {
      createdAt: at(0),
      harnessInstanceId: "codex-personal",
      id: "selection-1",
      kind: "selection",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-6.1-sol",
        options: { effort: "high" },
        providerId: "openai",
      }),
      providerSessionId: "session-1",
      runId: null,
    };
    const changes: SelectionEntry[] = [
      selected,
      {
        ...selected,
        id: "selection-2",
        modelSelection: { ...selected.modelSelection, options: { effort: "xhigh" } },
      },
      { ...selected, harnessInstanceId: "codex-work", id: "selection-3" },
      {
        ...selected,
        id: "selection-4",
        modelSelection: ModelSelectionSchema.parse({
          ...selected.modelSelection,
          modelId: "gpt-mini",
        }),
      },
    ];
    expect(groupTranscriptEntries(changes)).toEqual([]);
    expect(visibleTranscript(changes, null)).toEqual([]);
    expect(visibleTranscript(changes, null, { conversation: true })).toEqual([]);

    const ask = input({ runId: null });
    const answer = message({ runId: null });
    expect(shape(groupTranscriptEntries([ask, ...changes, answer]))).toEqual([
      `message:${ask.id}`,
      `message:${answer.id}`,
    ]);
  });

  it("makes one turn of a Run: all it did and wrote in order, and the reply the Host named", () => {
    const ask = input();
    const thought = reasoning();
    const first = command("ls");
    const note = message({ body: "Switching approach." });
    const second = command("pnpm test", { createdAt: at(6) });
    const answer = message({ body: "All green.", createdAt: at(7) });
    const groups = groupTranscriptEntries([
      ask,
      run({ replyMessageId: answer.id }),
      thought,
      first,
      note,
      second,
      answer,
    ]);

    expect(shape(groups)).toEqual([
      `message:${ask.id}`,
      {
        key: "turn:run:run-a",
        reply: answer.id,
        run: "completed",
        work: [thought.id, first.id, note.id, second.id, answer.id],
      },
    ]);
  });

  it("names no reply while the Run is live, and keeps what streams where it arrived", () => {
    const step = command("ls");
    const streaming = message({ body: "Looking", id: "stream:run-a", streaming: true });
    const live = run({ status: "running" });

    expect(turns([live, step, streaming])[0]).toMatchObject({
      reply: null,
      work: [step, streaming],
    });

    const next = command("pwd", { createdAt: at(6), completedAt: null, state: "running" });
    expect(turns([live, step, streaming, next])[0]).toMatchObject({
      reply: null,
      work: [step, streaming, next],
    });
  });

  it("preserves message position when a Run's reply came before its last step", () => {
    const summary = message({ body: "Here is the summary." });
    const verify = command("pnpm test", { createdAt: at(6) });
    const [settled] = turns([run({ replyMessageId: summary.id }), reasoning(), summary, verify]);
    expect(settled?.reply).toBe(summary);
    expect(settled?.work.slice(-2)).toEqual([summary, verify]);

    // While the Run is live the same words are narration: more may follow.
    const [live] = turns([run({ status: "running" }), reasoning(), summary, verify]);
    expect(live).toMatchObject({ reply: null });
    expect(live?.work).toContain(summary);
  });

  it("keeps a decision receipt after the message that preceded it", () => {
    const note = message({ body: "Waiting for that decision." });
    const receipt = request({ createdAt: at(6) });
    const [turn] = turns([run({ replyMessageId: note.id }), note, receipt]);
    expect(turn).toMatchObject({ reply: note, work: [note, receipt] });
  });

  it("stands an answered question where it was answered, apart from the Run that asked it", () => {
    const asked = command("crm lookup");
    const stopped = run({ status: "interrupted" });
    const answered = request({
      createdAt: at(40),
      outcome: "Fulfilled · Answered",
      question: { outcome: "answered", answers: [{ prompt: "Send it?", answer: ["Yes"] }] },
      requestKind: "person.question",
    });
    const sent = command("linkedin send", { runId: "run-b" });
    const groups = groupTranscriptEntries([stopped, asked, answered, sent]);

    expect(shape(groups)).toEqual([
      { key: "turn:run:run-a", reply: null, run: "interrupted", work: [asked.id] },
      `question:${answered.id}`,
      { key: `turn:${sent.id}`, reply: null, run: null, work: [sent.id] },
    ]);
  });

  it("splits a Run around a message sent into it, and gives the outcome to its last stretch", () => {
    const before = command("ls");
    const steer = input({ body: "Also check the tests", runId: "run-a" });
    const after = command("pnpm test", { completedAt: null, state: "running" });
    const groups = groupTranscriptEntries([run({ status: "running" }), before, steer, after]);

    expect(shape(groups)).toEqual([
      { key: "turn:run:run-a", reply: null, run: null, work: [before.id] },
      `message:${steer.id}`,
      { key: `turn:${after.id}`, reply: null, run: "running", work: [after.id] },
    ]);
    const [earlier, later] = turns([run({ status: "running" }), before, steer, after]);
    expect(earlier && turnState(earlier)).toBe("settled");
    expect(later && turnState(later)).toBe("live");
  });

  it("keeps another Thread's late result from absorbing the reply or moving the outcome", () => {
    const step = command("ls");
    const answer = message({ body: "Delegated and done." });
    const settled = delegation();
    const groups = groupTranscriptEntries([
      run({ replyMessageId: answer.id, usage: { inputTokens: 10, outputTokens: 2 } }),
      step,
      answer,
      settled,
    ]);

    expect(shape(groups)).toEqual([
      { key: "turn:run:run-a", reply: answer.id, run: "completed", work: [step.id, answer.id] },
      `delegation:${settled.id}`,
    ]);
  });

  it("shows a Run that has started but produced nothing yet, and one that finished without a reply", () => {
    expect(shape(groupTranscriptEntries([run({ status: "starting" })]))).toEqual([
      { key: "turn:run:run-a", reply: null, run: "starting", work: [] },
    ]);
    expect(shape(groupTranscriptEntries([run({ status: "completed" })]))).toEqual([
      { key: "turn:run:run-a", reply: null, run: "completed", work: [] },
    ]);
    // Its reply is on a page not loaded: nothing here to show, and nothing missing.
    expect(groupTranscriptEntries([run({ replyMessageId: "earlier-page" })])).toEqual([]);
    expect(shape(groupTranscriptEntries([run({ error: null, status: "interrupted" })]))).toEqual([
      { key: "turn:run:run-a", reply: null, run: "interrupted", work: [] },
    ]);
  });

  it("keeps messages with no Run on their own, and different Runs apart", () => {
    const orphan = message({ runId: null });
    const a = command("ls");
    const b = command("pwd", { id: "tool:run-b:x", runId: "run-b" });
    expect(shape(groupTranscriptEntries([a, orphan, b]))).toEqual([
      { key: `turn:${a.id}`, reply: null, run: null, work: [a.id] },
      `message:${orphan.id}`,
      { key: `turn:${b.id}`, reply: null, run: null, work: [b.id] },
    ]);
  });

  it("keeps a turn's key while it streams", () => {
    const live = run({ status: "running" });
    const early = groupTranscriptEntries([live])[0]?.key;
    const later = groupTranscriptEntries([
      live,
      reasoning({ state: "streaming" }),
      command("ls"),
    ])[0]?.key;
    expect(early).toBe("turn:run:run-a");
    expect(later).toBe(early);
  });

  it("keeps a later stretch's key when an earlier page arrives", () => {
    const before = command("ls");
    const steer = input({ body: "Also check the tests", runId: "run-a" });
    const after = command("pnpm test");
    const loaded = groupTranscriptEntries([after]).at(-1)?.key;
    const paged = groupTranscriptEntries([run(), before, steer, after]).at(-1)?.key;
    expect(loaded).toBe(`turn:${after.id}`);
    expect(paged).toBe(loaded);
  });
});

describe("conversationTurn", () => {
  const usage = { cachedInputTokens: 115_456, inputTokens: 1_565, outputTokens: 1_424 };
  const live = run({ status: "running", usage });
  const view = (entries: TranscriptEntry[]) => {
    const [turn] = turns(entries);
    if (!turn) throw new Error("Missing turn");
    return conversationTurn(turn);
  };

  it("keeps the answer being written out of the steps, streamed or recorded", () => {
    const streaming = message({ body: "Here", id: "stream:run-a", streaming: true });
    const recorded = message({ body: "Here it is." });
    for (const answer of [streaming, recorded]) {
      expect(view([live, answer])).toMatchObject({ composing: true, detailed: false, steps: [] });
    }
    // Usage alone is nothing to open, however the turn ended.
    expect(view([run({ replyMessageId: recorded.id, usage }), recorded])).toMatchObject({
      detailed: false,
      reply: recorded,
      steps: [],
    });
  });

  it("offers what came before the answer, and only that", () => {
    const preamble = message({ body: "Let me check." });
    const check = command("ls", { createdAt: at(6), completedAt: null, state: "running" });
    expect(view([live, preamble, check])).toMatchObject({
      detailed: true,
      steps: [preamble, check],
    });

    const answer = message({
      body: "Two files.",
      id: "stream:run-a",
      createdAt: at(7),
      streaming: true,
    });
    const done = { ...check, completedAt: at(4), state: "done" as const };
    expect(view([live, preamble, done, answer]).steps).toEqual([preamble, done]);

    // A second message makes the first one something said on the way.
    const second = message({ body: "Writing it up." });
    expect(view([live, preamble, second]).steps).toEqual([preamble]);
  });

  it("counts thinking and subagents as steps", () => {
    const thinking = reasoning({ completedAt: null, state: "streaming" });
    expect(view([live, thinking])).toMatchObject({ detailed: true, steps: [thinking] });

    const researcher: TranscriptEntry = {
      completedAt: null,
      createdAt: at(2),
      id: "node:researcher",
      effort: null,
      nodeKind: "subagent",
      phaseIndex: null,
      phases: [],
      progress: null,
      kind: "node",
      model: null,
      nodeId: "researcher",
      originCallId: null,
      parentNodeId: null,
      prompt: "Research it.",
      result: null,
      runId: "run-a",
      status: "running",
      title: "researcher",
    };
    expect(view([live, researcher]).detailed).toBe(true);
  });

  it("leaves the Host's reply to name the answer once the Run has ended", () => {
    const summary = message({ body: "Here is the summary." });
    const verify = command("pnpm test");
    expect(view([run({ replyMessageId: summary.id, usage }), summary, verify])).toMatchObject({
      detailed: true,
      reply: summary,
      steps: [verify],
    });

    // Without a reply, what it wrote is among its steps, however it ended.
    const partial = message({ body: "Half an answer" });
    for (const status of ["failed", "interrupted", "completed"] as const) {
      expect(view([run({ status, usage }), partial])).toMatchObject({
        composing: false,
        detailed: true,
        reply: null,
        steps: [partial],
      });
    }
  });

  it("keeps a waiting or stopping turn's last message among its steps", () => {
    const question = message({ body: "Which account?" });
    expect(view([run({ status: "waiting" }), question]).steps).toEqual([question]);
    expect(view([run({ status: "running", stopping: true }), question]).steps).toEqual([question]);
  });
});

/*
 * A conversation while its Run takes the person's next message. What can go
 * wrong: the typing stays above a message that joined the reply in progress,
 * so it reads as if the reply ignores it; an earlier stretch whose step is
 * still running types too, and the reader sees two typing bubbles; the reply
 * an earlier turn already gave stops being a reply once the Run goes on.
 */
describe("a reply that a message joined", () => {
  it("types after the message that joined, and only there", () => {
    const ask = input({ body: "What's on Thursday?", runId: "run-a" });
    const checking = command("calendar", { completedAt: null, state: "running" });
    const joined = input({ body: "Keep it short", runId: "run-a" });
    const groups = groupTranscriptEntries([ask, run({ status: "running" }), checking, joined]);
    expect(shape(groups)).toEqual([
      `message:${ask.id}`,
      { key: "turn:run:run-a", reply: null, run: null, work: [checking.id] },
      `message:${joined.id}`,
      { key: `turn:after:${joined.id}`, reply: null, run: "running", work: [] },
    ]);
    // The message that seeded the Run started it; only the later one joined it.
    expect(
      groups.flatMap((group) => (group.kind === "message" ? [group.joinedRun === true] : [])),
    ).toEqual([false, true]);
    const composing = groups.flatMap((group) =>
      group.kind === "turn" ? [conversationTurn(group.turn).composing] : [],
    );
    expect(composing).toEqual([false, true]);
  });

  // The agent is told, in words meant for it, that its Run was cut off: never its own words.
  it("keeps Opensteer's note to the agent out of the reply it carries on", () => {
    const ask = input({ runId: "run-a" });
    const before = command("sleep", { state: "stopped" });
    const note = message({
      author: { cause: "run-recovery", kind: "platform" },
      messageKind: "continuation",
    });
    const reply = message();
    const recovered = run({ replyMessageId: reply.id, status: "completed" });
    const groups = groupTranscriptEntries([ask, recovered, before, note, reply]);
    expect(shape(groups)).toEqual([
      `message:${ask.id}`,
      { key: "turn:run:run-a", reply: null, run: null, work: [before.id] },
      `message:${note.id}`,
      { key: `turn:${reply.id}`, reply: reply.id, run: "completed", work: [reply.id] },
    ]);
  });

  it("starts a Run on Opensteer's note when that is what woke it", () => {
    const note = message({
      author: { cause: "usage-limit-recovery", kind: "platform" },
      messageKind: "continuation",
    });
    const reply = message();
    const woken = run({ replyMessageId: reply.id, status: "completed" });
    const [first, turn] = groupTranscriptEntries([note, woken, reply]);
    expect(first).toMatchObject({ entry: { id: note.id }, kind: "message" });
    expect(first).not.toHaveProperty("joinedRun");
    expect(turn).toMatchObject({ kind: "turn", turn: { reply: { id: reply.id } } });
  });
});

/*
 * Activity: what a reply did, opened on request. What can go wrong: the
 * header opens an older reply while one is being written; the steps a Run
 * took before a message joined it are lost because they sit in a stretch with
 * no reply; a reply's Activity includes the reply itself or another reply's
 * steps; a link to a step finds no reply to open.
 */
describe("conversation Activity", () => {
  const firstAsk = input({ body: "What's on Thursday?", runId: "run-a" });
  const firstThought = reasoning();
  const firstLookup = command("calendar thursday");
  const firstReply = message({ body: "Design review at 2." });
  const secondAsk = input({ body: "Draft a note to Maya", runId: "run-b" });
  const preamble = message({ body: "Drafting it now.", runId: "run-b" });
  const drafting = command("draft", {
    createdAt: at(6),
    completedAt: null,
    runId: "run-b",
    state: "running",
  });
  const firstRun = run({ replyMessageId: firstReply.id });
  const answered = [firstAsk, firstRun, firstThought, firstLookup, firstReply];
  const secondRun = run({ id: "run:run-b", runId: "run-b", status: "running" });

  it("opens on the reply in progress, and on the latest reply once there is none", () => {
    const live = groupTranscriptEntries([...answered, secondAsk, secondRun, preamble, drafting]);
    const now = conversationActivityTurn(live, { kind: "latest" });
    expect(now).toMatchObject({ key: "turn:run:run-b", live: true, reply: null });
    expect(now?.steps.map(({ id }) => id)).toEqual([preamble.id, drafting.id]);

    const idle = groupTranscriptEntries(answered);
    const latest = conversationActivityTurn(idle, { kind: "latest" });
    expect(latest).toMatchObject({ key: "turn:run:run-a", live: false, reply: firstReply });
    expect(latest?.steps.map(({ id }) => id)).toEqual([firstThought.id, firstLookup.id]);
  });

  it("opens one reply's own steps by its turn, and nothing for a turn it does not hold", () => {
    const groups = groupTranscriptEntries([...answered, secondAsk, secondRun, preamble, drafting]);
    const chosen = conversationActivityTurn(groups, { key: "turn:run:run-a", kind: "turn" });
    expect(chosen?.steps.map(({ id }) => id)).toEqual([firstThought.id, firstLookup.id]);
    expect(chosen?.turn.reply).toBe(firstReply);
    expect(conversationActivityTurn(groups, { kind: "run", runId: "run-a" })).toEqual(chosen);
    expect(conversationActivityTurn(groups, { kind: "run", runId: "missing-run" })).toBeNull();
    expect(conversationActivityTurn(groups, { key: "turn:gone", kind: "turn" })).toBeNull();
    expect(conversationActivityTurn([], { kind: "latest" })).toBeNull();
  });

  it("gathers a reply's steps from every stretch of its Run since the reply before it", () => {
    const before = command("calendar");
    const joined = input({ body: "Keep it short", runId: "run-a" });
    const after = command("draft");
    const reply = message({ body: "Here it is." });
    const groups = groupTranscriptEntries([
      firstAsk,
      run({ replyMessageId: reply.id }),
      before,
      joined,
      after,
      reply,
    ]);
    const viaReply = conversationActivityTurn(groups, { key: `turn:${after.id}`, kind: "turn" });
    const viaEarlier = conversationActivityTurn(groups, { key: "turn:run:run-a", kind: "turn" });
    expect(viaReply?.steps.map(({ id }) => id)).toEqual([before.id, after.id]);
    expect(viaEarlier?.key).toBe(viaReply?.key);
    expect(viaReply?.reply).toBe(reply);

    // A mid-run direct message stands on its own while the reply's Activity still gathers all steps.
    const direct = message({ body: "Murat's draft.", direct: true });
    const withDirect = groupTranscriptEntries([
      firstAsk,
      run({ replyMessageId: reply.id }),
      before,
      direct,
      after,
      reply,
    ]);
    expect(withDirect.map((group) => group.kind)).toEqual(["message", "turn", "message", "turn"]);
    expect(
      conversationActivityTurn(withDirect, { kind: "latest" })?.steps.map(({ id }) => id),
    ).toEqual([before.id, after.id]);
  });

  it("finds the reply whose Activity holds a message said on the way", () => {
    const onTheWay = message({ body: "Checking your calendar." });
    const groups = groupTranscriptEntries([
      firstAsk,
      run({ replyMessageId: firstReply.id }),
      onTheWay,
      firstLookup,
      firstReply,
    ]);
    expect(conversationTurnRevealing(groups, onTheWay.id)).toBe("turn:run:run-a");
    // The reply itself is in the conversation; nothing needs opening for it.
    expect(conversationTurnRevealing(groups, firstReply.id)).toBeNull();
    expect(conversationTurnRevealing(groups, "message-elsewhere")).toBeNull();
  });

  it("types once, in the reply at work, when a waiting message is drawn after it", () => {
    const waiting = input({ body: "And Friday?", runId: null });
    const groups = groupTranscriptEntries([firstAsk, secondRun, drafting, waiting]);
    expect(groups.at(-1)).toMatchObject({ kind: "message" });
    expect(threadActivityIndicator("working", { conversation: true, groups })).toBeNull();
  });
});

describe("workSummary", () => {
  it.each(["queued", "starting", "running", "waiting"] as const)(
    "only holds queued activity behind a paused queue (%s)",
    (status) => {
      const entries = [run({ status })];
      const paused = groupTranscriptEntries(entries, { inputQueuePaused: true })[0];
      const resumed = groupTranscriptEntries(entries, { inputQueuePaused: false })[0];
      expect(paused?.kind).toBe("turn");
      expect(resumed?.kind).toBe("turn");
      if (paused?.kind !== "turn" || resumed?.kind !== "turn") throw new Error("Missing turn");
      expect(turnState(paused.turn)).toBe(
        status === "queued" ? "settled" : status === "waiting" ? "waiting" : "live",
      );
      expect(conversationTurn(paused.turn).composing).toBe(
        status === "starting" || status === "running",
      );
      if (status === "queued") {
        expect(workSummary(paused.turn)).toBeNull();
        expect(turnState(resumed.turn)).toBe("live");
        expect(conversationTurn(resumed.turn).composing).toBe(true);
      }
    },
  );

  // The ways it could fail: the line repeating the live row's words; a clock
  // with nothing to count from; a turn that is not working said to be.
  it("says it is working, since when, and otherwise why it is not", () => {
    const live = run({ status: "running" });
    const turn = (entries: TranscriptEntry[]): Turn => turns([live, ...entries])[0]!;

    expect(workSummary(turn([]))).toEqual({
      label: "Working",
      since: live.createdAt,
      state: "live",
      working: true,
    });
    expect(workSummary(turns([{ ...live, startedAt: at(2) }])[0]!)?.since).toBe(at(2));
    // A stretch a message opened in a Run under way counts from that message.
    const steer = message({
      author: { displayName: "Owner", kind: "human", principalId: "user:user-1" },
      createdAt: at(40),
      id: "steer",
      messageKind: "input",
    });
    expect(
      workSummary(turns([{ ...live, startedAt: at(2) }, command("ls"), steer]).at(-1)!),
    ).toEqual({ label: "Working", since: at(40), state: "live", working: true });
    const thinking = reasoning({ completedAt: null, createdAt: at(3), state: "streaming" });
    const running = command("pnpm test", { completedAt: null, createdAt: at(6), state: "running" });
    // The clock counts from the Run's start, not its first step, so it never
    // jumps back when that step lands.
    expect(workSummary(turn([]))?.since).toBe(at(0));
    expect(workSummary(turn([thinking, running]))).toEqual({
      label: "Working",
      since: at(0),
      state: "live",
      working: true,
    });
    expect(
      workSummary(turn([command("ls"), message({ id: "stream:run-a", streaming: true })]))?.label,
    ).toBe("Working");
    expect(workSummary(turns([run({ status: "starting" })])[0]!)).toEqual({
      label: "Starting",
      state: "live",
    });
    expect(workSummary(turns([run({ status: "waiting" })])[0]!)).toEqual({
      label: "Waiting for you",
      state: "waiting",
    });
    expect(workSummary(turns([run({ status: "running", stopping: true })])[0]!)).toEqual({
      label: "Stopping",
      state: "stopping",
    });
    expect(
      workSummary(
        turns([run({ background: true, status: "running" }), node({ nodeKind: "task" })])[0]!,
      ),
    ).toEqual({ label: "Background · 1 task", state: "live" });

    // Every other surface still says what the agent is doing, in its live line's words.
    expect(liveWords(turn([]))).toBe("Working");
    expect(liveWords(turn([thinking]))).toBe("Thinking");
    expect(liveWords(turn([thinking, running]))).toBe("Running a command");
    expect(
      liveWords(
        turn([
          tool({
            arguments: { command: "pnpm test", description: "Run the unit tests." },
            completedAt: null,
            state: "running",
            tool: { name: "Bash", namespace: "claude" },
          }),
        ]),
      ),
    ).toBe("Run the unit tests");
    expect(liveWords(turn([command("ls"), message({ id: "stream:run-a", streaming: true })]))).toBe(
      "Writing",
    );
  });

  it("says only how long the work took once settled", () => {
    const summary = workSummary(
      turns([
        run(),
        reasoning(),
        command("ls", { completedAt: at(20) }),
        command("pnpm test", { isError: true, state: "failed" }),
        tool({ arguments: { file_path: "a.ts" }, tool: { name: "Read", namespace: "claude" } }),
        tool({ arguments: { file_path: "b.ts" }, tool: { name: "Edit", namespace: "claude" } }),
        tool({ arguments: { file_path: "b.ts" }, tool: { name: "Write", namespace: "claude" } }),
        tool({ arguments: { query: "x" }, tool: { name: "WebSearch", namespace: "claude" } }),
        message(),
      ])[0]!,
    );
    expect(summary).toEqual({ label: "Worked for 20s", state: "settled" });
  });

  // A turn that only answered once drew a bare "Thought" under its reply.
  it("has no status line for a turn that settled on its reply alone", () => {
    const reply = message();
    for (const status of ["completed", "failed", "interrupted"] as const) {
      expect(workSummary(turns([run({ replyMessageId: reply.id, status }), reply])[0]!)).toBeNull();
    }
    expect(
      workSummary(turns([run({ replyMessageId: reply.id }), reasoning(), reply])[0]!)?.label,
    ).toBe("Thought for 3s");
    expect(workSummary(turns([run({ endedAt: at(9), startedAt: at(1) })])[0]!)?.label).toBe(
      "Worked for 8s",
    );
    expect(workSummary(turns([run()])[0]!)?.label).toBe("Worked");
  });

  it("only offers activity for reasoning that can be read or fetched", () => {
    const reply = message();
    const answered = (previewTruncated: boolean) =>
      turns([
        run({ replyMessageId: reply.id }),
        reasoning({ text: "  ", previewTruncated }),
        reply,
      ])[0]!;
    expect(turnFolds(answered(false))).toBe(false);
    expect(workSummary(answered(false))).toBeNull();
    expect(turnFolds(answered(true))).toBe(true);
  });

  // The ways it could fail: a decision made long after the Run ended counted as
  // work; the time an engine stood waiting on a live Request counted as work;
  // two waits at once taken off twice.
  it("does not count the time a person took to decide", () => {
    const decidedHoursLater = new Date(Date.UTC(2026, 7, 16, 12, 17, 0)).toISOString();
    expect(
      workSummary(
        turns([
          run(),
          reasoning(),
          command("ls", { completedAt: at(5) }),
          request({ createdAt: decidedHoursLater, requestKind: "plugin.account" }),
        ])[0]!,
      )?.label,
    ).toBe("Worked for 5s");

    const approved = request({ createdAt: at(32), waitedSince: at(2) });
    const waitedOnce = [run(), reasoning(), command("pnpm publish", { completedAt: at(40) })];
    expect(workSummary(turns([...waitedOnce, approved])[0]!)?.label).toBe("Worked for 10s");
    expect(
      workSummary(
        turns([...waitedOnce, approved, request({ createdAt: at(35), waitedSince: at(10) })])[0]!,
      )?.label,
    ).toBe("Worked for 7s");
  });

  it("summarizes deferred work accurately including long runs, thinking-only folds, and spawn-tool anchors", () => {
    const start = "2026-08-16T10:00:00.000Z";
    const end = "2026-08-16T11:10:00.000Z";
    const reply = message({ createdAt: end, id: "long-reply" });
    const foldedTool = tool({
      completedAt: "2026-08-16T10:00:05.000Z",
      createdAt: start,
      deferredWork: { endedAt: end, itemCount: 84, startedAt: start },
      id: "tool:anchor",
    });
    const longTurn = turns([run({ replyMessageId: reply.id }), foldedTool, reply])[0]!;
    expect(longTurn.deferredWork).toEqual([
      { endedAt: end, itemCount: 84, itemId: "tool:anchor", startedAt: start },
    ]);
    expect(turnFolds(longTurn)).toBe(true);
    expect(workSummary(longTurn)).toEqual({ label: "Worked for 1h 10m", state: "settled" });

    const foldedThought = reasoning({
      completedAt: "2026-08-16T10:00:05.000Z",
      createdAt: start,
      deferredWork: {
        endedAt: "2026-08-16T10:00:45.000Z",
        itemCount: 15,
        onlyThinking: true,
        startedAt: start,
      },
      id: "thought:anchor",
    });
    const thoughtTurn = turns([run({ replyMessageId: reply.id }), foldedThought, reply])[0]!;
    expect(workSummary(thoughtTurn)).toEqual({ label: "Thought for 45s", state: "settled" });

    // Even when a subagent spawn tool is hidden from visible work steps, its deferredWork anchor survives.
    const spawnCallId = "call-spawn";
    const spawnTool = tool({
      callId: spawnCallId,
      createdAt: start,
      deferredWork: { endedAt: end, itemCount: 20, startedAt: start },
      id: "tool:spawn",
    });
    const childNode: TranscriptEntry = {
      completedAt: end,
      createdAt: start,
      effort: null,
      id: "node:1",
      kind: "node",
      model: null,
      nodeId: "node_1",
      nodeKind: "subagent",
      originCallId: spawnCallId,
      parentNodeId: null,
      phaseIndex: null,
      phases: [],
      progress: null,
      prompt: "Research",
      result: null,
      runId: "run-a",
      status: "completed",
      title: "Research",
    };
    const parent = run({ replyMessageId: reply.id });
    const entries = [parent, spawnTool, childNode, reply];
    const spawnTurn = turns(entries)[0]!;
    expect(spawnTurn.work.some((entry) => entry.id === spawnTool.id)).toBe(false);
    expect(spawnTurn.deferredWork).toEqual([
      { endedAt: end, itemCount: 20, itemId: "tool:spawn", startedAt: start },
    ]);
    const [original] = groupTranscriptEntries(entries);
    const [appended] = groupTranscriptEntries([...entries, input({ runId: null })]);
    expect(sameTranscriptGroup(original!, appended!)).toBe(true);
    const [changed] = groupTranscriptEntries([
      parent,
      { ...spawnTool, deferredWork: { itemCount: 21 } },
      childNode,
      reply,
    ]);
    expect(sameTranscriptGroup(original!, changed!)).toBe(false);
  });
});

describe("a task's turn", () => {
  // The ways it could fail: a live turn hiding the steps between what the agent
  // says; a settled turn running what it said on the way into its answer, or
  // hiding the answer; a reader's choice not holding; a reply alone growing a
  // "Worked" line.
  it("tells its story in order while live, then folds to its last word", () => {
    const note = message({ body: "Checking tonight first.", id: "note" });
    const reply = message({ body: "Dhamaka has 9:45.", id: "reply" });
    const working = turns([
      run({ status: "running" }),
      note,
      command("ls", { completedAt: null, state: "running" }),
    ])[0]!;
    expect(turnFolds(working)).toBe(true);
    expect(turnOpen(working, null)).toBe(true);
    expect(turnOpen(working, false)).toBe(false);
    expect(turnWords(working)).toEqual([note]);
    expect(workSummary(working)?.label).toBe("Working");

    const answered = turns([run({ replyMessageId: "reply" }), note, command("ls"), reply])[0]!;
    expect(turnOpen(answered, null)).toBe(false);
    expect(turnOpen(answered, true)).toBe(true);
    expect(turnWords(answered)).toEqual([reply]);
    expect(workSummary(answered)?.label).toBe("Worked for 4s");

    // A Run that ended without naming a reply still leaves its last word in view.
    const failed = turns([run({ status: "failed" }), note, command("ls")])[0]!;
    expect(turnWords(failed)).toEqual([note]);

    const unproven = activityFeedPresentation(
      run({
        error: {
          code: "execution_termination_unproven",
          message: "The Runner could not verify that all Run processes stopped.",
          retryable: false,
        },
        status: "failed",
      }),
    );
    expect(unproven.label).toBe("Couldn’t confirm this stopped");
    expect(unproven.detail).toContain("may still be running on that device");
    expect(unproven.icon).toBe("stop");
    expect(unproven.marker).toBe("stopped");

    const retired = activityFeedPresentation(
      run({
        interruptedCause: "engine-retired",
        status: "interrupted",
      }),
    );
    expect(retired.label).toBe("Run cut short");
    expect(retired.detail).toContain(
      "end its shared engine to make sure another task had stopped; it will start again when work next needs it",
    );
    expect(retired.icon).toBe("stop");
    expect(retired.marker).toBe("stopped");

    const lost = activityFeedPresentation(
      run({ status: "interrupted", interruptedCause: "lease-lost" }),
    );
    expect(lost.label).toBe("Run interrupted");
    expect(lost.detail).toContain("Send a message to continue.");
    expect(lost.marker).toBe("stopped");

    const stopped = activityFeedPresentation(run({ status: "interrupted" }));
    expect(stopped.label).toBe("Run stopped.");
    expect(stopped.detail).toBe("");
    expect(stopped.marker).toBe("stopped");

    const joined = groupTranscriptEntries([
      run({ status: "running" }),
      command("ls"),
      input({ body: "Check tonight first." }),
    ]).find((group) => group.kind === "turn");
    if (joined?.kind !== "turn") throw new Error("Missing turn");
    expect(joined.turn.continued).toBe(true);
    expect(turnFolds(joined.turn)).toBe(true);

    // The intermediate text folds even if the provider emitted no tools.
    const spoken = turns([run({ replyMessageId: "reply" }), note, reply])[0]!;
    expect(turnFolds(spoken)).toBe(true);
    expect(turnWords(spoken)).toEqual([reply]);
    expect(workSummary(spoken)?.label).toMatch(/^Worked/u);
  });
});

describe("Opensteer's own steps", () => {
  const opensteer = (name: string, args: Record<string, unknown> = {}) =>
    toolPresentation(tool({ arguments: args, tool: { name, namespace: "opensteer" } }));

  it.each([
    [{ kind: "computer", computerId: "dev_1", access: "apps" }, "Asked for computer access"],
    [
      { kind: "computer", computerId: "dev_1", access: "full_disk_access" },
      "Asked for full access to a Mac",
    ],
    [{ kind: "app", app: "Slack", access: "read-write" }, "Asked for an app"],
    [{ kind: "phone", computerId: "dev_1", access: "read" }, "Asked for a phone"],
    [{ kind: "data-app", dataApp: "calendar", access: "read" }, "Asked for an app's data"],
    [
      { kind: "plugin-account", pluginId: "gmail", requirement: "google", scope: "user" },
      "Requested a connected account",
    ],
    [{ kind: "browser-profile", name: "Work" }, "Asked for a browser profile"],
    // A kind a newer Home asks for still reads as an ask.
    [{ kind: "something-new" }, "Asked for access"],
  ])("says what access_request asked for, with the agent's reason: %j", (ask, label) => {
    const reason = "Read tomorrow's meetings.";
    expect(opensteer("access_request", { ask, reason })).toMatchObject({
      label,
      hint: reason,
      hintKind: "prose",
      kind: "tool",
    });
  });

  it("keeps a plugin call's model output inside its collapsed body", () => {
    const entry = tool({
      arguments: { calls: { path: "tools.mail.list_messages", input: { query: "mail" } } },
      tool: { namespace: "opensteer", name: "plugin_call" },
      output: { text: "model-only output" },
    });
    expect(toolPresentation(entry)).toMatchObject({
      label: "Called tools.mail.list_messages",
      activeLabel: "Calling plugin tools",
      hint: "",
    });
    expect(toolBody(entry)).toMatchObject({
      collapsed: true,
      argumentsText: JSON.stringify({ query: "mail" }, null, 2),
    });
    expect(activityFeedPresentation(entry).detail).not.toContain("model-only output");
  });

  it("names the exact plugin tool path a call asked for", () => {
    expect(
      opensteer("plugin_call", {
        calls: { path: "tools.gmail.usersMessagesGet", input: { id: "1a18" } },
      }),
    ).toMatchObject({
      label: "Called tools.gmail.usersMessagesGet",
      activeLabel: "Calling plugin tools",
      hint: "",
    });
    expect(opensteer("plugin_describe", { paths: ["tools.gmail.usersMessagesGet"] })).toMatchObject(
      { label: "Read plugin tools" },
    );
  });

  it("say what an action did, not which tool did it", () => {
    expect(opensteer("opensteer_task_update", { title: "Tonight" })).toMatchObject({
      hint: "Tonight",
      hintKind: "prose",
      label: "Renamed a task",
    });
    expect(opensteer("opensteer_task_update", { done: false }).label).toBe("Reopened a task");
    expect(opensteer("opensteer_automation_control", { action: "pause_all" }).label).toBe(
      "Changed an automation",
    );
    expect(opensteer("opensteer_task_send").label).toBe("Sent to a task");
  });
});

describe("workRows", () => {
  // The ways it could fail: steps of one kind merged into one row; a tab moved
  // into a step's row; a row renamed while the turn streams; a thought with
  // nothing in it left as a blank row.
  it("draws one row for each thing the turn did, where it happened", () => {
    const opening = reasoning();
    const first = command("ls");
    const second = command("pwd", { isError: true, state: "failed" });
    const tab = page("tab", "westelm.com");
    const note = message({ body: "Page control is off; reading the public page." });
    const decided = request();
    const task = node({ nodeKind: "task", title: "Dev server" });
    const helper = node({ title: "Audit the layout" });
    const rows = workRows([
      opening,
      first,
      second,
      tab,
      note,
      decided,
      reasoning({ text: "  " }),
      task,
      helper,
    ]);
    expect(rows.map((row) => row.key)).toEqual([
      `reasoning:${opening.id}`,
      `step:${first.id}`,
      `step:${second.id}`,
      `place:${tab.id}`,
      `note:${note.id}`,
      `step:${decided.id}`,
      `subagent:${task.id}`,
      `subagent:${helper.id}`,
    ]);
    expect(rows.map((row) => row.kind)).toEqual([
      "reasoning",
      "step",
      "step",
      "place",
      "note",
      "step",
      "task",
      "subagent",
    ]);
    expect(rows[1]).toMatchObject({
      entry: first,
      head: { errors: 0, icon: "terminal", label: "Ran a command", tone: "done" },
    });
    expect(rows[2]).toMatchObject({ head: { errors: 1, tone: "error" } });
    expect(rows[5]).toMatchObject({ head: { label: "Run pnpm test", tone: "decided" } });
    expect(rows[6]).toMatchObject({ head: { label: "Dev server", tone: "running" } });
    expect(rows[7]).toMatchObject({ head: { label: "Subagent: Audit the layout" } });
  });

  it("keeps a row's key as its step runs, finishes and has more after it", () => {
    const running = command("pnpm test", { completedAt: null, state: "running" });
    const done = { ...running, completedAt: at(9), state: "done" as const };
    const [streaming] = workRows([running]);
    const [settled] = workRows([done, command("ls"), message()]);
    expect(streaming?.key).toBe(settled?.key);
  });
});

describe("a turn's trace", () => {
  const live = (entries: TranscriptEntry[]): Turn =>
    turns([run({ status: "running" }), ...entries])[0]!;
  const settled = (entries: TranscriptEntry[]): Turn => turns([run(), ...entries])[0]!;
  const trace = (turn: Turn) => turnTrace(workRows(turn.work), turn);

  // The ways it could fail: the same work drawn flat or folded depending on
  // what came before it; a stretch of one wrapped in a group of one; a note or
  // a subagent's card folded away with the steps around it.
  it("folds a stretch of two or more rows into a group, and draws a stretch of one as itself", () => {
    const note = message({ body: "Checking the cart first." });
    const entries = [
      reasoning(),
      command("ls"),
      note,
      command("pnpm test"),
      node({ completedAt: at(4), status: "completed" }),
      tool({ arguments: { file_path: "a.ts" }, tool: { name: "Read", namespace: "claude" } }),
      command("pnpm lint"),
      message(),
    ];
    const items = trace(settled(entries));
    expect(traceShape(items)).toEqual([
      { group: ["reasoning", "step"], summary: "Ran 1 command" },
      "note",
      "step",
      "subagent",
      { group: ["step", "step"], summary: "Read 1 file and ran 1 command" },
      "note",
    ]);
    // Prose before the work changes nothing: the same stretch reads the same.
    expect(traceShape(trace(settled(entries.slice(3))))).toEqual(traceShape(items.slice(2)));
    // A group is named by its first row, so it holds as the stretch grows,
    // and its item carries that row's key, which no other item does.
    expect(items[0]).toMatchObject({
      group: { key: `group:reasoning:${entries[0]!.id}` },
      key: `reasoning:${entries[0]!.id}`,
    });
    // Rows drawn without a turn — a subagent's steps, a reply's Activity — read the same.
    expect(traceShape(turnTrace(workRows(entries), null))).toEqual(traceShape(items));
  });

  it("keeps the stretch under way a group that says what it is doing", () => {
    const thought = reasoning({
      completedAt: null,
      state: "streaming",
      text: "**Discounts must apply before tax**\n\nChecking the cart total.",
    });
    const tests = tool({
      arguments: { command: "pnpm test", description: "Run the cart tests." },
      completedAt: null,
      state: "running",
      tool: { name: "Bash", namespace: "claude" },
    });
    // One running step is a group already, so its key holds as the stretch
    // grows, and its item's key is the step's, so settling into that step's
    // row is the same item.
    const [alone] = trace(live([tests]));
    expect(alone).toMatchObject({
      key: `step:${tests.id}`,
      kind: "group",
      group: { live: { head: { label: "Run the cart tests", tone: "running" }, thought: null } },
    });
    const [thinking] = trace(live([thought, tests]));
    expect(thinking).toMatchObject({
      key: `reasoning:${thought.id}`,
      group: {
        live: {
          head: { label: "Run the cart tests", tone: "running" },
          thought: "Discounts must apply before tax",
        },
      },
    });
    // A thought arriving after a step is what it is doing now.
    const [arriving] = trace(live([command("ls"), { ...thought, id: "later-thought" }]));
    expect(arriving).toMatchObject({
      group: {
        live: {
          head: { label: "Discounts must apply before tax", tone: "running" },
          thought: null,
        },
      },
    });
    // Between steps it is thinking, never a step it already finished, with
    // its latest thought above.
    const [between] = trace(
      live([
        { ...thought, completedAt: at(1), id: "earlier-thought", state: "done" },
        command("ls"),
      ]),
    );
    expect(between).toMatchObject({
      group: {
        live: {
          head: { label: "Thinking", tone: "running" },
          thought: "Discounts must apply before tax",
        },
      },
    });
    // Only thinking, the live row is the thought, in its own words.
    const [only] = trace(live([thought]));
    expect(only).toMatchObject({
      group: {
        live: {
          head: { icon: "asterisk", label: "Discounts must apply before tax" },
          thought: null,
        },
        summary: "Thought",
      },
    });
    // Thoughts that have ended, and nothing since: thinking still, with the last one above it.
    const [after] = trace(live([{ ...thought, completedAt: at(2), state: "done" }]));
    expect(after).toMatchObject({
      group: {
        live: { head: { label: "Thinking" }, thought: "Discounts must apply before tax" },
      },
    });
    // Settled, a stretch of one is its row again, and no group is live.
    const finished = settled([command("ls")]);
    expect(traceShape(trace(finished))).toEqual(["step"]);
    expect(
      trace(settled([command("ls"), command("pwd")])).every(
        (item) => item.kind !== "group" || item.group.live === null,
      ),
    ).toBe(true);
    // Rows drawn without a turn are live when their caller says so.
    expect(turnTrace(workRows([tests]), null, { active: true })).toMatchObject([
      { group: { live: { head: { label: "Run the cart tests" } } } },
    ]);
  });

  // The ways it could fail: a dev server left running named as what the agent
  // is doing for the rest of the turn; a turn that is waiting or stopping
  // still shimmering its last step.
  it("never reads a background task, or a turn that is not working, as work under way", () => {
    const server = node({ nodeKind: "task", title: "pnpm dev" });
    const [beside] = trace(live([server, command("ls")]));
    expect(beside).toMatchObject({ group: { live: { head: { label: "Thinking" } } } });
    const thought = reasoning({
      completedAt: null,
      id: "arriving",
      state: "streaming",
      text: "**Checking tax**",
    });
    const [thinking] = trace(live([server, command("ls"), thought]));
    expect(thinking).toMatchObject({
      group: { live: { head: { label: "Checking tax", tone: "running" }, thought: null } },
    });

    for (const turn of [
      turns([run({ status: "waiting" }), command("ls"), command("pwd")])[0]!,
      turns([run({ status: "running", stopping: true }), command("ls"), command("pwd")])[0]!,
      turns([run({ background: true, status: "running" }), command("ls"), server])[0]!,
    ])
      expect(trace(turn)).toMatchObject([{ group: { live: null }, kind: "group" }]);
    // A reply's Activity leaves the reply out: while it is written, these steps are not what the agent is doing.
    const writing = live([command("ls"), command("pwd"), message({ streaming: true })]);
    expect(turnTrace(workRows(conversationTurn(writing).steps), writing)).toMatchObject([
      { group: { live: null }, kind: "group" },
    ]);
    // One row of a turn that is not working is its row, as when it has settled.
    expect(traceShape(trace(turns([run({ status: "waiting" }), command("ls")])[0]!))).toEqual([
      "step",
    ]);
  });

  it("ends a live trace that is doing nothing visible with Thinking", () => {
    expect(traceShape(trace(live([])))).toEqual([{ thinking: "Thinking" }]);
    expect(traceShape(trace(live([command("ls"), message()])))).toEqual([
      "step",
      "note",
      { thinking: "Thinking" },
    ]);
    // A reply being written, or a stretch under way, is the end already.
    expect(traceShape(trace(live([message({ id: "stream:run-a", streaming: true })])))).toEqual([
      "note",
    ]);
    expect(trace(live([command("ls")])).at(-1)?.kind).toBe("group");
    // A visible group already says how many are at work, even if the last one settled.
    const waiting = trace(live([message(), node(), node(), node({ status: "completed" })]));
    expect(waiting.at(-1)).toMatchObject({ kind: "row", row: { kind: "subagent" } });
    expect(trace(live([node({ status: "completed" })])).at(-1)).toMatchObject({
      label: "Thinking",
    });
    // A background task runs on by itself.
    expect(
      trace(live([message(), node(), node({ nodeKind: "task", title: "pnpm dev" })])).at(-1),
    ).toMatchObject({ group: { live: { head: { label: "Waiting on 1 subagent" } } } });
    // A step finished after the subagent started does not hide that it waits on it.
    expect(trace(live([message(), node(), command("ls")])).at(-1)).toMatchObject({
      group: { live: { head: { label: "Waiting on 1 subagent" } } },
    });
    // Subagents drawn beside the rows are counted with those among them.
    expect(
      turnTrace(workRows([message()]), null, { active: true, waitingOn: 2 }).at(-1),
    ).toMatchObject({ label: "Waiting on 2 subagents" });
    // The status line says why a turn is not working; nothing here repeats it.
    for (const turn of [
      turns([run({ status: "waiting" }), message()])[0]!,
      turns([run({ status: "running", stopping: true }), message()])[0]!,
      turns([run({ status: "queued" })])[0]!,
      turns([run({ status: "starting" })])[0]!,
      turns([
        run({ background: true, status: "running" }),
        message(),
        node({ nodeKind: "task" }),
      ])[0]!,
    ])
      expect(trace(turn).some((item) => item.kind === "thinking")).toBe(false);
    expect(trace(settled([message()])).some((item) => item.kind === "thinking")).toBe(false);
    expect(turnTrace(workRows([message()]), null, { active: true }).at(-1)?.kind).toBe("thinking");
    expect(turnTrace(workRows([message()]), null).at(-1)?.kind).toBe("row");
  });

  it("counts a stretch's failures", () => {
    const failed = command("ls", { isError: true, state: "failed" });
    expect(onlyGroup([failed, command("pwd")]).errors).toBe(1);
    expect(onlyGroup([failed, { ...failed, id: "tool:again" }]).errors).toBe(2);
  });
});

describe("a stretch's sentence", () => {
  const read = (path: string) =>
    tool({ arguments: { file_path: path }, tool: { name: "Read", namespace: "claude" } });
  const grep = (pattern: string) =>
    tool({ arguments: { pattern }, tool: { name: "Grep", namespace: "claude" } });
  const opensteer = (name: string) => tool({ tool: { name, namespace: "opensteer" } });
  const browse = (text: string) => command(`"$OPENSTEER_BROWSER_HARNESS" --tab "$TAB_ID" ${text}`);

  it("says what the code work did, leading with what changed things", () => {
    expect(onlyGroup([read("a.ts"), read("b.ts"), grep("cart"), grep("tax")])).toMatchObject({
      icon: "file",
      summary: "Read 2 files and searched code 2 times",
    });
    // A file read twice is one file.
    expect(onlyGroup([read("a.ts"), read("a.ts"), grep("cart")]).summary).toBe(
      "Read 1 file and searched code once",
    );
    expect(
      onlyGroup([
        read("a.ts"),
        grep("cart"),
        tool({ arguments: { file_path: "b.ts" }, tool: { name: "Edit", namespace: "claude" } }),
        command("pnpm test"),
        command("pnpm lint"),
      ]),
    ).toMatchObject({
      icon: "pencil",
      summary: "Edited 1 file, ran 2 commands and took 2 other actions",
    });
  });

  it("says what the web work did", () => {
    expect(
      onlyGroup([
        tool({
          arguments: { query: "cart tax" },
          tool: { name: "WebSearch", namespace: "claude" },
        }),
        tool({ arguments: { query: "vat" }, tool: { name: "WebSearch", namespace: "claude" } }),
        tool({
          arguments: { url: "https://example.com" },
          tool: { name: "WebFetch", namespace: "claude" },
        }),
      ]),
    ).toMatchObject({ icon: "globe", summary: "Searched the web 2 times and read 1 web page" });
  });

  it("names the sites a browser stretch used", () => {
    const westElm = page("west", "www.westelm.com");
    const ikea = page("ikea", "ikea.com");
    const group = onlyGroup([westElm, browse("one"), ikea, browse("two"), westElm]);
    expect(group).toMatchObject({ icon: "browser", summary: "Used westelm.com and ikea.com" });
    expect(group.places).toEqual([westElm, ikea]);
    expect(
      onlyGroup([page("a", "a.com"), page("b", "b.com"), page("c", "c.com"), browse("one")])
        .summary,
    ).toBe("Used a.com, b.com and 1 more");
    expect(onlyGroup([browse("one"), browse("two")]).summary).toBe("Used the browser");
    expect(onlyGroup([westElm, browse("one"), command("pnpm test")]).summary).toBe(
      "Used westelm.com and ran 1 command",
    );
  });

  it("names the apps and the computer Computer use worked in", () => {
    const notes = {
      app: "Notes",
      bundleId: "com.apple.Notes",
      computer: "Alex's MacBook Pro",
      runnerId: mockComputerUseSlack.runnerId,
    };
    expect(
      onlyGroup([
        computerStep("observe"),
        computerStep("act"),
        computerStep("observe", { place: notes, output: { text: result(null, { app: "Notes" }) } }),
      ]),
    ).toMatchObject({ icon: "laptop", summary: "Used Slack and Notes on Alex's MacBook Pro" });
    const mini = {
      ...mockComputerUseSlack,
      computer: "Mac mini",
      runnerId: DeviceIdSchema.parse(createId("runner")),
    };
    expect(onlyGroup([computerStep("observe"), computerStep("act", { place: mini })]).summary).toBe(
      "Used Slack on Alex's MacBook Pro and Slack on Mac mini",
    );
  });

  it("names the apps an integration stretch used", () => {
    const call = (integration: string) =>
      tool({
        tool: { name: "plugin_call", namespace: "opensteer" },
        arguments: { calls: { path: "tools.app.read", input: {} } },
        integration: {
          account: "Work",
          computerApp: null,
          effect: "read",
          integration,
          operation: { name: "app.read", title: "Get message" },
        },
      });
    expect(onlyGroup([call("Gmail"), call("Gmail"), call("Calendar")])).toMatchObject({
      icon: "puzzle",
      summary: "Used Gmail and Calendar",
    });
    const unresolved = tool({
      tool: { name: "plugin_call", namespace: "opensteer" },
      arguments: { calls: { path: "tools.mail.read", input: {} } },
    });
    expect(onlyGroup([unresolved, unresolved]).summary).toBe("Called 2 plugin tools");
    expect(
      onlyGroup([
        tool({
          tool: { name: "plugin_search", namespace: "opensteer" },
          arguments: { query: "x" },
        }),
        call("Gmail"),
      ]).summary,
    ).toBe("Looked up tools once and used Gmail");
  });

  it("says a stretch that only thought, and how long when that says something", () => {
    expect(
      onlyGroup([
        reasoning({ completedAt: at(3), createdAt: at(0) }),
        reasoning({ completedAt: at(6), createdAt: at(3) }),
      ]),
    ).toMatchObject({ icon: "asterisk", summary: "Thought for 6s" });
    expect(
      onlyGroup([
        reasoning({ completedAt: at(1), createdAt: at(0) }),
        reasoning({ completedAt: at(2), createdAt: at(1) }),
      ]).summary,
    ).toBe("Thought");
    // Thoughts beside steps are not counted.
    expect(onlyGroup([reasoning(), command("ls")]).summary).toBe("Ran 1 command");
  });

  it.each(["cancelled", "withdrawn"])("does not count a %s approval as answered", (status) => {
    const requestId = createId("request");
    const entry = transcriptCard({
      id: `request:${requestId}`,
      requestId,
      kind: "request",
      requestKind: "harness.approval",
      createdAt: at(2),
      position: "1",
      revision: "2",
      isTurnStart: false,
      runId: createId("run"),
      attemptId: createId("runAttempt"),
      nodeId: null,
      view: { status, title: "Run a command" },
    });
    if (entry?.kind !== "request") throw new Error("Expected a receipt");
    expect(onlyGroup([command("ls"), entry]).summary).toBe("Ran 1 command and made 1 request");
    expect(activityStepHead(entry)).toMatchObject({ icon: "stop", tone: "stopped" });
  });

  it("counts everything else as other actions, and says one by itself", () => {
    expect(
      onlyGroup([
        command("pnpm test"),
        command("pnpm lint"),
        read("a.ts"),
        opensteer("tab_open"),
        opensteer("send_to_person"),
        request(),
      ]).summary,
    ).toBe("Ran 2 commands, read 1 file and took 3 other actions");
    expect(onlyGroup([command("ls"), opensteer("send_to_person")]).summary).toBe(
      "Ran 1 command and sent a message",
    );
    expect(onlyGroup([opensteer("tab_open"), opensteer("tab_list")]).summary).toBe(
      "Took 2 actions",
    );
    expect(onlyGroup([request(), request()]).summary).toBe("Answered 2 requests");
    // Waiting on, reading or stopping a subagent is not running another one.
    const codex = (name: string) => tool({ tool: { name, namespace: "codex.collaboration" } });
    const managing = onlyGroup([codex("wait"), codex("close_agent"), command("ls")]);
    expect(managing.summary).toBe("Took 2 actions and ran 1 command");
    expect(managing.rows.map((row) => (row.kind === "step" ? row.head.label : null))).toEqual([
      "Waited on subagents",
      "Stopped a subagent",
      "Ran a command",
    ]);
    expect(
      onlyGroup([tool({ tool: { name: "Task", namespace: "claude" } }), command("ls")]).summary,
    ).toBe("Ran 1 subagent and ran 1 command");
    expect(
      onlyGroup([node({ nodeKind: "task", title: "Dev server" }), node({ nodeKind: "task" })])
        .summary,
    ).toBe("Ran 2 background tasks");
    // A task's title, or a Request's, is a name and not a thing done: one is counted too.
    expect(
      onlyGroup([command("ls"), node({ nodeKind: "task", title: "GitHub sync" })]).summary,
    ).toBe("Ran 1 command and ran 1 background task");
    expect(onlyGroup([command("ls"), request()]).summary).toBe(
      "Ran 1 command and answered 1 request",
    );
  });
});

describe("a thought's row", () => {
  // The ways it could fail: a thought read as "Thought for 6s" instead of what
  // was thought; a heading's Markdown left in the line; a blank row.
  it("says the thought, and is titled by how long it took once opened", () => {
    const [codex] = workRows([
      reasoning({
        completedAt: at(6),
        text: "**Tracing the tax rule**\n\nDiscounts must apply before tax.",
      }),
    ]);
    expect(codex).toMatchObject({
      head: { detail: "", duration: "6s", icon: "asterisk", label: "Tracing the tax rule" },
    });
    const [plain] = workRows([
      reasoning({ text: "Discounts must apply before tax. Then the shipping." }),
    ]);
    expect(plain).toMatchObject({
      head: { duration: null, label: "Discounts must apply before tax.", tone: "done" },
    });
    // A thought with nothing to read yet draws no row; one cut off by the Run reads as done.
    const streaming = reasoning({ completedAt: null, state: "streaming", text: "" });
    expect(workRows([streaming])).toEqual([]);
    const arriving = { ...streaming, text: "Discounts must apply before tax." };
    expect(workRows([arriving])).toMatchObject([{ head: { tone: "running" } }]);
    expect(workRows([arriving], { active: false })).toMatchObject([{ head: { tone: "done" } }]);
    expect(workRows([reasoning({ previewTruncated: true, text: "" })])).toMatchObject([
      { head: { label: "Thought", tone: "done" } },
    ]);

    expect(thoughtTitle(streaming)).toBe("Thinking");
    expect(thoughtTitle(streaming, { active: false })).toBe("Thought");
    expect(thoughtTitle(reasoning({ completedAt: at(6), createdAt: at(0) }))).toBe(
      "Thought for 6s",
    );
    expect(thoughtTitle(reasoning({ completedAt: at(3), createdAt: at(0) }))).toBe("Thought");
  });
});

describe("a step's duration", () => {
  it("shows from five seconds, and never while the step runs", () => {
    const head = (overrides: Partial<ToolEntry>) =>
      activityStepHead(command("pnpm test", overrides));
    expect(head({ completedAt: at(5), createdAt: at(1) }).duration).toBeNull();
    expect(head({ completedAt: at(6), createdAt: at(1) }).duration).toBe("5s");
    expect(head({ completedAt: at(30), createdAt: at(1) }).duration).toBe("29s");
    expect(head({ completedAt: null, createdAt: at(1), state: "running" }).duration).toBeNull();
  });
});

describe("passwordsSetupOffer", () => {
  const site = "https://brex.com";
  const signIn = (result: unknown, runId = "run-a") =>
    tool({
      arguments: { site },
      output: { text: JSON.stringify(result) },
      runId,
      tool: { name: "saved_login_request", namespace: "opensteer" },
    });
  const notSetUp = { reason: "passwords-not-set-up", site, status: "unavailable" };
  const offer = (entries: Parameters<typeof groupTranscriptEntries>[0]) =>
    passwordsSetupOffer(groupTranscriptEntries(entries))?.site ?? null;

  it.each(["no-saved-card", "passwords-off", "passwords-not-set-up"])(
    "offers card setup for %s until a later outcome or human message",
    (reason) => {
      const card = (result: unknown) =>
        tool({
          arguments: { site },
          output: { text: JSON.stringify(result) },
          tool: { name: "card_request", namespace: "opensteer" },
        });
      const unavailable = card({ status: "unavailable", site, reason });
      const ready = card({
        status: "ready",
        site,
        cardRef: "crd_" + "a".repeat(32),
        brand: "Visa",
        lastFour: "4242",
      });
      expect(passwordsSetupOffer(groupTranscriptEntries([unavailable, run()]))).toMatchObject({
        site,
        credential: "card",
      });
      expect(
        passwordsSetupOffer(groupTranscriptEntries([unavailable, run({ status: "running" })])),
      ).toBeNull();
      expect(passwordsSetupOffer(groupTranscriptEntries([unavailable, ready, run()]))).toBeNull();
      expect(
        passwordsSetupOffer(groupTranscriptEntries([unavailable, run(), input({ runId: null })])),
      ).toBeNull();
    },
  );

  it("offers Passwords once the agent stops, from a saved login that found it not set up", () => {
    expect(offer([signIn(notSetUp), message(), run()])).toBe(site);
    expect(offer([signIn(notSetUp), run({ status: "running" })])).toBeNull();
  });

  it("keeps the offer through a turn the Host resumed, until the person speaks", () => {
    const first = [signIn(notSetUp), message(), run()];
    const resumed = [
      message({ id: "resumed", runId: "run-b" }),
      run({ id: "run:run-b", runId: "run-b" }),
    ];
    expect(offer([...first, ...resumed])).toBe(site);
    expect(offer([...first, input({ runId: null }), ...resumed])).toBeNull();
  });

  it("leaves it to the latest saved login, and a repeat changes nothing", () => {
    const requestId = createId("request");
    const ready = { status: "ready", site, loginRef: `lgn_${"0".repeat(32)}`, account: "t•••" };
    const replay = signIn({ status: "pending", site, requestId, replayed: true });
    expect(offer([signIn(notSetUp), replay, run()])).toBe(site);
    expect(offer([signIn(notSetUp), signIn(ready), run()])).toBeNull();
    expect(offer([signIn({ reason: "busy", site, status: "unavailable" }), run()])).toBeNull();
  });

  it("never offers Passwords from copied Chrome cookies", () => {
    const chrome = tool({
      arguments: { site },
      output: {
        text: JSON.stringify({ reason: "chrome-signed-out", site, status: "unavailable" }),
      },
      tool: { name: "chrome_cookies_request", namespace: "opensteer" },
    });
    expect(offer([chrome, run()])).toBeNull();
  });

  it.each([
    [{ reason: "no-saved-login", site, status: "unavailable" }, "no-login"],
    [{ reason: "passwords-off", site, status: "unavailable" }, "off"],
  ])("offers what Passwords still needs, once set up: %j", (result, need) => {
    expect(passwordsSetupOffer(groupTranscriptEntries([signIn(result), run()]))).toEqual({
      credential: "login",
      need,
      site,
    });
  });
});

/*
 * How a sign-in step could mislead the reader:
 * - a declined or unavailable result reads as done (a check, tone done, or "Done");
 * - copied cookies read as a confirmed sign-in;
 * - a result the client cannot read, or an error, reads as done;
 * - a pending result reads as done;
 * - its words differ from the Request card's for the same outcome.
 */
describe("sign-in steps", () => {
  const githubSite = "https://github.com";
  const step = (
    name: "saved_login_request" | "chrome_cookies_request",
    result: unknown,
    overrides: Partial<ToolEntry> = {},
  ) =>
    tool({
      arguments: { reason: "Download the invoice", sessionId: "bss_1", site: githubSite },
      output: { text: JSON.stringify(result) },
      tool: { name, namespace: "opensteer" },
      ...overrides,
    });
  const head = (entry: ToolEntry) => {
    const { detail, icon, label, tone } = activityStepHead(entry);
    return { detail, icon, label, status: toolStatusLabel(entry), tone };
  };

  it("says a saved login is ready, and copied cookies only as copied", () => {
    expect(
      head(
        step("saved_login_request", {
          status: "ready",
          site: githubSite,
          loginRef: `lgn_${"0".repeat(32)}`,
          account: "t•••@github.com",
        }),
      ),
    ).toEqual({
      detail: "As t•••@github.com",
      icon: "check-circle",
      label: "Ready to sign in to github.com",
      status: "Done",
      tone: "done",
    });
    expect(
      head(
        step("chrome_cookies_request", {
          status: "copied",
          site: githubSite,
          sourceName: "Work",
          profileName: null,
        }),
      ),
    ).toMatchObject({
      detail: "From Work",
      label: "Copied your Chrome sign-in for github.com",
      tone: "done",
    });
  });

  it.each([
    [
      "saved_login_request",
      { reason: "needs-approval", site: githubSite, status: "unavailable" },
      "Couldn’t use a saved login for github.com",
      "A task or automation can’t ask you to allow a sign-in",
    ],
    [
      "saved_login_request",
      { reason: "session-closed", site: githubSite, status: "unavailable" },
      "Couldn’t use a saved login for github.com",
      "The agent’s browser closed",
    ],
    [
      "chrome_cookies_request",
      { reason: "chrome-signed-out", site: githubSite, status: "unavailable" },
      "Couldn’t copy your Chrome sign-in for github.com",
      "Chrome isn’t signed in to github.com",
    ],
  ] as const)("never reads %s %o as done", (name, result, label, detail) => {
    expect(head(step(name, result))).toEqual({
      detail,
      icon: "alert-circle",
      label,
      status: "Didn’t sign in",
      tone: "stopped",
    });
  });

  it("says a decline as the card does, and a pending call as waiting", () => {
    const requestId = createId("request");
    for (const name of ["saved_login_request", "chrome_cookies_request"] as const)
      expect(head(step(name, { requestId, site: githubSite, status: "declined" }))).toMatchObject({
        icon: "alert-circle",
        label: "Not allowed",
        status: "Didn’t sign in",
        tone: "stopped",
      });
    expect(
      head(
        step("saved_login_request", {
          replayed: false,
          requestId,
          site: githubSite,
          status: "pending",
        }),
      ),
    ).toMatchObject({ icon: "browser", label: "Asked to use your saved login for github.com" });
    expect(
      head(
        step("chrome_cookies_request", {
          replayed: false,
          requestId,
          site: githubSite,
          status: "pending",
        }),
      ),
    ).toMatchObject({ icon: "browser", label: "Asked to copy your Chrome sign-in for github.com" });
  });

  it("never reads unreadable output, an error or a running call as done", () => {
    expect(
      head(step("saved_login_request", { site: githubSite, status: "signed-in" })),
    ).toMatchObject({
      icon: "browser",
      label: "Tried to sign in to github.com",
    });
    expect(
      head(
        step(
          "saved_login_request",
          { status: "ready", site: githubSite, loginRef: `lgn_${"0".repeat(32)}`, account: "t" },
          { isError: true, state: "failed" },
        ),
      ),
    ).toMatchObject({ label: "Tried to sign in to github.com", tone: "error" });
    expect(
      head(
        step("chrome_cookies_request", null, {
          completedAt: null,
          output: undefined,
          state: "running",
        }),
      ),
    ).toMatchObject({ label: "Copying your Chrome sign-in for github.com", tone: "running" });
  });
});

describe("toolPresentation", () => {
  it("reads every engine's shell the same way", () => {
    const presentations = [
      ["codex", "shell"],
      ["claude", "Bash"],
      ["cursor", "shell"],
      ["pi", "bash"],
      ["pi", "powershell"],
      ["opencode", "bash"],
    ].map(([namespace, name]) =>
      toolPresentation(
        tool({ arguments: { command: "pnpm test" }, tool: { name: name!, namespace: namespace! } }),
      ),
    );
    for (const presentation of presentations) {
      expect(presentation).toEqual(presentations[0]);
    }
    expect(presentations[0]).toMatchObject({
      command: "pnpm test",
      hint: "pnpm test",
      icon: "terminal",
      kind: "command",
      label: "Ran a command",
    });
  });

  it("uses the engine's own description of a command", () => {
    expect(
      toolPresentation(
        tool({
          arguments: { command: "cd /repo && pnpm test", description: "run the unit tests." },
          tool: { name: "bash", namespace: "opencode" },
        }),
      ),
    ).toMatchObject({
      activeLabel: "Run the unit tests",
      command: "pnpm test",
      describes: true,
      hint: "pnpm test",
      label: "Run the unit tests",
    });
  });

  it("reads what Codex parsed a command to be", () => {
    const codex = (commandActions: unknown[]): ToolEntry =>
      tool({ arguments: { command: "/bin/zsh -lc 'cat src/a.ts'", commandActions } });

    expect(
      toolPresentation(
        codex([{ command: "cat src/a.ts", name: "a.ts", path: "src/a.ts", type: "read" }]),
      ),
    ).toMatchObject({
      command: "cat src/a.ts",
      hint: "src/a.ts",
      icon: "file",
      kind: "read",
      label: "Read a.ts",
      paths: ["src/a.ts"],
    });
    expect(
      toolPresentation(
        codex([{ command: "rg foo src", path: "src", query: "foo", type: "search" }]),
      ),
    ).toMatchObject({ kind: "search", label: "Searched for foo" });
    expect(
      toolPresentation(codex([{ command: "ls src", path: "src", type: "listFiles" }])),
    ).toMatchObject({ kind: "list", label: "Listed files" });
    // Mixed or unknown parts are a command.
    expect(
      toolPresentation(
        codex([
          { command: "cat a.ts", name: "a.ts", path: "a.ts", type: "read" },
          { command: "pnpm test", type: "unknown" },
        ]),
      ),
    ).toMatchObject({ kind: "command", label: "Ran a command" });
  });

  it("presents fitted tool arguments without losing their meaning", () => {
    const script = `python3 - <<'PY'\n# script head\n${"# process another row\n".repeat(30_000)}print("script tail")\nPY`;
    // Codex joins the command with shlex, which double-quotes a script holding a `'`.
    const wrapped = `/bin/zsh -lc "${script.replace(/[\\"$`]/gu, "\\$&")}"`;
    const codex = (command: string, commandActions: unknown[]): ToolEntry =>
      tool({ arguments: createToolArguments({ command, cwd: "/repo", commandActions }) });
    const fittedCall = codex(wrapped, [{ type: "unknown" }]);
    const fitted = toolPresentation(fittedCall);
    expect(fitted.kind).toBe("command");
    // The row keeps the command's head; the opened step has all the Home kept of it.
    expect(fitted.command?.slice(0, 31)).toBe(script.slice(0, 31));
    expect(fitted.command?.length).toBeLessThanOrEqual(400);
    const opened = toolBody(fittedCall).command;
    expect(opened?.slice(0, 31)).toBe(script.slice(0, 31));
    expect(opened?.endsWith('print("script tail")\nPY')).toBe(true);
    expect(opened).toMatch(/\n… \d+ bytes omitted …\n/u);

    const smallScript = 'python3 -c "print(1)"';
    const generic = toolPresentation(codex(smallScript, [{ type: "unknown" }]));
    expect(generic).toEqual(
      toolPresentation(codex(smallScript, [{ type: "unknown", command: smallScript }])),
    );
    expect(generic).toMatchObject({
      command: smallScript,
      kind: "command",
      label: "Ran a command",
    });

    const write = tool({
      arguments: createToolArguments({
        content: "x".repeat(1_024 * 1_024),
        file_path: "src/report.py",
      }),
      tool: { name: "Write", namespace: "claude" },
    });
    expect(toolPresentation(write)).toMatchObject({
      label: "Edited report.py",
      paths: ["src/report.py"],
    });
    expect(toolBody(write)).toMatchObject({
      argumentsText: "",
      files: [{ path: "src/report.py", removed: 0 }],
    });

    const integration = tool({
      arguments: createToolArguments({
        calls: {
          path: "tools.records.list",
          input: { rows: Array.from({ length: 20_000 }, (_, id) => ({ id })) },
        },
      }),
      tool: { name: "plugin_call", namespace: "opensteer" },
    });
    const input = toolArgumentsText(integration);
    expect(input).toContain('{"id":19999}');
    expect(toolBody(integration).argumentsText).toBe(input);
    expect(input.length).toBeLessThanOrEqual(20_001);
  });

  it("names each engine's file tools by what they do", () => {
    const cases: [string, string, Record<string, unknown>, string][] = [
      ["claude", "Read", { file_path: "a.ts" }, "read"],
      ["cursor", "read", { path: "a.ts" }, "read"],
      ["pi", "read", { path: "a.ts" }, "read"],
      ["opencode", "read", { filePath: "a.ts" }, "read"],
      ["claude", "Grep", { pattern: "x" }, "search"],
      ["cursor", "glob", { globPattern: "*.ts" }, "list"],
      ["pi", "find", { pattern: "*.ts" }, "list"],
      ["codex", "apply_patch", { changes: { "a.ts": {} } }, "edit"],
      ["opencode", "write", { filePath: "a.ts" }, "edit"],
      ["claude", "WebSearch", { query: "opencode" }, "web-search"],
      ["opencode", "webfetch", { url: "https://example.com" }, "web-page"],
      ["claude", "TodoWrite", { todos: [] }, "plan"],
      ["claude", "Task", { description: "Review" }, "delegate"],
    ];
    for (const [namespace, name, args, kind] of cases) {
      expect(toolPresentation(tool({ arguments: args, tool: { name, namespace } })).kind).toBe(
        kind,
      );
    }
    expect(
      toolPresentation(
        tool({
          arguments: { file_path: "src/app.ts" },
          tool: { name: "Edit", namespace: "claude" },
        }),
      ),
    ).toMatchObject({ hint: "src/app.ts", label: "Edited app.ts", paths: ["src/app.ts"] });
  });

  it("tells a Codex page visit from a web search", () => {
    expect(
      toolPresentation(
        tool({
          arguments: {
            action: { type: "openPage", url: "https://en.wikipedia.org/wiki/OpenCode" },
          },
          tool: { name: "web_search", namespace: "codex" },
        }),
      ),
    ).toMatchObject({ hint: "https://en.wikipedia.org/wiki/OpenCode", kind: "web-page" });
    expect(
      toolPresentation(
        tool({
          arguments: { action: { query: "opencode", type: "search" }, query: "opencode" },
          tool: { name: "web_search", namespace: "codex" },
        }),
      ),
    ).toMatchObject({ hint: "opencode", kind: "web-search", label: "Searched the web" });
  });

  it("reads an unknown tool by its own name", () => {
    expect(
      toolPresentation(
        tool({
          arguments: { target: "release" },
          tool: { name: "acme_do_thing", namespace: "future" },
        }),
      ),
    ).toMatchObject({ hint: "release", icon: "sparkles", kind: "tool", label: "Acme do thing" });
    expect(
      toolPresentation(tool({ tool: { name: "list_channels", namespace: "mcp:acme" } })),
    ).toMatchObject({ icon: "puzzle", label: "List channels" });
  });

  it("gives Codex and Claude plan updates the same presentation", () => {
    const codex = tool({
      arguments: { plan: [{ status: "in_progress", step: "Wire the reducer" }] },
      tool: { name: "update_plan", namespace: "codex.dynamic" },
    });
    const claude = tool({
      arguments: { todos: [{ content: "Wire the reducer", status: "in_progress" }] },
      tool: { name: "TodoWrite", namespace: "claude" },
    });
    expect(toolPresentation(codex)).toEqual(toolPresentation(claude));
    expect(toolPresentation(codex)).toMatchObject({
      hint: "Wire the reducer",
      label: "Updated the plan",
    });
  });
});

describe("command rows", () => {
  it("unwraps an argv command too", () => {
    expect(
      toolPresentation(tool({ arguments: { command: ["bash", "-lc", "pnpm build"] } })).command,
    ).toBe("pnpm build");
    expect(toolPresentation(tool({ arguments: { command: ["git", "status"] } })).command).toBe(
      "git status",
    );
    expect(
      toolPresentation(tool({ arguments: { command: ["git", "commit", "-m", "it's done"] } }))
        .command,
    ).toBe(`git commit -m 'it'\\''s done'`);
  });
});

describe("activityStepHead", () => {
  it("offers a browser's surface only once it opened", () => {
    const opened = tool({
      arguments: { fresh: true },
      tool: { name: "browser_session_open", namespace: "opensteer" },
    });
    expect(activityStepHead(opened).surface).toBe("browser");
    expect(
      activityStepHead({ ...opened, completedAt: null, state: "running" }).surface,
    ).toBeUndefined();
    expect(activityStepHead({ ...opened, isError: true, state: "failed" }).surface).toBeUndefined();
  });
  it("never marks a sign-in that did not sign in as done", () => {
    const signIn = {
      requestKind: "browser.password-sign-in" as const,
      title: "Sign in to github.com",
    };
    expect(activityStepHead(request({ ...signIn, succeeded: true })).icon).toBe("check-circle");
    expect(activityStepHead(request({ ...signIn, succeeded: false }))).toMatchObject({
      icon: "alert-circle",
      tone: "stopped",
    });
    // A Request whose answer is only a decision keeps the decided mark.
    expect(activityStepHead(request()).icon).toBe("check-circle");
  });
});

/* ---- Computer use and the integration gateway ---- */

const agent: MessageEntry["author"] = { cause: "test", kind: "platform" };
const slackRun = run({ createdAt: "2026-08-06T23:28:03.500Z", id: "run:run-cu", runId: "run-cu" });

function slackTurn(state: "running" | "settled", entries?: TranscriptEntry[]): Turn {
  const turn = entries ?? mockComputerUseTurn({ agent, runId: "run-cu", state });
  // A completed Run names its reply as the Host does: the last message it wrote.
  const reply = turn.findLast((entry) => entry.kind === "message");
  const [only] = turns([
    state === "running"
      ? { ...slackRun, status: "running" }
      : { ...slackRun, replyMessageId: reply?.id ?? null, status: "completed" },
    ...turn,
  ]);
  if (!only) throw new Error("The Computer use session is one turn");
  return only;
}

/** Each step's row, as label and detail. */
function stepHeads(rows: readonly ReturnType<typeof workRows>[number][]): unknown[] {
  return rows.flatMap((row) =>
    row.kind === "step" ? [{ detail: row.head.detail, label: row.head.label }] : [],
  );
}

function gatewayTools(turn: Turn): ToolEntry[] {
  return turn.work.filter((entry): entry is ToolEntry => entry.kind === "tool");
}

function result(
  performed: readonly string[] | null,
  options: { app?: string; stoppedBecause?: string } = {},
): string {
  return `${formatComputerUseResultHead({
    appName: options.app ?? "Slack",
    elementCount: 214,
    geometry: { height: 904, width: 1440 },
    snapshot: "4cf039beba5b8d92",
    performed,
    stoppedBecause: options.stoppedBecause ?? null,
    truncated: false,
    windowTitle: "general - Slack",
  })}\n[0] window "general - Slack" (0,0 1440×904)`;
}

function computerStep(
  operation: "act" | "observe",
  overrides: Partial<ToolEntry> & { place?: IntegrationCallSubject["computerApp"] } = {},
): ToolEntry {
  const { place, ...rest } = overrides;
  return tool({
    arguments: { arguments: {}, toolRef: mockComputerUseToolRefs[0] },
    integration: mockComputerUseSubject(operation, place ?? mockComputerUseSlack),
    output: { text: result(operation === "observe" ? null : ['Clicked "Save"']) },
    tool: {
      name: operation === "observe" ? "computer.observe" : "computer.act",
      namespace: "opensteer.integrations",
    },
    ...rest,
  });
}

describe("a Computer use turn", () => {
  it("reads the real Slack session as the agent's note, one stretch of work and its reply", () => {
    const turn = slackTurn("settled");
    const items = turnTrace(workRows(turn.work), turn);
    expect(items.map((item) => item.kind)).toEqual(["row", "group", "row"]);
    expect(items[1]).toMatchObject({
      group: {
        errors: 2,
        icon: "laptop",
        summary: "Looked up tools 3 times and used Slack on Alex's MacBook Pro",
      },
    });
    expect(turn.reply).toBe(turn.work.at(-1));
  });

  it("says only how long it worked, however many of its steps failed", () => {
    expect(workSummary(slackTurn("settled"))).toEqual({
      label: "Worked for 1m 22s",
      state: "settled",
    });
  });

  it("never shows an integration reference", () => {
    for (const state of ["running", "settled"] as const) {
      const turn = slackTurn(state);
      const shown = [
        ...workRows(turn.work).flatMap((row) =>
          row.kind === "step" ? [row.head.label, row.head.detail] : [],
        ),
        ...turnTrace(workRows(turn.work), turn).flatMap((item) =>
          item.kind !== "group"
            ? []
            : item.group.live
              ? [item.group.summary, item.group.live.head.label, item.group.live.head.detail]
              : [item.group.summary],
        ),
        ...gatewayTools(turn).flatMap((entry) => {
          const head = activityStepHead(entry);
          const body = toolBody(entry);
          const feed = activityFeedPresentation(entry);
          const presentation = toolPresentation(entry);
          return [
            head.label,
            head.detail,
            presentation.activeLabel,
            presentation.hint,
            body.summary,
            body.argumentsText,
            feed.detail,
          ];
        }),
        workSummary(turn)?.label,
      ];
      for (const text of shown) {
        expect(text).not.toMatch(/igr_|itl_/u);
        for (const reference of mockComputerUseToolRefs) expect(text).not.toContain(reference);
      }
    }
  });

  it("says the live step, and where, while it runs", () => {
    const acting = slackTurn("running");
    const items = turnTrace(workRows(acting.work), acting);
    // The live step says what it is doing, once: the live row says the action
    // and the Mac; the status line only that the turn is working.
    expect(items.at(-1)).toMatchObject({
      kind: "group",
      group: {
        live: { head: { detail: "on Alex's MacBook Pro", label: "Clicking in Slack" } },
      },
    });
    expect(workSummary(acting)).toMatchObject({ label: "Working", state: "live" });
    // The task list still says it in a line of its own.
    expect(liveWords(acting)).toBe("Clicking in Slack on Alex's MacBook Pro");
    // The stretch keeps its key as the turn streams and settles, so a reader's open group stays open.
    const settledTurn = slackTurn("settled");
    expect(items.at(-1)?.key).toBe(turnTrace(workRows(settledTurn.work), settledTurn).at(-2)?.key);

    const settled = mockComputerUseTurn({ agent, runId: "run-cu", state: "settled" });
    const lastLook = settled.at(-2);
    if (lastLook?.kind !== "tool") throw new Error("expected the final observe");
    const looking = slackTurn("running", [
      ...settled.slice(0, -2),
      { ...lastLook, completedAt: null, output: undefined, state: "running" },
    ]);
    expect(turnTrace(workRows(looking.work), looking).at(-1)).toMatchObject({
      group: { live: { head: { label: "Looking at Slack", tone: "running" } } },
    });
    expect(liveWords(looking)).toBe("Looking at Slack on Alex's MacBook Pro");
  });

  it("paints each step by itself, and counts only the ones that failed", () => {
    const stopped = computerStep("act", {
      isError: true,
      output: {
        text: result([], { stoppedBecause: "Another window of this app came to the front." }),
      },
      state: "failed",
    });
    expect(activityStepHead(stopped)).toMatchObject({ errors: 0, tone: "stopped" });
    expect(onlyGroup([computerStep("observe"), stopped]).errors).toBe(0);
    const broken = computerStep("act", {
      isError: true,
      output: { text: "Slack quit." },
      state: "failed",
    });
    expect(activityStepHead(broken)).toMatchObject({ errors: 1, tone: "error" });
    expect(onlyGroup([computerStep("observe"), broken]).errors).toBe(1);
    const [partly] = workRows([
      computerStep("act", {
        isError: true,
        output: {
          text: result(['Clicked "Save"'], {
            stoppedBecause: "Another window of this app came to the front.",
          }),
        },
        state: "failed",
      }),
    ]);
    expect(partly).toMatchObject({
      head: {
        detail: "Slack on Alex's MacBook Pro",
        errors: 0,
        label: 'Clicked "Save", then stopped. Another window of this app came to the front.',
        tone: "stopped",
      },
    });
  });

  it("says where each step happened, and keeps two apps, and one app on two Macs, apart", () => {
    const notes = {
      app: "Notes",
      bundleId: "com.apple.Notes",
      computer: "Alex's MacBook Pro",
      runnerId: mockComputerUseSlack.runnerId,
    };
    const interleaved = workRows([
      computerStep("observe"),
      computerStep("observe", { place: notes, output: { text: result(null, { app: "Notes" }) } }),
      computerStep("act"),
    ]);
    expect(stepHeads(interleaved)).toEqual([
      { detail: "on Alex's MacBook Pro", label: "Looked at Slack" },
      { detail: "on Alex's MacBook Pro", label: "Looked at Notes" },
      { detail: "Slack on Alex's MacBook Pro", label: 'Clicked "Save"' },
    ]);

    const mini = {
      ...mockComputerUseSlack,
      computer: "Mac mini",
      runnerId: DeviceIdSchema.parse(createId("runner")),
    };
    const twoMacs = [
      computerStep("observe"),
      computerStep("act"),
      computerStep("observe", { place: mini }),
      computerStep("act", { place: mini }),
    ];
    expect(stepHeads(workRows(twoMacs)).map((head) => (head as { detail: string }).detail)).toEqual(
      ["on Alex's MacBook Pro", "Slack on Alex's MacBook Pro", "on Mac mini", "Slack on Mac mini"],
    );
    expect(onlyGroup(twoMacs).summary).toBe(
      "Used Slack on Alex's MacBook Pro and Slack on Mac mini",
    );
  });

  it("lets a thought with words in it stand between Computer use steps", () => {
    const first = computerStep("observe");
    const thought = reasoning({ text: "**The Opensteer workspace is index 19**" });
    const rows = workRows([first, thought, computerStep("act"), computerStep("observe")]);
    expect(rows.map((row) => row.kind)).toEqual(["step", "reasoning", "step", "step"]);
    expect(rows[0]?.key).toBe(`step:${first.id}`);
    expect(rows[1]).toMatchObject({ head: { label: "The Opensteer workspace is index 19" } });
  });
});

describe("Computer use on a phone", () => {
  const pixel = { computer: "Pixel 7", runnerId: DeviceIdSchema.parse(createId("runner")) };
  const observation =
    "Observation 4cf039beba5b8d92 of Pixel 7 — 12 elements. Screenshot 1080×2400 px; all coordinates are screenshot pixels.";
  function phoneStep(
    operation: "act" | "observe",
    overrides: Partial<ToolEntry> = {},
    phone = pixel,
  ): ToolEntry {
    return computerStep(operation, {
      integration: {
        ...mockComputerUseSubject(operation),
        computerApp: null,
        phone,
      },
      output: {
        text:
          operation === "observe"
            ? `Looked at Pixel 7\n${observation}`
            : `Tapped "Save".\n${observation}`,
      },
      ...overrides,
    });
  }
  function phoneTurn(entries: ToolEntry[], live = true): Turn {
    const [turn] = turns([run({ status: live ? "running" : "completed" }), ...entries]);
    if (!turn) throw new Error("Expected a phone turn");
    return turn;
  }

  it("names the phone beside each step, and once for a stretch", () => {
    const calls = Array.from({ length: 6 }, () => phoneStep("act"));
    const rows = workRows(calls);
    expect(stepHeads(rows)).toEqual(
      Array.from({ length: 6 }, () => ({ detail: "Pixel 7", label: 'Tapped "Save".' })),
    );
    expect(onlyGroup(calls)).toMatchObject({ icon: "laptop", summary: "Used Pixel 7" });
    expect(toolPresentation(calls[0]!).kind).toBe("computer");
    expect(activityFeedPresentation(calls[0]!).detail).toBe("Pixel 7");
    const live = phoneStep("act", {
      arguments: { arguments: { actions: [{ type: "tap", target: { index: 1 } }] } },
      completedAt: null,
      output: undefined,
      state: "running",
    });
    expect(stepHeads(workRows([live]))).toEqual([{ detail: "Pixel 7", label: "Tapping" }]);
    expect(workSummary(phoneTurn([live]))?.label).toBe("Working");
    expect(liveWords(phoneTurn([live]))).toBe("Tapping on Pixel 7");
    expect(turnComputer(phoneTurn([live]))).toEqual({ action: "Tapping", kind: "phone", ...pixel });
    expect(turnComputer(phoneTurn(calls))).toEqual({ action: "Using", kind: "phone", ...pixel });
    expect(liveWords(phoneTurn(calls))).toBe("Using Pixel 7");
  });

  it.each([
    ["tap", "Tapping"],
    ["longPress", "Pressing"],
    ["swipe", "Swiping"],
    ["drag", "Dragging"],
    ["type", "Typing"],
    ["clear", "Clearing a field"],
    ["navigate", "Navigating"],
    ["launch", "Opening an app"],
    ["scroll", "Scrolling"],
    ["wake", "Waking the screen"],
    ["wait", "Waiting"],
  ])("names a phone %s batch", (type, label) => {
    const entry = phoneStep("act", {
      arguments: { arguments: { actions: [{ type: "wait", ms: 1 }, { type }] } },
      output: undefined,
      state: "running",
    });
    expect(toolPresentation(entry)).toMatchObject({ activeLabel: label, kind: "computer" });
    expect(liveWords(phoneTurn([entry]))).toBe(`${label} on Pixel 7`);
  });

  it("reads observations and act headlines, failures and stops as Computer use", () => {
    const look = phoneStep("observe");
    expect(toolPresentation(look)).toMatchObject({ kind: "computer", label: "Looked at Pixel 7" });
    expect(activityFeedPresentation(look)).toMatchObject({
      label: "Looked at Pixel 7",
      detail: "",
    });
    expect(liveWords(phoneTurn([{ ...look, output: undefined, state: "running" }]))).toBe(
      "Looking at Pixel 7",
    );
    const act = phoneStep("act");
    expect(activityFeedPresentation(act)).toMatchObject({
      label: 'Tapped "Save".',
      detail: "Pixel 7",
    });
    const failed = phoneStep("act", {
      isError: true,
      output: { text: "Phone offline." },
      state: "failed",
    });
    expect(activityStepHead(failed)).toMatchObject({
      label: "Phone offline.",
      detail: "",
      tone: "error",
    });
    expect(turnComputer(phoneTurn([failed]))).toBeNull();
    const stopped = phoneStep("act", { output: undefined, state: "stopped" });
    expect(toolPresentation(stopped).label).toBe("Stopped using Pixel 7");
    const partial = phoneStep("act", {
      isError: true,
      output: {
        text: `${computerUseActHeadline({ performed: ['Tapped "Save"'], stoppedBecause: "Screen changed." })}\n${observation}`,
      },
      state: "failed",
    });
    expect(activityStepHead(partial)).toMatchObject({ errors: 0, tone: "stopped" });
  });

  it("keeps phones with the same name and a Mac in the same turn apart", () => {
    const other = { ...pixel, runnerId: DeviceIdSchema.parse(createId("runner")) };
    const entries = [
      phoneStep("observe"),
      phoneStep("act"),
      phoneStep("observe", {}, other),
      phoneStep("act", {}, other),
      computerStep("observe"),
      computerStep("act"),
    ];
    expect(stepHeads(workRows(entries)).map((head) => (head as { detail: string }).detail)).toEqual(
      ["", "Pixel 7", "", "Pixel 7", "on Alex's MacBook Pro", "Slack on Alex's MacBook Pro"],
    );
    expect(onlyGroup(entries).summary).toBe("Used Pixel 7 and Slack on Alex's MacBook Pro");
  });
});

describe("integration gateway steps", () => {
  const gateway = (name: string, overrides: Partial<ToolEntry> = {}): ToolEntry =>
    tool({ tool: { name, namespace: "opensteer" }, ...overrides });

  const capturedRequest = {
    arguments: {
      integration: "proposed-7ac7ca3ad8eeeedd",
      account: "con_59e71764-5698-405b-a31f-9091abe4eb37",
      access: "read",
      reason:
        "Reconnect this same TMDB account because the single movie-details call failed authorization; I will stop without making another test call.",
    },
    output: {
      text: '{"kind":"integration.access","replayed":false,"requestId":"req_77de1886-077c-48ee-818c-82fe34ead67c","status":"pending"}\nThe user has been asked in Opensteer. This request is durable: continue other useful work or end your turn — a message will arrive on this thread when the user resolves it. Do not submit this request again.',
    },
  } satisfies Partial<ToolEntry>;

  it.each([
    {
      arguments: capturedRequest.arguments,
      name: "app_access_request",
      target: "app access",
    },
    {
      arguments: { catalog: "google-gmail", reason: "Read the requested email." },
      name: "app_access_request",
      target: "app access",
    },
    {
      arguments: {
        app: "com.tinyspeck.slackmacgap",
        reason: "Read the requested Slack message.",
      },
      name: "app_access_request",
      target: "app access",
    },
    {
      arguments: { computerId: "runner_1", reason: "Read the requested app." },
      name: "app_access_request",
      target: "app access",
    },
  ])(
    "labels a request for $target without naming its argument target",
    ({ arguments: args, name, target }) => {
      const entry = gateway(name, { ...capturedRequest, arguments: args });
      const reason = args.reason;
      expect(toolPresentation(entry)).toMatchObject({
        activeLabel: `Requesting ${target}`,
        hint: reason,
        hintKind: "prose",
        kind: "integration-request",
        label: `Requested ${target}`,
      });
      for (const state of ["done", "running", "failed", "stopped"] as const) {
        const request = { ...entry, isError: state === "failed", state };
        expect(activityStepHead(request)).toMatchObject({
          detail: reason,
          errors: state === "failed" ? 1 : 0,
          label: `${state === "running" ? "Requesting" : "Requested"} ${target}`,
          tone: state === "failed" ? "error" : state,
        });
        expect(toolBody(request)).toEqual({
          argumentsText: JSON.stringify(args, null, 2),
          collapsed: true,
          command: null,
          output: state === "running" ? "" : capturedRequest.output.text,
          outputLabel: {
            done: "Output",
            failed: "Error",
            running: "Output so far",
            stopped: "Output before it stopped",
          }[state],
          files: [],
          summary: "",
        });
      }
    },
  );

  it("keeps an unsuccessful plugin call in its own row", () => {
    const failed = gateway("plugin_call", {
      arguments: { calls: { path: "tools.mail.read", input: {} } },
      isError: true,
      state: "failed",
      output: { text: "Unavailable" },
    });
    expect(activityStepHead(failed)).toMatchObject({ errors: 1, tone: "error" });
    expect(toolPresentation(failed)).toMatchObject({ hint: "", label: "Called tools.mail.read" });
    expect(workRows([failed, failed]).map((row) => row.kind)).toEqual(["step", "step"]);
  });

  it("draws each lookup as its own row, and a run of them as one line", () => {
    const lookups = [
      gateway("plugin_search", { arguments: { query: "gmail" } }),
      gateway("plugin_search", { arguments: { query: "calendar" } }),
    ];
    expect(workRows(lookups)).toMatchObject([
      { head: { detail: 'for "gmail"', icon: "puzzle", label: "Found plugin tools" } },
      { head: { detail: 'for "calendar"', icon: "puzzle", label: "Found plugin tools" } },
    ]);
    expect(onlyGroup(lookups)).toMatchObject({
      icon: "puzzle",
      summary: "Looked up tools 2 times",
    });
    expect(
      toolPresentation(gateway("plugin_search", { arguments: { query: "gmail" } })),
    ).toMatchObject({
      activeLabel: "Finding plugin tools",
      hint: 'for "gmail"',
      hintKind: "prose",
      label: "Found plugin tools",
    });
    expect(toolPresentation(gateway("plugin_search", { arguments: {} })).hint).toBe("");
  });

  it("keeps plugin schemas out of the Workspace activity feed", () => {
    const described = gateway("plugin_describe", {
      arguments: { paths: ["tools.mail.read"] },
      output: { text: '{"signature":"private schema"}' },
    });
    expect(toolBody(described)).toMatchObject({ collapsed: true, outputLabel: "Output" });
    expect(activityFeedPresentation(described)).toMatchObject({
      detail: "",
      label: "Read plugin tools",
    });
    expect(activityFeedPresentation(described).detail).not.toContain("private schema");
  });

  it("gives an unknown gateway tool no hint from its arguments", () => {
    expect(
      toolPresentation(
        tool({
          tool: { name: "computer.future", namespace: "opensteer.integrations" },
          arguments: {},
        }),
      ),
    ).toMatchObject({ hint: "", icon: "puzzle", label: "Computer future" });
  });
});

// Failure cases: Host operation names treated as generic tools; outer script counted;
// a step pulled out of its arrival position; computer subject chips/status disappear.
describe("Host-authored computer operations", () => {
  it("recognizes the subject, keeps the outer script compact, and keeps arrival order", () => {
    const operation = tool({
      createdAt: at(2),
      tool: { name: "computer.click", namespace: "opensteer.integrations" },
      integration: mockComputerUseSubject("act"),
      output: { text: 'Clicked "Save"' },
    });
    const outer = tool({
      createdAt: at(0),
      tool: { name: "computer_use", namespace: "opensteer" },
      arguments: { code: "await app('Notes').window().click(1)" },
    });
    expect(toolPresentation(operation).kind).toBe("computer");
    expect(toolPresentation(outer).label).toBe("Ran computer code");
    expect(toolPresentation(outer).kind).not.toBe("computer");
    const groups = groupTranscriptEntries([operation, outer]);
    const turn = groups.find((group) => group.kind === "turn");
    // A step never moves once shown, even when its Host receipt arrived before the
    // engine reported the outer call.
    expect(turn?.kind === "turn" && turn.turn.work.map((entry) => entry.id)).toEqual([
      operation.id,
      outer.id,
    ]);
  });
});

describe("quiet Chat", () => {
  const startedBy = { kind: "platform" as const, cause: "assignment-result" };
  const rows = (entries: TranscriptEntry[], atComputer = false) =>
    conversationRows(groupTranscriptEntries(entries), { live: true, atComputer: () => atComputer });
  it("relays a task's dead end as Chat's reply alone, not the task's report or its finished run", () => {
    const asked = input({ id: "asked", runId: "run-person", position: "1" });
    const started = message({ id: "started", runId: "run-person", position: "2" });
    const report = input({
      id: "report",
      runId: null,
      position: "3",
      body: "I couldn't access your inbox, and the phone is locked.",
      policy: "report",
      author: {
        displayName: "Review recent email",
        kind: "agent",
        runId: createId("run"),
        threadId: createId("thread"),
      },
    });
    const relayed = message({ id: "relayed", runId: "run-relay", position: "4" });
    const entries = [
      asked,
      run({ id: "run:run-person", runId: "run-person", replyMessageId: started.id }),
      started,
      report,
      run({ id: "run:run-relay", runId: "run-relay", startedBy, replyMessageId: relayed.id }),
      relayed,
    ];
    const drawn = rows(entries);
    expect(drawn.map(({ group }) => group.kind)).toEqual(["message", "turn", "turn"]);
    expect(
      drawn.some(({ group }) => group.kind === "message" && group.entry.id === report.id),
    ).toBe(false);
    const relay = drawn[2]?.group;
    expect(relay?.kind === "turn" && conversationTurn(relay.turn).reply?.id).toBe(relayed.id);
    expect(incomingTranscriptMessages(entries, "viewer", true).map(({ id }) => id)).toEqual([
      asked.id,
      started.id,
      relayed.id,
    ]);
  });
  it("does not count hidden automatic inputs as incoming Chat messages", () => {
    const hidden = input({ author: startedBy, position: "10" });
    const entries = [hidden, run({ startedBy })];
    expect(rows(entries)).toHaveLength(0);
    expect(incomingTranscriptMessages(entries, "viewer", true)).toEqual([]);
    expect(incomingTranscriptMessages(entries, "viewer", false)).toEqual([hidden]);
    const reply = message({ id: "reply", position: "11" });
    expect(
      incomingTranscriptMessages(
        [hidden, run({ startedBy, replyMessageId: reply.id }), reply],
        "viewer",
        true,
      ),
    ).toEqual([reply]);
  });
  it("never counts an automatic input as incoming, claimed or joined into a person's turn", () => {
    const unclaimed = input({ author: startedBy, position: "10", runId: null });
    const question = input({ position: "11" });
    const joined = input({ author: startedBy, position: "12" });
    const entries = [unclaimed, question, joined, run()];
    expect(incomingTranscriptMessages(entries, "viewer", true)).toEqual([question]);
    expect(incomingTranscriptMessages(entries, "viewer", false)).toEqual([
      unclaimed,
      question,
      joined,
    ]);
  });
  it("keeps the same drawn row when an older page prepends folded steps", () => {
    const reply = message();
    const completed = run({ replyMessageId: reply.id });
    const step = tool();
    const before = [completed, reply];
    const after = [completed, step, reply];
    const thread = { id: "chat", inputQueuePaused: false, purpose: "voice" as const };
    for (const purpose of ["voice", "task"] as const) {
      const context = { thread: { ...thread, purpose } };
      const keys = drawnTranscriptRowKeys(before, context);
      expect(keys).toHaveLength(1);
      expect(drawnTranscriptRowKeys(after, context)).toEqual(keys);
    }
  });
  it("shows a returning task's silent turn only when it failed, and never types for it", () => {
    for (const status of ["running", "completed", "failed", "interrupted"] as const) {
      const entry = run({ startedBy, status });
      expect(rows([entry]), status).toHaveLength(status === "failed" ? 1 : 0);
      const group = groupTranscriptEntries([entry])[0];
      if (group?.kind === "turn") expect(conversationTurn(group.turn).composing).toBe(false);
    }
  });
  it("keeps the reply, live computer use, human steers and unknown older Hosts", () => {
    const entry = run({ startedBy, replyMessageId: "reply" });
    expect(rows([entry, message({ id: "reply" })])).toHaveLength(1);
    expect(rows([run({ startedBy, status: "running" })], true)).toHaveLength(1);
    expect(rows([input(), run({ startedBy })])).toHaveLength(2);
    expect(rows([run()])).toHaveLength(1);
  });
  it("keeps outcomes when a reloaded page omits the person's steer", () => {
    for (const status of ["completed", "failed", "interrupted"] as const)
      expect(rows([run({ startedBy, personWaiting: true, status })])).toHaveLength(1);
  });
  it("does not invent elapsed time for an older Host", () => {
    expect(silentRunLabel(run({ endedAt: at(60) }))).toBe("Worked");
  });
  it("uses whole Run elapsed time for silent human work", () => {
    expect(silentRunLabel(run({ createdAt: at(60), startedAt: at(0), endedAt: at(60) }))).toBe(
      "Worked for 1m",
    );
  });
});

function delegatedTask(runId: string | null): import("./client.js").AssignmentEntry {
  const id = createId("delegation");
  return {
    kind: "assignment",
    id: "assignment:" + id,
    createdAt: at(0),
    runId,
    assignment: {
      id,
      createdAt: at(0),
      updatedAt: at(1),
      finishedAt: null,
      currentRunId: createId("run"),
      currentRunStatus: "running",
      initialRunId: createId("run"),
      modelLabel: null,
      objectivePreview: "Check",
      origin: "run",
      parentThreadId: createId("thread"),
      resultPreview: null,
      returnStatus: "pending",
      revision: 1,
      status: "open",
      workerThread: {
        id: createId("thread"),
        title: "Research",
        icon: null,
        environmentId: createId("environment"),

        pendingRequests: 0,
        status: "running",
      },
    },
  };
}

describe("task replies", () => {
  const taskGroups = (entries: TranscriptEntry[]) =>
    groupTranscriptEntries(entries, { task: true });
  const readTurns = (entries: TranscriptEntry[]) =>
    taskGroups(entries).flatMap((group) => (group.kind === "turn" ? [group.turn] : []));
  const updates = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      message({ body: "Worker " + index + " finished." }),
    );
  const tasks = Array.from({ length: 5 }, () => delegatedTask("run-a"));
  const initial = message({ body: "Waiting for the results." });
  const start = [run({ replyMessageId: initial.id, endedAt: at(3) }), ...tasks, initial];
  function wake(index: number, overrides: Partial<RunEntry> = {}) {
    const runId = "return-" + index;
    const reply = message({ runId, createdAt: at(60 * index + 64), body: "Result " + index });
    return [
      run({
        runId,
        id: "run:" + runId,
        returnForAssignmentId: tasks[index]!.assignment.id,
        replyMessageId: reply.id,
        createdAt: at(60 * index + 60),
        endedAt: at(60 * index + 64),
        ...overrides,
      }),
      reply,
    ] as const;
  }

  it("joins five completed task returns and excludes the gaps between runs", () => {
    const returns = tasks.flatMap((_, i) => wake(i));
    const entries = [...start, ...returns];
    const groups = taskGroups(entries);
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    if (group.kind !== "turn") throw new Error("Expected response");
    expect(group.key).toBe(taskGroups(start)[0]!.key);
    expect(group.turn.responseRuns).toHaveLength(6);
    expect(group.turn.assignments).toEqual(tasks);
    expect(group.turn.answerId).toBe(returns.at(-1)!.id);
    expect(group.turn.work).toHaveLength(6);
    expect(turnWords(group.turn)).toEqual([returns.at(-1)]);
    expect(workSummary(group.turn)?.label).toBe("Worked for 23s · 5 tasks");
    expect(transcriptRowHolds(group, "run:run-a")).toBe(true);
    expect(transcriptRowHolds(group, "run:return-1")).toBe(true);
    expect(taskGroups(entries)).toBe(groups);
    expect(sameTranscriptGroup(group, taskGroups([...entries])[0]!)).toBe(true);
    expect(sameTranscriptGroup(group, taskGroups(start)[0]!)).toBe(false);
    // Chat and voice keep their original run boundaries.
    expect(groupTranscriptEntries(entries)).toHaveLength(6);
    // Loading the originating run is what proves the otherwise independent returns belong together.
    expect(taskGroups(returns)).toHaveLength(5);
  });

  it("keeps earlier explicit answers through a return and a long expanded trace", () => {
    const report = message({ body: "The first report.", phase: "final_answer" });
    const [returnRun, answer] = wake(0);
    const [turn] = readTurns([
      start[0]!,
      ...tasks,
      report,
      initial,
      returnRun,
      ...updates(35).map((entry) => ({ ...entry, runId: returnRun.runId })),
      answer,
    ]);
    expect(turnWords(turn!)).toEqual([report, answer]);
    expect(turn!.answerId).toBe(answer.id);
    const expanded = traceWindow(turnTrace(workRows(turn!.work, { active: false }), turn!), {
      keep: null,
      showAll: false,
      replyIds: turnReplyIds(turn!),
    });
    expect(expanded.hidden).toBeGreaterThan(0);
    expect(expanded.items[0]).toMatchObject({ row: { entry: report } });
    expect(expanded.items.at(-1)).toMatchObject({ row: { entry: answer } });
  });

  it("keeps reports that ended the launch and an intermediate return, excluding progress replies", () => {
    const report = message({ phase: "final_answer", body: "Finished the first report." });
    const [first, firstReply] = wake(0);
    const followup = { ...firstReply, phase: "final_answer" as const };
    const [second, update] = wake(1);
    const [last, answer] = wake(2);
    const [turn] = readTurns([
      run({ replyMessageId: report.id }),
      ...tasks,
      report,
      first,
      followup,
      second,
      { ...update, phase: "commentary" },
      last,
      ...updates(35).map((entry) => ({ ...entry, runId: last.runId })),
      answer,
    ]);
    expect(turnWords(turn!)).toEqual([report, followup, answer]);
    expect(turnReplyIds(turn!)).toEqual([report.id, followup.id, answer.id]);
    expect(turn!.answerId).toBe(answer.id);
    // A prior run may lack its reply pointer or have it on another page.
    for (const replyMessageId of [null, "not-loaded"]) {
      const [partial] = readTurns([run({ replyMessageId }), ...tasks, report, last, answer]);
      expect(turnWords(partial!)).toEqual([report, answer]);
      expect(partial!.answerId).toBe(answer.id);
    }
  });

  it("retains an unphased report before a return sign-off only when no real work intervenes", () => {
    const report = message({ body: "## Findings\n" + "Supporting evidence. ".repeat(20) });
    const [returnRun, answer] = wake(0);
    const launch = [run({ replyMessageId: report.id }), ...tasks, report];
    const [signoff] = readTurns([...launch, returnRun, answer]);
    expect(turnWords(signoff!)).toEqual([report, answer]);
    const [interim] = readTurns([...launch, returnRun, answer, ...wake(1)]);
    expect(turnWords(interim!)).toEqual([interim!.reply]);
    for (const phase of ["commentary", "partial_answer"] as const) {
      const update = { ...answer, phase };
      const [progress] = readTurns([...launch, returnRun, update]);
      expect(turnWords(progress!)).toEqual([update]);
    }
    const [newWork] = readTurns([...launch, command("build"), command("test"), returnRun, answer]);
    expect(turnWords(newWork!)).toEqual([answer]);
    const question = { ...answer, body: "What should I do next?" };
    expect(turnWords(readTurns([...launch, returnRun, question])[0]!)).toEqual([report, question]);
  });

  it("pins file, page and place messages when opening long work, with the recorded reply last", () => {
    const file = message({
      body: "",
      attachments: [
        { type: "artifact", artifactId: "report", mediaType: "text/plain", name: "report.txt" },
      ],
    });
    const page = message({
      body: "",
      pages: [
        BrowserPageContentPartSchema.parse({
          type: "browser-page",
          sessionId: `bsn_${crypto.randomUUID()}`,
          tabId: "tab-1",
          title: "Docs",
          url: "https://example.com",
        }),
      ],
    });
    const place = message({
      body: "",
      places: [
        {
          type: "phone",
          machineId: DeviceIdSchema.parse(createId("device")),
          name: "Pixel",
          display: "main",
        },
      ],
    });
    const answer = message();
    const [turn] = readTurns([
      run({ replyMessageId: answer.id }),
      file,
      page,
      place,
      ...updates(35),
      answer,
    ]);
    expect(turnWords(turn!)).toEqual([file, page, place, answer]);
    const expanded = traceWindow(turnTrace(workRows(turn!.work, { active: false }), turn!), {
      keep: null,
      showAll: false,
      replyIds: turnReplyIds(turn!),
    });
    expect(expanded.items.slice(0, 3).map((item) => item.kind === "row" && item.row.entry)).toEqual(
      [file, page, place],
    );
    expect(expanded.items.at(-1)).toMatchObject({ row: { entry: answer } });
    expect(expanded.hidden).toBe(35 - traceWindowItems);
    expect(turnReplyIds(turn!)).toEqual([file.id, page.id, place.id, answer.id]);
    expect(turn!.answerId).toBe(answer.id);

    const [late] = readTurns([run({ replyMessageId: answer.id }), file, answer, page]);
    expect(turnReplyIds(late!)).toEqual([file.id, page.id, answer.id]);
  });

  it("does not cross another prompt, unrelated run, unknown task, failure or unfinished return", () => {
    expect(readTurns([...start, input({ runId: null }), ...wake(0)])).toHaveLength(2);
    expect(
      readTurns([...start, ...wake(0, { returnForAssignmentId: createId("delegation") })]),
    ).toHaveLength(2);
    const [other, reply] = wake(0);
    expect(
      readTurns([...start, run({ runId: "other", id: "run:other" }), other, reply]),
    ).toHaveLength(3);
    for (const status of [
      "running",
      "starting",
      "waiting",
      "queued",
      "failed",
      "interrupted",
    ] as const) {
      const turns = readTurns([...start, { ...other, status, replyMessageId: null }, reply]);
      expect(turns).toHaveLength(2);
      if (status !== "failed" && status !== "interrupted")
        expect(turns[1]!.answerId).toBeUndefined();
    }
    expect(readTurns([...start, other, { ...reply, streaming: true }])).toHaveLength(2);
    expect(
      readTurns([start[0]!, ...tasks, { ...initial, streaming: true }, other, reply]),
    ).toHaveLength(2);
  });

  it("uses the recorded reply across steers, late tools, direct notices and hidden same-run returns", () => {
    const [before, after, reply] = updates(3) as [MessageEntry, MessageEntry, MessageEntry];
    const marker: TranscriptEntry = {
      kind: "assignment-return",
      id: "returned",
      assignmentId: tasks[0]!.assignment.id,
      createdAt: at(1),
      runId: "run-a",
      sequence: "1",
    };
    const contents = [
      before,
      input(),
      after,
      marker,
      reply,
      command("cleanup"),
      message({ direct: true }),
    ];
    const active = readTurns([run({ status: "running" }), ...contents]);
    expect(active.every((turn) => !turn.answerId)).toBe(true);
    const settled = readTurns([run({ replyMessageId: reply.id }), ...contents]);
    expect(settled.flatMap((turn) => turn.answerId ?? [])).toEqual([reply.id]);
    expect(settled[1]!.work).toContain(after);
    expect(readTurns([run({ replyMessageId: "not-loaded" }), before])[0]!.answerId).toBeUndefined();
    for (const phase of ["commentary", "partial_answer"] as const) {
      const note = { ...before, phase };
      const [unanswered] = readTurns([run({ replyMessageId: null }), note, command("cleanup")]);
      expect(unanswered!.answerId).toBeUndefined();
      expect(turnReplyIds(unanswered!)).toBeUndefined();
      expect(readTurns([run({ replyMessageId: note.id }), note])[0]!.answerId).toBe(note.id);
    }
  });

  it("only offers the last standalone reply per input, ignoring asynchronous notifications", () => {
    const [a, b, c] = updates(3).map((entry) => ({ ...entry, runId: null })) as [
      MessageEntry,
      MessageEntry,
      MessageEntry,
    ];
    const groups = taskGroups([
      a,
      b,
      message({ direct: true, runId: null }),
      input({ runId: null }),
      c,
    ]);
    expect(groups.flatMap((g) => (g.kind === "message" && g.answer ? [g.entry.id] : []))).toEqual([
      b.id,
      c.id,
    ]);
    expect(
      taskGroups([a, { ...b, streaming: true }]).some((g) => g.kind === "message" && g.answer),
    ).toBe(false);
  });

  it("preserves a substantial report before a short sign-off and gives the sign-off the sole action", () => {
    const report = message({ body: "## Findings\n" + "Supporting evidence. ".repeat(20) });
    const done = message();
    const [turn] = readTurns([
      run({ replyMessageId: done.id }),
      ...updates(3),
      report,
      tool({ tool: { name: "tab_close", namespace: "opensteer" } }),
      done,
    ]);
    expect(turnWords(turn!)).toEqual([report, done]);
    expect(turn!.answerId).toBe(done.id);
    const after = (...work: ReturnType<typeof command>[]) =>
      turnWords(readTurns([run({ replyMessageId: done.id }), report, ...work, done])[0]!);
    expect(after(command("build"))).toEqual([report, done]);
    expect(after(command("build"), command("test"))).toEqual([done]);
    expect(after({ ...command("build"), deferredWork: { itemCount: 13 } })).toEqual([done]);
  });

  it("opens the latest interrupted run, respects manual choices and folds it when another run starts", () => {
    const entries = [run({ status: "interrupted" }), command("build"), ...updates(2)];
    const interrupted = readTurns(entries)[0]!;
    expect(turnOpen(interrupted, null)).toBe(true);
    expect(turnOpen(interrupted, false)).toBe(false);
    const earlier = readTurns([
      ...entries,
      run({ id: "run:b", runId: "b", status: "running" }),
    ])[0]!;
    expect(turnOpen(earlier, null)).toBe(false);
    expect(turnOpen(earlier, true)).toBe(true);
  });

  it("keeps the live clock and the final duration consistent after overlapping questions", () => {
    const waits = [
      request({ waitedSince: at(2), createdAt: at(12) }),
      request({ waitedSince: at(6), createdAt: at(15) }),
    ];
    const [live] = readTurns([run({ status: "running" }), ...waits]);
    const [done] = readTurns([run({ endedAt: at(20), replyMessageId: "reply" }), ...waits]);
    expect(workSummary(live!)?.since).toBe(at(13));
    expect(workSummary(done!)?.label).toBe("Worked for 7s");
  });

  it("uses the full run duration minus the union of time spent waiting for input", () => {
    const reply = message({ createdAt: at(20) });
    const [turn] = readTurns([
      run({ replyMessageId: reply.id, endedAt: at(20) }),
      request({ waitedSince: at(2), createdAt: at(12) }),
      request({ waitedSince: at(6), createdAt: at(15) }),
      reply,
    ]);
    expect(workSummary(turn!)?.label).toBe("Worked for 7s");
  });
});

it("shows only the tasks needing the reader from work nobody waited on", () => {
  const automatic = run({ startedBy: { kind: "platform", cause: "assignment-result" } });
  const task = delegatedTask(automatic.runId);
  for (const origin of ["run", "trigger", "watch"] as const) {
    for (const state of ["running", "completed", "waiting", "failed"] as const) {
      const entry = {
        ...task,
        runId: origin === "run" ? automatic.runId : null,
        assignment: {
          ...task.assignment,
          origin,
          status:
            state === "failed"
              ? ("failed" as const)
              : state === "completed"
                ? ("completed" as const)
                : ("open" as const),
          currentRunStatus: state,
        },
      };
      const groups = groupTranscriptEntries(origin === "run" ? [automatic, entry] : [entry]);
      const rows = conversationRows(groups, {
        atComputer: () => false,
        live: true,
        waitingRequests:
          state === "waiting"
            ? [
                {
                  assignments: [{ id: task.assignment.id }],
                } as import("@opensteer/core").WaitingRequest,
              ]
            : [],
      });
      expect(rows.length, `${origin} ${state}`).toBe(
        state === "waiting" || state === "failed" ? 1 : 0,
      );
    }
  }
  const returning: TranscriptEntry = {
    kind: "assignment-return",
    assignmentId: task.assignment.id,
    createdAt: at(3),
    id: "return",
    runId: automatic.runId,
    sequence: "10",
  };
  const reply = message({ id: "reply" });
  const groups = groupTranscriptEntries(
    [returning, { ...automatic, replyMessageId: reply.id }, reply],
    { assignments: { [task.assignment.id]: task.assignment } },
  );
  const turn = groups.find((group) => group.kind === "turn");
  expect(turn?.turn.source?.task?.workerThread.title).toBe("Research");
  const page = groupTranscriptEntries(
    [
      {
        ...automatic,
        startedBy: {
          kind: "platform",
          cause: "assignment-result",
          referenceId: task.assignment.id,
        },
        replyMessageId: reply.id,
      },
      reply,
    ],
    { assignments: { [task.assignment.id]: task.assignment } },
  );
  expect(page.find((group) => group.kind === "turn")?.turn.source?.task?.workerThread.title).toBe(
    "Research",
  );
});

it("says once that a chat's own Runs keep failing, by the latest while it stands", () => {
  const own = (id: string, end: Partial<RunEntry>) =>
    run({ id: `run:${id}`, runId: id, personWaiting: false, ...end });
  const failed = (id: string, repeated?: true) =>
    own(id, {
      status: "failed",
      error: {
        code: "failed",
        message: "It broke",
        retryable: false,
        ...(repeated && { repeated }),
      },
    });
  const shown = (...entries: RunEntry[]) =>
    conversationRows(groupTranscriptEntries(entries), {
      atComputer: () => false,
      chat: true,
      live: true,
    }).map(({ group }) => (group.kind === "turn" ? group.turn.runId : null));
  const streak = [failed("one"), failed("two", true), failed("three", true)];
  expect(shown(streak[0]!)).toEqual(["one"]);
  expect(shown(...streak)).toEqual(["three"]);
  expect(shown(...streak, own("four", { status: "completed" }))).toEqual(["one"]);
});

it("a human restart or steer keeps automatic work's outcomes, and a report is the agent's", () => {
  for (const status of ["completed", "failed", "interrupted", "running"] as const) {
    const automatic = run({
      status,
      attempt: 2,
      startedBy: { kind: "platform", cause: "assignment-result" },
    });
    const groups = groupTranscriptEntries([automatic, input()]);
    const turn = groups.findLast((group) => group.kind === "turn");
    expect(turn?.turn.personWaiting).toBe(true);
    expect(conversationRows(groups, { live: true, atComputer: () => false })).toHaveLength(2);
  }
  const report = input({
    runId: null,
    author: { kind: "platform", cause: "report" },
    policy: "report",
  });
  expect(
    conversationRows(groupTranscriptEntries([report]), { live: true, atComputer: () => false }),
  ).toEqual([]);
});

it("draws no automatic message, whether it joined a person's Run or started its own", () => {
  const options = { live: false, atComputer: () => false };
  const joined = input({
    id: "joined",
    runId: "run-a",
    author: {
      displayName: "Research",
      kind: "agent",
      runId: createId("run"),
      threadId: createId("thread"),
    },
  });
  const personRun = run({ id: "run-a", status: "running" });
  expect(
    conversationRows(groupTranscriptEntries([personRun, input(), joined]), options).some(
      (row) => row.group.kind === "message" && row.group.entry.id === joined.id,
    ),
  ).toBe(false);
  const seed = input({
    id: "seed",
    runId: "run-a",
    author: { kind: "platform", cause: "assignment-result" },
  });
  const relayed = message({ id: "relayed", runId: "run-a" });
  const automatic = run({
    id: "run-a",
    replyMessageId: relayed.id,
    startedBy: { kind: "platform", cause: "assignment-result" },
  });
  const rows = conversationRows(groupTranscriptEntries([seed, automatic, relayed]), options);
  expect(rows.map((row) => row.group.kind)).toEqual(["turn"]);
});

it("automatic background work has no Chat indicator, while a new human input still does", () => {
  const automatic = run({
    status: "running",
    background: true,
    startedBy: { kind: "platform", cause: "assignment-result" },
  });
  expect(
    threadActivityIndicator("background", {
      conversation: true,
      groups: groupTranscriptEntries([automatic]),
    }),
  ).toBeNull();
  expect(
    threadActivityIndicator("working", {
      conversation: true,
      groups: groupTranscriptEntries([automatic, input({ runId: null })]),
    }),
  ).toEqual({ kind: "typing" });
});

describe("threadWatch", () => {
  const thread = {
    id: "thread-a",
    inputQueuePaused: false,
    status: "running" as const,
    work: idleTaskWork,
  };
  const queued = { createdAt: at(0), id: "run-a", runOrdinal: 1, threadId: "thread-a" };
  const asked = {
    assignments: [],
    request: { originatingThreadId: "thread-a" },
  } as unknown as import("@opensteer/core").WaitingRequest;

  it("says what the Run is doing in its live line's words, and reaches that Run's Stop", () => {
    const clicking = command("open https://example.com", { state: "running" });
    const watch = threadWatch({
      entries: [run({ status: "running" }), clicking],
      runQueue: [
        { ...queued, status: "running" },
        { ...queued, id: "run-other", status: "running", threadId: "thread-b" },
      ],
      thread,
      waitingRequests: [],
    });
    expect(watch).toEqual({
      kind: "working",
      runId: "run-a",
      stopping: false,
      words: toolPresentation(clicking).activeLabel,
    });
  });

  it("says the reader is needed before anything else, even after the Run ended", () => {
    expect(
      threadWatch({
        entries: [],
        runQueue: [],
        thread: { ...thread, status: "idle" },
        waitingRequests: [asked],
      }),
    ).toEqual({ kind: "asking", runId: null, stopping: false });
  });

  it("keeps the Run a question waits in, so the row can stop it as well as answer", () => {
    expect(
      threadWatch({
        entries: [run({ status: "running" })],
        runQueue: [{ ...queued, status: "running" }],
        thread: { ...thread, status: "waiting" },
        waitingRequests: [asked],
      }),
    ).toEqual({ kind: "asking", runId: "run-a", stopping: false });
  });

  it("says nothing for an idle Thread or another Thread's question", () => {
    const other = {
      ...asked,
      request: { originatingThreadId: "thread-b" },
    } as unknown as import("@opensteer/core").WaitingRequest;
    expect(
      threadWatch({
        entries: [run({ status: "running" })],
        runQueue: [{ ...queued, status: "running" }],
        thread: { ...thread, status: "idle" },
        waitingRequests: [other],
      }),
    ).toBeNull();
  });

  it("names a question someone else answers, and a Stop already asked for", () => {
    const base = { entries: [], runQueue: [{ ...queued, status: "waiting" as const }] };
    expect(
      threadWatch({ ...base, thread: { ...thread, status: "waiting" }, waitingRequests: [] }),
    ).toMatchObject({ kind: "working", words: "Waiting on someone" });
    expect(
      threadWatch({
        entries: [run({ status: "running", stopping: true })],
        runQueue: [{ ...queued, status: "running" }],
        thread,
        waitingRequests: [],
      }),
    ).toMatchObject({ runId: "run-a", stopping: true, words: "Stopping" });
  });
});

describe("traceWindow", () => {
  const notes = (count: number) =>
    turnTrace(
      workRows(Array.from({ length: count }, (_, i) => message({ id: `note-${i}` }))),
      null,
    );

  it("keeps the named reply last and outside the step limit even when later steps arrive", () => {
    const items = notes(42);
    const replyIds = ["note-1"];
    const recent = traceWindow(items, { showAll: false, keep: null, replyIds });
    expect(recent.items.at(-1)).toBe(items[1]);
    expect(recent.items.slice(0, -1)).toEqual(items.slice(-traceWindowItems));
    expect(recent.hidden).toBe(11);
    const all = traceWindow(items, { showAll: true, keep: null, replyIds });
    expect(all.items).toEqual([items[0], ...items.slice(2), items[1]]);
    expect(all.hidden).toBe(0);
  });

  it("preserves an earlier kept answer without pulling the hidden window back to mount the whole turn", () => {
    const items = notes(80);
    const recent = traceWindow(items, {
      showAll: false,
      keep: null,
      replyIds: ["note-2", "note-79"],
    });
    expect(recent.items[0]).toBe(items[2]);
    expect(recent.items.at(-1)).toBe(items[79]);
    expect(recent.items).toHaveLength(traceWindowItems + 2);
    expect(recent.hidden).toBe(80 - traceWindowItems - 2);
  });

  it.each(["note-35", "note-5", "unknown"])("keeps %s mounted", (keep) => {
    const items = notes(40);
    const hidden = keep === "note-5" ? 5 : 10;
    expect(traceWindow(items, { showAll: false, keep })).toEqual({
      items: items.slice(hidden),
      hidden,
    });
  });

  // A group is one item, and a step inside it, not only its first, keeps it drawn.
  it("counts a group as one item and keeps one that holds the target", () => {
    const first = tool();
    const target = tool();
    const items = turnTrace(
      workRows([
        message({ id: "before" }),
        first,
        target,
        ...Array.from({ length: 40 }, (_, i) => message({ id: `note-${i}` })),
      ]),
      null,
    );
    expect(items).toHaveLength(42);
    const group = items[1];
    if (group?.kind !== "group") throw new Error("expected a group");
    expect(traceHolds(group, target.id)).toBe(true);
    expect(traceHolds(group.group, first.id)).toBe(true);
    expect(traceHolds(group, "before")).toBe(false);
    expect(traceHolds(items[0]!, "before")).toBe(true);
    expect(traceWindow(items, { showAll: false, keep: target.id })).toEqual({
      items: items.slice(1),
      hidden: 1,
    });
    expect(traceWindow(items, { showAll: false, keep: null }).hidden).toBe(12);
  });

  it.each([0, traceWindowItems - 1, traceWindowItems, traceWindowItems + 1, 1001])(
    "bounds %i items while keeping the last word",
    (count) => {
      const items = notes(count);
      const window = traceWindow(items, { showAll: false, keep: null });
      expect(window.hidden).toBe(Math.max(0, count - traceWindowItems));
      expect(window.items).toEqual(items.slice(-traceWindowItems));
      expect(window.items.at(-1)).toBe(items.at(-1));
      expect(traceWindow(items, { showAll: true, keep: null })).toEqual({ items, hidden: 0 });
    },
  );
});

it("places a direct message between Run stretches and keeps it visible after the Run finishes", () => {
  const before = reasoning({ id: "before" });
  const direct = message({ id: "direct", direct: true, body: "Murat's draft." });
  const after = reasoning({ id: "after" });
  const finalReply = message({ id: "final", body: "Completed the 6:00 PM scan." });
  const finishedRun = run({ replyMessageId: finalReply.id });
  const entries: TranscriptEntry[] = [finishedRun, before, direct, after, finalReply];
  const groups = groupTranscriptEntries(entries);
  expect(groups.map((group) => group.kind)).toEqual(["turn", "message", "turn"]);
  expect(groups[1]).toMatchObject({ key: "direct", entry: direct });
  expect(groups[2]).toMatchObject({ turn: { reply: finalReply, work: [after, finalReply] } });
  expect(conversationTurnRevealing(groups, direct.id)).toBeNull();
  // In conversation view, both the direct message and final reply stay visible, and the turn
  // following the direct message gets a stable key anchored after it.
  const drawn = conversationRows(groups, { live: false, atComputer: () => false });
  expect(drawn.map(({ key, group }) => [key, group.kind])).toEqual([
    ["direct", "message"],
    ["turn:after:direct", "turn"],
  ]);
});

it("shows a turn's reply while its Run goes on, types again when it does, and ends on it", () => {
  const asked = input({ id: "asked", body: "Book dinner" });
  const note = message({ id: "note", body: "Let me look." });
  const said = message({ id: "said", direct: true, body: "I'm on it." });
  const last = message({ id: "last", body: "Table for two at 8." });
  const shown = (state: Partial<RunEntry>, ...more: TranscriptEntry[]) =>
    conversationRows(groupTranscriptEntries([run(state), asked, note, said, ...more]), {
      atComputer: () => false,
      chat: true,
      live: true,
    }).flatMap(({ group }) =>
      group.kind === "message"
        ? [group.entry.body]
        : group.kind === "turn"
          ? [
              conversationTurn(group.turn).composing
                ? "typing"
                : (group.turn.reply?.body ?? "ended"),
            ]
          : [],
    );
  const active = { personWaiting: true, replyMessageId: null, status: "running" } as const;
  expect(shown({ ...active, background: true })).toEqual(["Book dinner", "I'm on it."]);
  expect(shown(active)).toEqual(["Book dinner", "I'm on it.", "typing"]);
  const done = { personWaiting: true, status: "completed" } as const;
  expect(shown({ ...done, replyMessageId: said.id })).toEqual(["Book dinner", "I'm on it."]);
  expect(shown({ ...done, replyMessageId: last.id }, last)).toEqual([
    "Book dinner",
    "I'm on it.",
    "Table for two at 8.",
  ]);
});

it("keeps a program direct message (runId: null) visible in conversations without seeding runless turns", () => {
  const programDirect = input({
    id: "program-direct",
    runId: null,
    direct: true,
    position: "5",
    body: "Price dropped.",
    author: {
      kind: "trigger",
      triggerId: createId("trigger"),
      occurrenceId: createId("triggerOccurrence"),
      source: "schedule",
      displayName: "Price monitor",
    },
  });
  const orphanNote = message({ id: "orphan", runId: null, body: "Standalone." });
  const groups = groupTranscriptEntries([programDirect, orphanNote]);
  expect(groups.map((group) => group.kind)).toEqual(["message", "message"]);
  const drawn = conversationRows(groups, { live: false, atComputer: () => false });
  expect(drawn.map(({ key }) => key)).toEqual(["program-direct", "orphan"]);
  expect(incomingTranscriptMessages([programDirect], "viewer", true)).toEqual([programDirect]);
});

it("observes a direct message beyond the active Run's intermediate message by position", () => {
  const notification = message({ id: "notification", position: "3", direct: true });
  const entries = [
    message({ messageKind: "input", position: "1" }),
    run({ status: "running" }),
    message({ position: "2" }),
    notification,
  ];
  expect(incomingTranscriptMessages(entries, "person", true)).toContain(notification);
  expect(observedPosition(entries, true)).toBe("3");
  expect(observedPosition([...entries, message({ position: "4" })], true)).toBe("3");
  expect(
    observedPosition([...entries, message({ position: "4", direct: true, streaming: true })], true),
  ).toBe("3");
  expect(
    groupTranscriptEntries(entries).some(
      (group) => group.kind === "turn" && group.turn.run?.status === "running",
    ),
  ).toBe(true);
});

describe("page stops", () => {
  const browser = (text: string, overrides: Partial<ToolEntry> = {}) =>
    command(`"$OPENSTEER_BROWSER_HARNESS" --tab "$TAB_ID" ${text}`, overrides);
  const stop = (id: string, tab = "A"): PlaceEntry => ({
    kind: "place",
    id,
    runId: "run-a",
    createdAt: at(1),
    title: tab,
    // A page has a site; only a window or phone place has none.
    site: tab.includes(".") ? `https://${tab}` : `https://${tab.toLowerCase()}.example`,
    tabId: BrowserSurfaceIdSchema.parse(tab),
  });
  // The ways it could fail: a tab moved out of the place it was entered; a
  // stretch named by the browser when it named its sites; mail read through a
  // plugin counted as browser work.
  it("draws each tab where it was entered, and names a stretch by its sites", () => {
    const a = stop("first"),
      b = stop("second", "B"),
      again = stop("third"),
      last = stop("fourth", "B");
    const first = browser("one"),
      second = browser("two"),
      third = browser("three"),
      fourth = browser("four");
    const entries = [a, first, b, second, again, third, last, fourth];
    const rows = workRows(entries);
    expect(rows.map((row) => row.entry)).toEqual(entries);
    expect(rows.map((row) => row.kind)).toEqual([
      "place",
      "step",
      "place",
      "step",
      "place",
      "step",
      "place",
      "step",
    ]);
    const group = onlyGroup(entries);
    expect(group).toMatchObject({
      icon: "browser",
      key: `group:place:${a.id}`,
      summary: "Used a.example and b.example",
    });
    // One mark for each tab, as it was when last entered.
    expect(group.places).toEqual([again, last]);
    const turn = turns([run(), a])[0]!;
    expect(turnOpen(turn, null)).toBe(false);
    expect(turnWords(turn)).toEqual([]);
  });

  it("keeps tabs in arrival order across reasoning, and apart from what the agent says", () => {
    const first = browser("one"),
      a = stop("tail"),
      thought = reasoning(),
      third = browser("three"),
      late = stop("late", "B"),
      said = message();
    expect(workRows([first, a, thought, third, late, said]).map((row) => row.kind)).toEqual([
      "step",
      "place",
      "reasoning",
      "step",
      "place",
      "note",
    ]);
    expect(traceShape(turnTrace(workRows([first, a, thought, third, late, said]), null))).toEqual([
      {
        group: ["step", "place", "reasoning", "step", "place"],
        summary: "Used a.example and b.example",
      },
      "note",
    ]);
    expect(traceShape(turnTrace(workRows([first, said, a]), null))).toEqual([
      "step",
      "note",
      "place",
    ]);
    expect(workRows([a])).toMatchObject([{ kind: "place", entry: a }]);
    // A command that is not browser work says so beside the tab.
    expect(onlyGroup([a, command("echo hello")]).summary).toBe("Used a.example and ran 1 command");
  });

  it("uses site labels, live heads and counts errors across place markers", () => {
    const a = { ...stop("a"), site: "https://www.sofi.com/banking" };
    const b = { ...stop("b", "B"), site: "https://bilt.com/transactions" };
    const first = browser("one", { isError: true, state: "failed" });
    const live = browser("two", { completedAt: null, state: "running" });
    expect(turnTrace(workRows([a, first, b, live]), null, { active: true })).toMatchObject([
      {
        group: {
          errors: 1,
          live: { head: { label: "Using the browser", tone: "running" } },
          summary: "Used sofi.com and bilt.com",
        },
      },
    ]);
    expect(onlyGroup([a, first, b, browser("three")])).toMatchObject({
      errors: 1,
      summary: "Used sofi.com and bilt.com",
    });
  });

  it("draws every integration read as its own row and names the app once", () => {
    const subject: IntegrationCallSubject = {
      account: "Work",
      computerApp: null,
      effect: "read",
      integration: "Gmail",
      operation: { name: "gmail.usersMessagesGet", title: "Get message" },
    };
    const call = (overrides: Partial<ToolEntry> = {}) =>
      tool({
        tool: { name: "plugin_call", namespace: "opensteer" },
        arguments: { calls: { path: "tools.gmail.usersMessagesGet", input: {} } },
        integration: subject,
        ...overrides,
      });
    const first = call(),
      failed = call({ state: "failed", isError: true });
    expect(workRows([first, failed])).toMatchObject([
      { head: { detail: "Gmail · Work", errors: 0, label: "Get message" } },
      { head: { errors: 1, label: "Get message", tone: "error" } },
    ]);
    expect(onlyGroup([first, failed])).toMatchObject({ errors: 1, summary: "Used Gmail" });
    expect(workRows([first, call({ completedAt: null, state: "running" })])[1]).toMatchObject({
      head: { label: "Using Gmail", tone: "running" },
    });
  });

  it("reads a synthetic bills run by what it did, without turning mail into browser work", () => {
    const subject: IntegrationCallSubject = {
      account: "Example",
      computerApp: null,
      effect: "read",
      integration: "Gmail",
      operation: { name: "gmail.messages.get", title: "Get message" },
    };
    const call = (overrides: Partial<ToolEntry> = {}) =>
      tool({
        tool: { name: "plugin_call", namespace: "opensteer" },
        integration: subject,
        ...overrides,
      });
    const work: Turn["work"][number][] = [];
    for (const [block, count] of [12, 7, 25].entries()) {
      for (let i = 0; i < 30; i++) {
        const site = ["bilt.com", "sofi.com", "chase.com"][i % 3]!;
        work.push(
          { ...stop(`visit-${block}-${i}`, site), site: `https://${site}` },
          browser(`page-${i}`),
        );
      }
      for (let i = 0; i < count; i++) {
        if (i === 3) work.push(stop(`mail-place-${block}`, "bilt.com"));
        work.push(call(block === 2 && i === 10 ? { state: "failed", isError: true } : {}));
      }
      if (block === 0)
        work.push(
          call({
            integration: {
              ...subject,
              effect: "write",
              operation: { name: "gmail.messages.send", title: "Send message" },
            },
          }),
        );
      if (block === 1) work.push(message());
    }
    work.push(browser("last"));
    const rows = workRows(work);
    // Nothing is merged, dropped or moved.
    expect(rows.map((row) => row.entry)).toEqual(work);
    for (const row of rows)
      if (row.kind === "step" && row.entry.kind === "tool" && row.entry.integration)
        expect(toolPresentation(row.entry).kind).toBe("integration-call");
    const items = turnTrace(rows, null);
    expect(items.map((item) => item.kind)).toEqual(["group", "row", "group"]);
    expect(items[0]).toMatchObject({
      group: {
        errors: 0,
        places: [
          expect.objectContaining({ site: "https://bilt.com" }),
          expect.anything(),
          expect.anything(),
        ],
        summary: "Used bilt.com, sofi.com and 1 more, and used Gmail",
      },
    });
    expect(items[2]).toMatchObject({
      group: { errors: 1, summary: "Used bilt.com, sofi.com and 1 more, and used Gmail" },
    });
  });

  it("reads harness commands across tabs as browser work, PowerShell included", () => {
    const first = command('"$OPENSTEER_BROWSER_HARNESS" --tab tab-a evaluate');
    const second = command('& $env:OPENSTEER_BROWSER_HARNESS --tab "tab-b" evaluate');
    expect(onlyGroup([first, second, first])).toMatchObject({
      icon: "browser",
      summary: "Used the browser",
    });
    expect(onlyGroup([stop("entered-before"), first]).summary).toBe("Used a.example");
    expect(toolPresentation(second)).toMatchObject({ kind: "browser", hint: "Browser page work" });
  });

  it("keeps run work and reasoning boundaries separate", () => {
    const grouped = turns([
      run(),
      browser("first"),
      run({ id: "run-b" }),
      browser("second", { runId: "run-b" }),
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped.map((turn) => workRows(turn.work).length)).toEqual([1, 1]);
    expect(
      workRows([browser("first"), stop("pending"), reasoning(), browser("second")]).map(
        (row) => row.kind,
      ),
    ).toEqual(["step", "place", "reasoning", "step"]);
  });

  it("keeps a revealed tab drawn, inside its group", () => {
    const grouped = turnTrace(
      workRows([stop("grouped"), browser("one"), ...Array.from({ length: 35 }, () => message())]),
      null,
    );
    expect(grouped).toHaveLength(36);
    expect(traceWindow(grouped, { showAll: false, keep: "grouped" })).toEqual({
      hidden: 0,
      items: grouped,
    });
    expect(traceWindow(grouped, { showAll: false, keep: null }).hidden).toBe(6);
  });
});

it("keeps one maintenance summary for completed, failed and interrupted Runs", () => {
  for (const [status, compaction] of [
    ["completed", "created"],
    ["failed", "failed"],
    ["interrupted", "stopped"],
  ] as const) {
    const entry = run({
      status,
      replyMessageId: null,
      compaction: { status: compaction, reason: "idle" },
    });
    expect(
      conversationRows(groupTranscriptEntries([entry]), {
        live: false,
        atComputer: () => false,
      }).map(({ group }) => group.kind === "turn" && group.turn.run?.compaction),
    ).toEqual([entry.compaction]);
  }
});

describe("ACP engine steps", () => {
  const present = (namespace: string, name: string, args: Record<string, unknown>) =>
    toolPresentation(tool({ arguments: args, tool: { name, namespace } }));

  it("reads Antigravity's native tools and the ACP kinds like every other engine's", () => {
    expect(present("antigravity", "run_command", { command_line: "git status" })).toMatchObject({
      command: "git status",
      kind: "command",
    });
    expect(present("antigravity", "view_file", { absolute_path: "/a/notes.md" })).toMatchObject({
      kind: "read",
      paths: ["/a/notes.md"],
    });
    expect(present("acp", "execute", { command: "pwd" })).toMatchObject({ kind: "command" });
    expect(present("acp", "edit", { path: "/a/b.ts" })).toMatchObject({ kind: "edit" });
  });
});

it("says a Run is restarting only between its attempts", () => {
  expect(isRunRestarting(null)).toBe(false);
  expect(isRunRestarting({ status: "queued" })).toBe(false);
  expect(isRunRestarting({ status: "starting", attempt: 1 })).toBe(false);
  expect(isRunRestarting({ status: "queued", attempt: 2 })).toBe(true);
  expect(isRunRestarting({ status: "starting", attempt: 3 })).toBe(true);
  for (const status of ["running", "waiting", "completed", "failed", "interrupted"] as const)
    expect(isRunRestarting({ status, attempt: 2 })).toBe(false);
});

it("draws nothing for a restarted Run once it runs: its resume note or steer says why", () => {
  const options = { live: false, atComputer: () => false };
  for (const status of ["running", "completed"] as const) {
    const restarted = run({ status, attempt: 2, replyMessageId: null });
    const reply = message({ body: "Here it is." });
    const groups = groupTranscriptEntries([
      input(),
      ...(status === "completed"
        ? [{ ...restarted, replyMessageId: reply.id }, reply]
        : [restarted]),
    ]);
    const turns = conversationRows(groups, options).filter((row) => row.group.kind === "turn");
    // Only a reply of its own gives the turn a row; its attempt number never does.
    expect(turns).toHaveLength(status === "completed" ? 1 : 0);
  }
});

describe("multi-answer retention on settled turns", () => {
  const longAnswer =
    "Across recent threads, builders split writing and reviewing across different model families to break self-preference bias, run isolated git worktrees per agent, and cap automated review loops to avoid drift.";

  it("retains an explicit final_answer on completed, interrupted, failed, and steered stretches", () => {
    for (const status of ["completed", "interrupted", "failed"] as const) {
      const first = message({ id: "m1", body: longAnswer, phase: "final_answer" });
      const work = tool();
      const tail = message({ id: "m2", body: "Stopped after checking hooks." });
      const runEntry = run({
        status,
        replyMessageId: status === "completed" ? tail.id : null,
      });
      const [group] = groupTranscriptEntries([runEntry, first, work, tail]);
      expect(group?.kind).toBe("turn");
      if (group?.kind !== "turn") continue;
      expect(group.turn.answers?.map((m) => m.id)).toEqual(["m1"]);
      expect(turnWords(group.turn).map((entry) => entry.id)).toEqual(["m1", "m2"]);
      expect(conversationTurn(group.turn).answers.map((m) => m.id)).toEqual(["m1"]);
      expect(conversationTurn(group.turn).steps.map((entry) => entry.id)).not.toContain("m1");
    }

    // Earlier steered stretch has run === null: still retains explicit final_answer when settled.
    const first = message({ id: "s1", body: longAnswer, phase: "final_answer" });
    const mid = message({ id: "s2", body: "Paused before user steer." });
    const steer = input({ id: "u2", body: "Wait, also check mobile." });
    const finalReply = message({ id: "s3", body: "Checked mobile too." });
    const doneRun = run({ status: "completed", replyMessageId: finalReply.id });
    const groups = groupTranscriptEntries([doneRun, first, mid, steer, finalReply]);
    const earlierStretch = groups.find((group) => group.kind === "turn" && group.turn.run === null);
    expect(earlierStretch?.kind).toBe("turn");
    if (earlierStretch?.kind === "turn") {
      expect(earlierStretch.turn.answers?.map((m) => m.id)).toEqual(["s1"]);
      expect(turnWords(earlierStretch.turn).map((entry) => entry.id)).toEqual(["s1", "s2"]);
    }
  });

  it("keeps the answer before a sign-off however the run ended or was joined, and ignores previewTruncated", () => {
    const longFirst = message({ id: "m1", body: longAnswer });
    const tabClose = tool({ tool: { name: "tab_close", namespace: "opensteer" } });
    const thinTail = message({ id: "m2", body: "Closed the tab." });

    const [completed] = groupTranscriptEntries([
      run({ status: "completed", replyMessageId: thinTail.id }),
      longFirst,
      tabClose,
      thinTail,
    ]);
    expect(completed?.kind === "turn" && completed.turn.answers?.map((m) => m.id)).toEqual(["m1"]);

    const [interrupted] = groupTranscriptEntries([
      run({ status: "interrupted", replyMessageId: null }),
      longFirst,
      tabClose,
      thinTail,
    ]);
    expect(interrupted?.kind === "turn" && interrupted.turn.answers).toEqual([longFirst]);

    // A message that joined the run splits it: what stood above it still shows its answer.
    const reply = message({ id: "m4", body: "Checked mobile too." });
    const [beforeSteer] = groupTranscriptEntries([
      run({ status: "completed", replyMessageId: reply.id }),
      longFirst,
      tabClose,
      thinTail,
      input({ id: "u2", body: "Also check mobile." }),
      reply,
    ]);
    expect(beforeSteer?.kind === "turn" && beforeSteer.turn.answers).toEqual([longFirst]);

    // previewTruncated alone never promotes a tiny reply like "See this page."
    const tinyTruncated = message({
      id: "t1",
      body: "See this page.",
      previewTruncated: true,
    });
    const [truncatedTurn] = groupTranscriptEntries([
      run({ status: "completed", replyMessageId: thinTail.id }),
      tinyTruncated,
      thinTail,
    ]);
    expect(truncatedTurn?.kind === "turn" && (truncatedTurn.turn.answers ?? [])).toEqual([]);
  });
});

it("lets a chat's own automation, such as a reminder it set, speak as the chat does", () => {
  const author: MessageEntry["author"] = {
    kind: "trigger",
    displayName: "Call mum",
    occurrenceId: "toc_1",
    source: "schedule",
    triggerId: "trg_1",
  } as Extract<MessageEntry["author"], { kind: "trigger" }>;
  const reminder = input({ author, body: "Call your mum.", direct: true, runId: null });
  const wake = input({ author, body: "Look around.", runId: null });
  const groups = groupTranscriptEntries([reminder, wake]);
  const said = () =>
    conversationRows(groups, { atComputer: () => false, live: false, chat: true }).map(
      ({ group }) => group.kind === "message" && group.entry,
    );
  // What wakes the chat is for its agent; what it sends the person is a message like any other.
  expect(said()).toEqual([{ ...reminder, messageKind: "assistant" }]);
  // The same words stay the same entry, so nothing on screen draws again.
  expect(said()[0]).toBe(said()[0]);
  // Elsewhere it still says which automation spoke.
  const [row] = conversationRows(groups, { atComputer: () => false, live: false });
  expect(row!.group.kind === "message" && row!.group.entry).toBe(reminder);
});

describe("what a chat says while the person waits", () => {
  const asked = input({ position: "1" });
  const onIt = message({ body: "On it.", position: "2" });
  const found = message({ body: "Found your flight.", position: "4" });
  const answer = message({ body: "You fly Friday at 9.", position: "5" });
  const rows = (...entries: TranscriptEntry[]) =>
    conversationRows(groupTranscriptEntries(entries, { chat: true }), {
      atComputer: () => false,
      chat: true,
      live: true,
    }).flatMap(({ group }) => (group.kind === "turn" ? [conversationTurn(group.turn)] : []));
  const said = (turn: ReturnType<typeof conversationTurn> | undefined) =>
    turn && [...turn.answers, ...(turn.reply ? [turn.reply] : [])].map(({ body }) => body);

  it("is said as it comes, with typing under it, and stays when the answer does", () => {
    const working = run({ personWaiting: true, status: "running" });
    const checked = tool({ position: "3" } as Partial<ToolEntry>);
    const writing = message({ body: "You fly", id: "stream:run-a", streaming: true });
    const [live] = rows(working, asked, onIt, checked, found, writing);
    expect(live).toMatchObject({ composing: true, steps: [checked] });
    // Words still being written come whole.
    expect(said(live)).toEqual(["On it.", "Found your flight."]);
    const during = [working, asked, onIt, checked, found];
    expect(incomingTranscriptMessages(during, "viewer", true, true)).toContain(found);
    expect(observedPosition(during, true, true)).toBe("4");

    const done = run({ personWaiting: true, replyMessageId: answer.id });
    const [ended] = rows(done, asked, onIt, checked, found, answer);
    expect(ended).toMatchObject({ composing: false, reply: answer, steps: [checked] });
    expect(said(ended)).toEqual(["On it.", "Found your flight.", "You fly Friday at 9."]);
    // Stopped, what it had said was still said.
    const stopped = run({ personWaiting: true, status: "interrupted" });
    expect(said(rows(stopped, asked, onIt, checked, found)[0])).toEqual([
      "On it.",
      "Found your flight.",
    ]);
  });

  it("stands on both sides of a message that joins it, and in no reply's Activity", () => {
    const joined = input({ id: "joined", position: "3" });
    const entries = [
      run({ personWaiting: true, replyMessageId: answer.id }),
      asked,
      onIt,
      joined,
      found,
      answer,
    ];
    expect(rows(...entries).map(said)).toEqual([
      ["On it."],
      ["Found your flight.", "You fly Friday at 9."],
    ]);
    const groups = groupTranscriptEntries(entries, { chat: true });
    expect(conversationActivities(groups).map(({ steps }) => steps)).toEqual([[]]);
    expect(conversationTurnRevealing(groups, onIt.id)).toBeNull();
    expect(chatLeavesOut(entries, onIt.id)).toBe(false);
  });

  // Built from the cards a Home sends, which name who wrote each message and not who began the Run.
  it("is quiet in a Run of its own, until the person joins it", () => {
    const runId = createId("run");
    const attemptId = createId("runAttempt");
    let position = 0;
    const item = (more: object) => {
      position += 1;
      const card = transcriptCard(
        TranscriptItemSchema.parse({
          attemptId,
          createdAt: at(position),
          isTurnStart: false,
          nodeId: null,
          position: String(position),
          revision: "1",
          runId,
          ...more,
        }),
      );
      if (!card) throw new Error("Missing card");
      return card;
    };
    const words = (text: string, author?: object) => {
      const messageId = createId("message");
      return item({
        ...(author && { author }),
        id: messageId,
        kind: "message",
        messageId,
        messageKind: author ? "input" : "assistant",
        view: { preview: text },
      });
    };
    const wake = words("Look around.", {
      displayName: "Check in",
      kind: "trigger",
      occurrenceId: createId("triggerOccurrence"),
      source: "schedule",
      triggerId: createId("trigger"),
    });
    const ran = (personWaited: boolean) =>
      item({ id: `run:${runId}`, kind: "run", personWaited, view: { status: "running" } });
    const looking = words("Nothing new in mail.");
    expect(rows(wake, ran(false), looking)).toEqual([]);
    const joined = [
      wake,
      ran(true),
      looking,
      words("When do I fly?", {
        displayName: "Sam",
        kind: "human",
        principalId: "user:sam",
        userId: createId("user"),
      }),
      words("Found your flight."),
    ];
    expect(rows(...joined).map(said)).toEqual([["Found your flight."]]);
    expect(chatRows(joined)).toHaveLength(2);
  });
});
