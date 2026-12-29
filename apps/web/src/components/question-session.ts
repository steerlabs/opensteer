import { requestDecision } from "@opensteer/client/host";
import { outcomeWords, requestAnswer, runAction } from "./use-action.js";
import {
  isQuestionRequest,
  messageStorageFingerprint,
  mutationIdempotencyKey,
  questionStep,
  type HostClient,
  type QuestionDrafts,
  type QuestionStep,
  type RequestView,
  type ReviewedRequest,
} from "@opensteer/client/host";
import type { RequestResponse } from "@opensteer/core";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { z } from "zod";
import { composerDraftKeyFor, composerDrafts, holdsContent } from "./composer-drafts.js";
import { useShell } from "./app-shell.js";
import type { AnswerFiles } from "./answer-files.js";
import { listeners, questionDraftPrefix, sessions } from "./question-drafts.js";

/**
 * What a person has started answering of one question, shared by the card that
 * shows its options and the composer that takes its typed answer, wherever on
 * the page each is drawn. It lives for the window, so leaving the task and
 * coming back finds the answer where it was left.
 */
export interface QuestionSession {
  readonly drafts: QuestionDrafts;
  readonly index: number;
  /** The person chose to type an answer while their message draft waited. */
  readonly typing: boolean;
  readonly sending: boolean;
  readonly failure: string | null;
  /** The last answer that didn't settle: a retry of the same answer is the same command. */
  readonly held: { readonly key: string; readonly response: string } | null;
}

const fresh: QuestionSession = Object.freeze({
  drafts: {},
  failure: null,
  held: null,
  index: 0,
  sending: false,
  typing: false,
});

export function useQuestionSessionKey(request: RequestView | null): string | null {
  const { snapshot } = useShell();
  return (
    request &&
    JSON.stringify([snapshot.deploymentId, snapshot.user?.id, request.id, request.reviewedRevision])
  );
}

function read(key: string | null): QuestionSession {
  return (key === null ? undefined : sessions.get(key)) ?? fresh;
}

