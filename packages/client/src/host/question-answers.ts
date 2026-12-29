import {
  hasSecretRequestFields,
  requestFieldAnswerProblem,
  type ArtifactContentPart,
  type Request,
  type RequestFormAnswers,
  type RequestFormAttachments,
  type RequestFormField,
  type RequestResponse,
} from "@opensteer/core";

/**
 * A question an agent asked, answered in the composer: its options dock above
 * the field, and what the person types there is their own answer. Engines'
 * native questions and `ask_person` read the same way; a form that collects a
 * secret, or a plugin's input, keeps its own fields.
 */
export function isQuestionRequest(request: Pick<Request, "kind" | "presentation">): boolean {
  return (
    request.presentation.kind === "form" &&
    (request.kind === "harness.input" || request.kind === "person.question") &&
    !hasSecretRequestFields(request)
  );
}

/** Only the Home sets detailFormat. Show what a decision covers whole and literally. */
export function hasReviewDetail(request: Pick<Request, "kind" | "presentation">): boolean {
  return (
    request.kind === "person.question" &&
    request.presentation.kind === "form" &&
    request.presentation.detailFormat === "plain"
  );
}

/**
 * One question's answer while it is being given: options chosen, or words typed
 * instead, and the finished uploads attached to it where the question takes files.
 */
export interface QuestionDraft {
  readonly selected: readonly string[];
  readonly typed: string;
  readonly files?: readonly ArtifactContentPart[];
}

/** A form's answer, as `request.respond` sends it. */
export type QuestionFormResponse = Extract<RequestResponse, { readonly kind: "form" }>;

export const emptyQuestionDraft: QuestionDraft = Object.freeze({ selected: [], typed: "" });

export type QuestionDrafts = Readonly<Record<string, QuestionDraft>>;

export function questionDraft(drafts: QuestionDrafts, fieldId: string): QuestionDraft {
  return Object.hasOwn(drafts, fieldId) ? drafts[fieldId]! : emptyQuestionDraft;
}

/** The drafts with one question's replaced, as an own property whatever its agent-chosen id. */
export function withQuestionDraft(
  drafts: QuestionDrafts,
  fieldId: string,
  draft: QuestionDraft,
): QuestionDrafts {
  const next: Record<string, QuestionDraft> = { ...drafts };
  Object.defineProperty(next, fieldId, {
    configurable: true,
    enumerable: true,
    value: draft,
    writable: true,
  });
  return next;
}

/** Whether the composer can hold this question's answer: an open question, or one offering "your own". */
export function questionTakesTyping(field: RequestFormField): boolean {
  return field.choices === undefined || field.custom;
}

/** Whether the person may attach photos and files to this question's answer. */
export function questionTakesFiles(field: Pick<RequestFormField, "attachments">): boolean {
  return field.attachments === true;
}

/** The files attached to this question's answer; none where it takes none. */
export function questionFiles(
  field: Pick<RequestFormField, "attachments">,
  draft: QuestionDraft,
): readonly ArtifactContentPart[] {
  return questionTakesFiles(field) ? (draft.files ?? []) : [];
}

/** The draft with exactly these finished uploads attached, where the question takes files. */
export function attachQuestionFiles(
  field: Pick<RequestFormField, "attachments">,
  draft: QuestionDraft,
  files: readonly ArtifactContentPart[],
): QuestionDraft {
  if (!questionTakesFiles(field)) return draft;
  const current = draft.files ?? [];
  if (
    current.length === files.length &&
    current.every((file, index) => file.artifactId === files[index]!.artifactId)
  )
    return draft;
  return { ...draft, files };
}

/**
 * Choosing an option clears anything typed, as typing clears the choice: the
 * answer is whichever the person did last. A single choice replaces the last;
 * several keep the order they were offered in.
 */
export function chooseQuestionOption(
  field: RequestFormField,
  draft: QuestionDraft,
  value: string,
): QuestionDraft {
  const offered = field.choices?.map((choice) => choice.value) ?? [];
  if (!offered.includes(value)) return draft;
  if (!field.multiSelect) return { ...draft, selected: [value], typed: "" };
  const chosen = new Set(draft.typed.trim() === "" ? draft.selected : []);
  if (chosen.has(value)) chosen.delete(value);
  else chosen.add(value);
  return { ...draft, selected: offered.filter((option) => chosen.has(option)), typed: "" };
}

