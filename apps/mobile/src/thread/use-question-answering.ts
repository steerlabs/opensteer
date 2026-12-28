import {
  attachQuestionFiles,
  chooseQuestionOption,
  questionAnswer,
  questionDraft,
  questionHasAnswer,
  questionStep,
  questionTakesFiles,
  typeQuestionAnswer,
  withQuestionDraft,
  type HostClient,
  type QuestionDraft,
  type QuestionDrafts,
  type QuestionStep,
  type SurfaceModel,
} from "@opensteer/client/host";
import type { RequestFormField } from "@opensteer/core";
import * as Haptics from "expo-haptics";
import { useMemo } from "react";
import { useAnswerFiles, type AnswerFiles } from "./answer-files.js";
import { updateRequestSession } from "./request-session.js";
import type { ThreadMutationGate } from "./thread-mutation-gate.js";
import { useRequestResponse, type RequestResponder } from "./use-request-response.js";

export interface QuestionAnswering {
  readonly actionLabel: "Answer" | "Next" | "Skip";
  readonly draft: QuestionDraft;
  readonly field: RequestFormField;
  /** The files attached to every question's answer; the field in view's are `fieldFiles`. */
  readonly files: AnswerFiles;
  readonly fieldFiles: AnswerFiles["items"];
  /** Whether the person may attach photos and files to the answer in view. */
  readonly takesFiles: boolean;
  readonly fields: readonly RequestFormField[];
  /** Answering the question in view sends the form: its control says Answer rather than Next. */
  readonly finishes: boolean;
  /** Whether the person has chosen or typed an answer for the question in view. */
  readonly hasAnswer: boolean;
  readonly index: number;
  readonly responder: RequestResponder;
  /** Where Next or Answer goes from the question in view. */
  readonly step: QuestionStep;
  /** Marks an option; a single choice then moves on, or sends once every question has its answer. */
  readonly choose: (value: string) => void;
  readonly type: (typed: string) => void;
  readonly go: (index: number) => void;
  /** Next, or Answer: the composer's send. */
  readonly advance: () => void;
  /** Only `ask_person` can be set aside; an engine's question is ended by Stop. */
  readonly dismiss: (() => void) | null;
}

/**
 * A question's answers, given across the card and the composer. Both read and
 * write the Request's one session, so what is chosen or typed survives either
 * remounting, and a send from either retries under the key it was first sent with.
 */
export function useQuestionAnswering(input: {
  readonly canRespond: boolean;
  readonly canStartResponse: () => boolean;
  readonly gate: ThreadMutationGate;
  readonly hostClient: HostClient;
  readonly surface: SurfaceModel;
}): QuestionAnswering {
  const responder = useRequestResponse(input);
  const { session } = responder;
  const { request } = input.surface;
  const fields = request.presentation.kind === "form" ? request.presentation.fields : [];
  const files = useAnswerFiles({
    hostClient: input.hostClient,
    requestId: request.id,
    // An answer on its way keeps its files until the Host has taken it.
    open: request.status === "pending" || session.responding,
  });
  // Words and choices live in the session; files in the tray. An answer is both.
  const questions = useMemo(() => {
    let drafts = session.questions;
    for (const each of fields)
      if (questionTakesFiles(each))
        drafts = withQuestionDraft(
          drafts,
          each.id,
          attachQuestionFiles(each, questionDraft(drafts, each.id), files.parts.get(each.id) ?? []),
        );
    return drafts;
  }, [session.questions, fields, files.parts]);
  const index = Math.min(session.questionIndex, Math.max(fields.length - 1, 0));
  const field = fields[index]!;
  const draft = questionDraft(questions, field.id);
  const hasAnswer = questionHasAnswer(field, draft);
  // An answer goes only once every file it carries is on the Host.
  const settled = (next: QuestionStep): QuestionStep =>
    next.kind === "send" && !files.settled ? { kind: "blocked" } : next;
  const step = settled(questionStep(fields, questions, index));
  const finishes =
    step.kind === "send" ||
    (step.kind === "blocked" &&
      fields.every(
        (other, position) =>
          position === index ||
          (position > index
            ? questionHasAnswer(other, questionDraft(questions, other.id))
            : questionAnswer(other, questionDraft(questions, other.id)) !== null),
      ));
  const actionLabel: "Answer" | "Next" | "Skip" =
    step.kind !== "blocked" && !hasAnswer ? "Skip" : finishes ? "Answer" : "Next";

  const follow = (next: QuestionStep, busyId: string): void => {
    if (!responder.delay.ready()) return;
    if (next.kind === "next") updateRequestSession(session, { questionIndex: next.index });
    else if (next.kind === "send") {
      // A file left unsent past its reservation goes up again first; the answer waits for it.
      if (files.refresh()) return;
      // The Host holds the files now: this phone's copies go, and nothing is discarded.
      void responder.submit(next.response, busyId, files.release);
    }
  };
  const write = (drafts: QuestionDrafts): void =>
    updateRequestSession(session, { failure: null, questions: drafts });

  return {
    actionLabel,
    draft,
    field,
    fieldFiles: files.items.filter((item) => item.fieldId === field.id),
    fields,
    files,
    finishes,
    takesFiles: questionTakesFiles(field),
    hasAnswer,
    index,
    responder,
    step,
    choose: (value) => {
      if (session.responding || (!field.multiSelect && !responder.delay.ready())) return;
      void Haptics.selectionAsync();
      const chosen = chooseQuestionOption(field, draft, value);
      write(withQuestionDraft(session.questions, field.id, chosen));
      if (!field.multiSelect)
        follow(
          settled(questionStep(fields, withQuestionDraft(questions, field.id, chosen), index)),
          `option:${value}`,
        );
    },
    type: (typed) =>
      write(
        withQuestionDraft(session.questions, field.id, typeQuestionAnswer(field, draft, typed)),
      ),
    go: (next) => {
      if (next >= 0 && next < fields.length) updateRequestSession(session, { questionIndex: next });
    },
    advance: () => follow(step, "form"),
    dismiss:
      request.kind === "person.question"
        ? () =>
            void responder.submit(
              { kind: "external", value: { decision: "declined" } },
              "dismiss",
              files.discard,
            )
        : null,
  };
}