export function updateQuestionSession(key: string | null, change: Partial<QuestionSession>): void {
  if (key === null) return;
  sessions.set(key, { ...read(key), ...change });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useQuestionSession(key: string | null): QuestionSession {
  return useSyncExternalStore(
    subscribe,
    () => read(key),
    () => read(key),
  );
}

const questionDraftHandoff = z.object({
  drafts: z.record(z.string(), z.object({ typed: z.string(), selected: z.array(z.string()) })),
  index: z.number().int().nonnegative(),
  typing: z.boolean(),
});

function storageKeyFor(key: string): string {
  return questionDraftPrefix + messageStorageFingerprint(key);
}

function removeStoredDraft(key: string): void {
  try {
    sessionStorage.removeItem(storageKeyFor(key));
  } catch {
    // The in-memory draft still works when storage is unavailable or unreadable.
  }
}

/** Save edits while the question is open. A reload may not deliver a final page event.
 * Files, sending state and retry keys belong to the page that started them. */
export function useQuestionDraft(request: RequestView, key: string | null) {
  const { snapshot } = useShell();
  const session = useQuestionSession(key);
  const keep =
    snapshot.deploymentId &&
    snapshot.user?.id &&
    request.reviewedRevision !== undefined &&
    isQuestionRequest(request);
  useLayoutEffect(() => {
    if (!key || !keep) return;
    const storageKey = storageKeyFor(key);
    try {
      if (session === fresh) {
        const saved = sessionStorage.getItem(storageKey);
        if (saved && !sessions.has(key))
          updateQuestionSession(key, questionDraftHandoff.parse(JSON.parse(saved)));
      } else if (
        session.held ||
        !Object.values(session.drafts).some((draft) => draft.typed || draft.selected.length)
      ) {
        sessionStorage.removeItem(storageKey);
      } else if (!session.sending) {
        sessionStorage.setItem(storageKey, JSON.stringify(questionDraftHandoff.parse(session)));
      }
    } catch {
      // The in-memory draft still works when storage is unavailable or unreadable.
    }
  }, [key, keep, session]);
  return session;
}

/** Test seam: forget every session between cases. */
export function resetQuestionSessionsForTests(): void {
  sessions.clear();
}

async function respond(
  hostClient: Pick<HostClient, "connection" | "dispatch">,
  request: ReviewedRequest,
  sessionKey: string | null,
  response: RequestResponse,
  onConfirmed: () => void,
): Promise<void> {
  if (sessionKey === null) return;
  const session = read(sessionKey);
  if (session.sending) return;
  const signature = JSON.stringify(response);
  const key =
    session.held?.response === signature
      ? session.held.key
      : mutationIdempotencyKey(`request:${request.id}`);
  updateQuestionSession(sessionKey, {
    failure: null,
    sending: true,
  });
  const outcome = await runAction(hostClient, {
    ...requestAnswer,
    execute: () => {
      if (sessions.has(sessionKey))
        updateQuestionSession(sessionKey, { held: { key, response: signature } });
      removeStoredDraft(sessionKey);
      return hostClient.dispatch({
        idempotencyKey: key,
        ...requestDecision(request),
        response,
        type: "request.respond",
      });
    },
  });
  if (outcome.kind === "confirmed") {
    onConfirmed();
    removeStoredDraft(sessionKey);
    sessions.delete(sessionKey);
    for (const listener of listeners) listener();
    return;
  }
  if (!sessions.has(sessionKey)) return;
  updateQuestionSession(sessionKey, { failure: outcomeWords(outcome), sending: false });
}

/**
 * Dismissing an agent's question tells it no, and the Host forgets the files
 * attached to its answer. Only `ask_person` questions can be dismissed.
 */
export function dismissQuestion(
  hostClient: Pick<HostClient, "connection" | "dispatch">,
  request: ReviewedRequest,
  sessionKey: string | null,
  files: Pick<AnswerFiles, "discard">,
): Promise<void> {
  return respond(
    hostClient,
    request,
    sessionKey,
    { kind: "external", value: { decision: "declined" } },
    files.discard,
  );
}

/**
 * Where answering the question at `index` goes, counting the files attached to
 * each answer: an answer is sent only once the Host holds every file it carries.
 */
export function answerStep(
  request: RequestView,
  drafts: QuestionDrafts,
  index: number,
  files: Pick<AnswerFiles, "attach" | "settled">,
): QuestionStep {
  if (request.presentation.kind !== "form") return { kind: "blocked" };
  const step = questionStep(request.presentation.fields, files.attach(drafts), index);
  return step.kind === "send" && !files.settled ? { kind: "blocked" } : step;
}

/**
 * Answering moves on from the question at `index`: to the next one waiting, or
 * the whole form is sent once each has its answer.
 */
export function advanceQuestion(
  hostClient: Pick<HostClient, "connection" | "dispatch">,
  request: ReviewedRequest,
  sessionKey: string | null,
  drafts: QuestionDrafts,
  index: number,
  files: Pick<AnswerFiles, "attach" | "refresh" | "release" | "settled">,
): void {
  if (request.presentation.kind !== "form") return;
  const step = answerStep(request, drafts, index, files);
  if (step.kind === "next") updateQuestionSession(sessionKey, { drafts, index: step.index });
  else if (step.kind === "send") {
    updateQuestionSession(sessionKey, { drafts });
    // A file left unsent past its reservation goes up again first; the answer waits for it.
    if (files.refresh()) return;
    // The Host holds the files now: they are forgotten here, and nothing is discarded.
    void respond(hostClient, request, sessionKey, step.response, files.release);
  } else updateQuestionSession(sessionKey, { drafts });
}

/** Whether the person has anything waiting in this task's message box. */
export function useMessageDraftWaiting(threadId: string): boolean {
  const { snapshot } = useShell();
  const key = composerDraftKeyFor(snapshot.deploymentId, snapshot.user?.id ?? null, {
    kind: "thread",
    threadId,
  });
  return useSyncExternalStore(
    composerDrafts.subscribe,
    () => {
      const draft = key ? composerDrafts.read(key) : null;
      return draft !== null && holdsContent(draft);
    },
    () => false,
  );
}

/**
 * Whether the composer is this question's answer right now. A question that
 * arrives while words wait in the message box leaves them there: the card
 * offers to switch, and the box turns into the answer once it's empty.
 */
export function useAnswersInComposer(threadId: string, questionKey: string | null): boolean {
  const waiting = useMessageDraftWaiting(threadId);
  const session = useQuestionSession(questionKey);
  return questionKey !== null && (!waiting || session.typing);
}
