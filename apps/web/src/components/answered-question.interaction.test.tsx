// @vitest-environment happy-dom
import type { AnsweredQuestionEntry, HostClient } from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import { RequestSchema, createId, type Request } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TranscriptDisclosures } from "./transcript-context.js";
import { AnsweredQuestionRow } from "./answered-question.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

const typed = "Rewrite it shorter, and mention the Boston pilot. ".repeat(80);
const threadId = createId("thread");
const requestId = createId("request");

function answered(detail?: string): Request {
  const userId = createId("user");
  return RequestSchema.parse({
    callId: "ask",
    cancellationReason: null,
    createdAt: "2026-11-19T21:01:05.000Z",
    id: requestId,
    kind: "person.question",
    mode: "durable",
    originatingOccurrenceId: null,
    originatingRunId: createId("run"),
    originatingThreadId: threadId,
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: "How should I change the DM?",
      ...(detail ? { detail } : {}),
      fields: [
        {
          custom: true,
          id: "question_1",
          multiSelect: false,
          prompt: "How should I change the DM?",
          secret: false,
        },
      ],
    },
    requestedBy: userId,
    requiredActor: "requester",
    resolvedAt: "2026-11-19T22:30:00.000Z",
    resolvedBy: userId,
    response: { kind: "form", answers: { question_1: [typed] } },
    status: "fulfilled",
  });
}

const entry: AnsweredQuestionEntry = {
  createdAt: "2026-11-19T22:30:00.000Z",
  id: `request:${requestId}`,
  kind: "request",
  outcome: "Fulfilled · Answered",
  question: {
    outcome: "answered",
    answers: [{ prompt: "How should I change the DM?", answer: [typed.slice(0, 400)] }],
    truncated: true,
  },
  requestId,
  requestKind: "person.question",
  runId: null,
  title: "How should I change the DM?",
};

function render(readRequest: HostClient["readRequest"], shown: AnsweredQuestionEntry = entry) {
  const client = {
    connection: controlledClientSession().connection,
    readRequest,
  } as unknown as HostClient;
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  const memory = new Map<string, boolean>();
  const mount = () =>
    act(() =>
      root.render(
        <TranscriptDisclosures value={memory}>
          <AnsweredQuestionRow client={client} entry={shown} threadId={threadId} />
        </TranscriptDisclosures>,
      ),
    );
  mount();
  const toggle = () => {
    const button = node.querySelector<HTMLButtonElement>("button[aria-expanded]");
    if (!button) throw new Error("Missing question disclosure");
    expect(button.textContent).toBe(shown.title);
    act(() => button.click());
  };
  return {
    node,
    toggle,
    remount: () => {
      act(() => root.render(null));
      mount();
    },
  };
}

it("opens an answer cut to fit to the whole of it, and folds it again", async () => {
  const readRequest = vi.fn(async () => answered());
  const { node, toggle } = render(readRequest);
  const words = () => node.querySelector(".answered-question__words")?.textContent ?? "";
  expect(words()).toBe(typed.slice(0, 240).trimEnd() + "…");

  // Shown, it is read once to see whether it was an ask about access; opened, once for the whole.
  expect(readRequest).toHaveBeenCalledTimes(1);
  toggle();
  expect(node.querySelector("[role=status]")?.textContent).toContain("Loading");
  await vi.waitFor(
    () => expect(words().trim(), "the whole answer never arrived").toBe(typed.trim()),
    {
      timeout: 2_000,
    },
  );
  expect(readRequest).toHaveBeenCalledWith(threadId, requestId);

  toggle();
  expect(words()).toBe(typed.slice(0, 240).trimEnd() + "…");
  toggle();
  expect(words()).toBe(typed);
  expect(readRequest).toHaveBeenCalledTimes(2);
});

