import { describe, expect, it } from "vitest";
import type { TranscriptGroup } from "./agent-activity-model.js";
import {
  backgroundEndedCause,
  backgroundWakeCause,
  requestOperationCallsHeading,
  usageLimitContinuationCause,
} from "@opensteer/core";
import type { MessageEntry } from "./client.js";
import {
  answeredQuestionContent,
  incomingMessageAction,
  conversationPlaces,
  conversationTimeLabel,
} from "./conversation-presentation.js";

describe("answeredQuestionContent", () => {
  it("shows unseen marks in a plain script review and keeps the person's answer as typed", () => {
    const answer = "Yes\u200B";
    const prefix = `Work\u2069${requestOperationCallsHeading}`;
    const question = {
      outcome: "answered" as const,
      answers: [{ prompt: "Allow?", answer: [answer] }],
      detailFormat: "plain" as const,
      detail: `${prefix}// note\u2029\tprint(1)`,
    };
    const shown = answeredQuestionContent(question, "Review", true);
    expect(shown.detail).toBe(`${prefix}// note\\u2029\n\tprint(1)`);
    expect(shown.answers[0]?.text).toBe(answer);
    expect(answeredQuestionContent(question, "Review", false).detail).toBeUndefined();
    const ordinary = { ...question, detailFormat: undefined };
    expect(answeredQuestionContent(ordinary, "Question", true).detail).toBe(question.detail);
    for (const detail of ["A question\u200B", "Work\n\nNew heading:\n// note\u2066"]) {
      expect(answeredQuestionContent({ ...question, detail }, "Review", true).detail).toBe(detail);
    }
  });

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

const viewer = "person";

it("notes why a task went on", () => {
  const note = (cause: string) =>
    incomingMessageAction({
      messageKind: "continuation",
      author: { kind: "platform", cause },
      body: "Continue where you left off.",
    } as MessageEntry);
  expect(note(usageLimitContinuationCause)).toBe("resumed after usage limit");
  expect(note("run-recovery")).toBe("resumed this task");
  expect(note(backgroundWakeCause)).toBe("went on after background work");
  expect(note(backgroundEndedCause)).toBe("ended background work");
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
