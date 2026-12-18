import { describe, expect, it } from "vitest";
import type { TranscriptGroup } from "./agent-activity-model.js";
import { usageLimitContinuationCause } from "@opensteer/core";
import { uiUpdateCause, uiUpdateDetails } from "@opensteer/protocol";
import type { MessageEntry } from "./client.js";
import {
  answeredQuestionContent,
  incomingMessageAction,
  incomingMessagePreview,
  conversationPlaces,
  conversationTimeLabel,
} from "./conversation-presentation.js";

describe("answeredQuestionContent", () => {
  it("keeps multiple answers attached to their own prompts, in order", () => {
    const answers = [
      { prompt: "When?", answer: ["Tuesday", "Wednesday"] },
      { prompt: "Where?", answer: ["Lobby"] },
    ];
    const content = answeredQuestionContent({ outcome: "answered", answers }, "Visit", false);
    expect(content.answers.map(({ prompt, text }) => [prompt, text])).toEqual([
      ["When?", "Tuesday, Wednesday"],
      ["Where?", "Lobby"],
    ]);
    expect(content.expandable).toBe(false);
  });

  it("reveals all dismissed prompts without implying a reply", () => {
    const question = {
      outcome: "dismissed" as const,
      answers: [
        { prompt: "When?", answer: [] },
        { prompt: "Where?", answer: [] },
      ],
    };
    expect(answeredQuestionContent(question, "Visit", false)).toMatchObject({
      prompts: [],
      answers: [],
      expandable: true,
    });
    expect(answeredQuestionContent(question, "Visit", true)).toMatchObject({
      prompts: ["When?", "Where?"],
      answers: [],
    });
  });

  it("bounds a long local answer by lines and characters, with no loss on opening", () => {
    for (const words of ["one\ntwo\nthree\nfour\nfive", "🛠".repeat(300)]) {
      const question = {
        outcome: "answered" as const,
        answers: [{ prompt: "Notes", answer: [words] }],
      };
      const closed = answeredQuestionContent(question, "Notes", false);
      expect(closed.expandable).toBe(true);
      expect(closed.answers[0]?.text).toMatch(/…$/u);
      expect(answeredQuestionContent(question, "Notes", true).answers[0]?.text).toBe(words);
    }
  });
});

it("shows the complete edited interface request and folds the agent’s build notes", () => {
  const text = "Keep my sidebar.\n\nAdd an inbox.";
  const body = text + "\n\n" + uiUpdateDetails + "\nBuild a separate copy.";
  const message = {
    messageKind: "input",
    author: { kind: "platform", cause: uiUpdateCause },
    body,
  } as MessageEntry;
  expect(incomingMessagePreview(message)).toEqual({ text, truncated: true });
  expect(message.body).toBe(body);
  expect(incomingMessagePreview({ ...message, body: "Previous format" })).toEqual({
    text: "Previous format",
    truncated: false,
  });
});

const viewer = "person";

it("notes that a task went on after a usage limit, as it does after a restart", () => {
  const note = (cause: string) =>
    incomingMessageAction({
      messageKind: "continuation",
      author: { kind: "platform", cause },
      body: "Continue where you left off.",
    } as MessageEntry);
  expect(note(usageLimitContinuationCause)).toBe("resumed after usage limit");
  expect(note("run-recovery")).toBe("resumed this task");
  expect(note("context-window")).toBeNull();
});
const noon = new Date(2026, 10, 6, 12, 0).getTime();
const at = (minutesBeforeNoon: number): string =>
  new Date(noon - minutesBeforeNoon * 60_000).toISOString();

const mine = (createdAt: string): TranscriptGroup =>
  ({
    key: createdAt,
    kind: "message",
    entry: {
      author: { kind: "human", userId: viewer },
      createdAt,
      messageKind: "input",
    },
  }) as TranscriptGroup;

const reply = (createdAt: string, assignments: readonly unknown[] = []): TranscriptGroup =>
  ({
    key: createdAt,
    kind: "turn",
    turn: { assignments, reply: { createdAt }, run: null },
  }) as TranscriptGroup;

describe("conversationPlaces", () => {
  it("gives a run of one voice a single tail, on its last row", () => {
    const places = conversationPlaces([mine(at(3)), mine(at(2)), reply(at(1))], viewer, noon);
    expect(places.map((place) => place.continued)).toEqual([true, false, false]);
    expect(places.map((place) => place.joined)).toEqual([false, true, false]);
  });

  it("keeps a reply's tail when what follows it is a task's line, not a bubble", () => {
    const task = {
      entry: { createdAt: at(1) },
      key: "task",
      kind: "assignment",
    } as TranscriptGroup;
    const places = conversationPlaces([reply(at(2)), task], viewer, noon);
    expect(places[0]?.continued).toBe(false);
    expect(places[1]?.joined).toBe(false);
    const started = conversationPlaces([reply(at(2), [{}]), reply(at(1))], viewer, noon);
    expect(started[0]?.continued).toBe(false);
    expect(started[1]?.joined).toBe(false);
  });

  it("says when the first row was said, and again after a pause", () => {
    const places = conversationPlaces([mine(at(200)), mine(at(199)), mine(at(100))], viewer, noon);
    expect(places.map((place) => place.time !== null)).toEqual([true, false, true]);
  });

  it("ends a run at a pause, so the row before it keeps its tail", () => {
    const places = conversationPlaces([mine(at(200)), mine(at(100))], viewer, noon);
    expect(places[0]?.continued).toBe(false);
    expect(places[1]?.joined).toBe(false);
  });

  it("names nothing for a row with no time of its own", () => {
    const silent = {
      key: "t",
      kind: "turn",
      turn: { assignments: [], reply: null, run: null },
    } as unknown as TranscriptGroup;
    expect(conversationPlaces([silent], viewer, noon)[0]?.time).toBeNull();
  });
});

describe("conversationTimeLabel", () => {
  const day = 24 * 60 * 60_000;

  it("names today and yesterday by word, across midnight rather than by hours", () => {
    const earlyToday = new Date(2026, 10, 6, 0, 30).getTime();
    const lateYesterday = new Date(2026, 10, 5, 23, 30).getTime();
    expect(conversationTimeLabel(earlyToday, noon)).toMatch(/^Today /u);
    expect(conversationTimeLabel(lateYesterday, earlyToday)).toMatch(/^Yesterday /u);
  });

  it("gives an older moment a date rather than a weekday that could be any week", () => {
    expect(conversationTimeLabel(noon - 30 * day, noon)).not.toMatch(/^(Today|Yesterday) /u);
  });
});