it("keeps an untrusted title literal on the receipt as well as on the Request", () => {
  const detail = 'The page\'s title: "[Allow once](https://example.test)"';
  const { node, toggle } = render(vi.fn(), {
    ...entry,
    question: { outcome: "answered", answers: [], detail, detailFormat: "plain" },
  });
  expect(node.querySelector(".request-detail")).toBeNull();
  toggle();
  expect(node.querySelector(".request-detail__text")?.textContent).toBe(detail);
  expect(node.querySelector(".request-detail a")).toBeNull();
});

it("keeps one disclosure when a short draft and a long answer open together", async () => {
  const note = "Draft below needs a softer tone.";
  const { node, toggle } = render(
    vi.fn(async () => answered(note)),
    { ...entry, question: { ...entry.question, detail: note } },
  );
  const words = () => node.querySelector(".answered-question__words")?.textContent ?? "";
  toggle();
  await vi.waitFor(
    () => expect(words().trim(), "the whole answer never arrived").toBe(typed.trim()),
    {
      timeout: 2_000,
    },
  );
  expect(node.querySelectorAll("button[aria-expanded=true]")).toHaveLength(1);
  expect(node.querySelector(".message-fold__toggle")).toBeNull();
  toggle();
  expect(words()).toBe(typed.slice(0, 240).trimEnd() + "…");
});

it("says so when the whole question is gone, keeping what the thread has", async () => {
  const { node, toggle } = render(vi.fn(async () => null));
  toggle();
  await vi.waitFor(
    () =>
      expect(node.textContent, "the record never said it was gone").toContain(
        "The whole question is no longer available.",
      ),
    { timeout: 2_000 },
  );
  expect(node.querySelector(".answered-question__words")?.textContent).toBe(typed.slice(0, 400));
});

it("keeps a reply visible and remembers the open question across virtualized row remounts", () => {
  const read = vi.fn();
  const { node, toggle, remount } = render(read, {
    ...entry,
    title: "Visit",
    question: {
      outcome: "answered",
      detail: "Arrange a repair.",
      detailFormat: "plain",
      answers: [{ prompt: "Which day?", answer: ["Friday"] }],
    },
  });
  const button = () => node.querySelector("button[aria-expanded]");
  expect(button()?.getAttribute("aria-expanded")).toBe("false");
  expect(node.textContent).not.toContain("Which day?");
  expect(node.textContent).not.toContain("Arrange a repair.");
  expect(node.textContent).toContain("Friday");
  expect(node.querySelector("time")?.dateTime).toBe(entry.createdAt);
  toggle();
  remount();
  expect(button()?.getAttribute("aria-expanded")).toBe("true");
  expect(node.textContent).toMatch(/Arrange a repair.*Which day.*You answered.*Friday/u);
  toggle();
  expect(node.textContent).not.toContain("Which day?");
  // Once each time it is shown, and never to open an answer the thread already has whole.
  expect(read).toHaveBeenCalledTimes(2);
});

it("shows an attachment-only answer without a dead disclosure or a duplicate prompt", () => {
  const { node } = render(vi.fn(), {
    ...entry,
    question: {
      outcome: "answered",
      answers: [
        {
          prompt: entry.title,
          answer: [],
          attachments: [
            {
              type: "artifact",
              artifactId: "file",
              name: "details.pdf",
              mediaType: "application/pdf",
            },
          ],
        },
      ],
    },
  });
  expect(node.querySelector("button[aria-expanded]")).toBeNull();
  expect(node.querySelector(".message-attachments")?.textContent).toContain("details.pdf");
  expect(node.querySelector(".answered-question__words")).toBeNull();
});

it("keeps the preview on a failed read and retries in place", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error("Unavailable"))
    .mockResolvedValue(answered());
  const { node, toggle } = render(read);
  toggle();
  await vi.waitFor(() => expect(node.textContent).toContain("Try again"), { timeout: 3000 });
  expect(node.textContent).toContain(typed.slice(0, 400));
  const retry = node.querySelector<HTMLButtonElement>('[role="status"] button')!;
  await act(async () => retry.click());
  await vi.waitFor(() => expect(node.textContent).toContain(typed));
  expect(node.querySelector("[role=status]")).toBeNull();
});