export function typeQuestionAnswer(
  field: RequestFormField,
  draft: QuestionDraft,
  typed: string,
): QuestionDraft {
  if (!questionTakesTyping(field)) return draft;
  return { ...draft, selected: typed.trim() === "" ? draft.selected : [], typed };
}

/** Whether an option shows as chosen: never while typed words stand in for the choices. */
export function isQuestionOptionChosen(draft: QuestionDraft, value: string): boolean {
  return draft.typed.trim() === "" && draft.selected.includes(value);
}

/**
 * What this question's words would be sent as, or null while a required question
 * has no answer. Files alone answer a question that takes them.
 */
export function questionAnswer(field: RequestFormField, draft: QuestionDraft): string[] | null {
  const typed = draft.typed.trim();
  const values = typed !== "" && questionTakesTyping(field) ? [typed] : [...draft.selected];
  return requestFieldAnswerProblem(field, values, questionFiles(field, draft).length) === null
    ? values
    : null;
}

/** Whether the person has chosen, typed or attached a valid answer for this question. */
export function questionHasAnswer(field: RequestFormField, draft: QuestionDraft): boolean {
  const answer = questionAnswer(field, draft);
  return answer !== null && (answer.length > 0 || questionFiles(field, draft).length > 0);
}

/**
 * Every question's answer, or null while any required question is unanswered.
 * Optional questions left blank are omitted so harnesses can distinguish a skip
 * from an explicit selection.
 */
export function questionFormAnswers(
  fields: readonly RequestFormField[],
  drafts: QuestionDrafts,
): RequestFormAnswers | null {
  return questionFormResponse(fields, drafts)?.answers ?? null;
}

/** The whole form's answer, words and files, or null while a required question has none. */
export function questionFormResponse(
  fields: readonly RequestFormField[],
  drafts: QuestionDrafts,
): QuestionFormResponse | null {
  const answers: Record<string, string[]> = {};
  const attachments: Record<string, ArtifactContentPart[]> = {};
  for (const field of fields) {
    const draft = questionDraft(drafts, field.id);
    const answer = questionAnswer(field, draft);
    if (answer === null) return null;
    const files = questionFiles(field, draft);
    if (files.length > 0)
      Object.defineProperty(attachments, field.id, { enumerable: true, value: [...files] });
    if (answer.length === 0 && field.required === false) continue;
    Object.defineProperty(answers, field.id, { enumerable: true, value: answer });
  }
  return {
    kind: "form",
    answers,
    ...(Object.keys(attachments).length > 0
      ? { attachments: attachments as RequestFormAttachments }
      : {}),
  };
}

/**
 * Where answering goes from the question at `index`: on to the next, or the
 * whole form sent once every later question has been seen and every required
 * question has its answer. With a required one still empty further back, it
 * goes there instead of sending a form the Host would refuse.
 */
export type QuestionStep =
  | { readonly kind: "blocked" }
  | { readonly kind: "next"; readonly index: number }
  | { readonly kind: "send"; readonly response: QuestionFormResponse };

export function questionStep(
  fields: readonly RequestFormField[],
  drafts: QuestionDrafts,
  index: number,
): QuestionStep {
  const field = fields[index];
  if (field === undefined || questionAnswer(field, questionDraft(drafts, field.id)) === null)
    return { kind: "blocked" };
  // Step forward to any later unanswered question (including optional ones) before
  // sending so answering question 1 never jumps past an unseen optional question 2.
  const later = fields.findIndex(
    (candidate, position) =>
      position > index && !questionHasAnswer(candidate, questionDraft(drafts, candidate.id)),
  );
  if (later >= 0) return { kind: "next", index: later };
  const response = questionFormResponse(fields, drafts);
  if (response !== null) return { kind: "send", response };
  const earlier = fields.findIndex(
    (candidate) => questionAnswer(candidate, questionDraft(drafts, candidate.id)) === null,
  );
  return { kind: "next", index: earlier };
}
