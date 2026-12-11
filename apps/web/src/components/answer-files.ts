import {
  attachQuestionFiles,
  questionDraft,
  questionTakesFiles,
  withQuestionDraft,
  type QuestionDrafts,
  type RequestView,
} from "@opensteer/client/host";
import type { ArtifactContentPart, RequestFormField } from "@opensteer/core";
import { useEffect, useMemo } from "react";
import { useShell } from "./app-shell.js";
import { useQuestionSession, useQuestionSessionKey } from "./question-session.js";
import {
  useStagedAttachments,
  type StagedAttachment,
  type StagedAttachments,
} from "./attachments/use-staged-attachments.js";

/**
 * The photos and files a person is attaching to one question's answers. One
 * tray holds every question's, since an answer's limits are the whole answer's,
 * and it outlives the card and the composer drawing it, so an upload goes on
 * while the person moves between questions or tasks.
 */
export interface AnswerFiles {
  readonly staged: StagedAttachments;
  /** Every file is on the Host, so the answer can go. */
  readonly settled: boolean;
  /** The files on this question's answer. */
  of(fieldId: string): readonly StagedAttachment[];
  /** The drafts with each question's finished uploads attached. */
  attach(drafts: QuestionDrafts): QuestionDrafts;
  /** The Host took the answer and holds its files now: forgotten here, nothing discarded. */
  release(): void;
  /** The question was set aside: its uploads stop and the Host forgets them. */
  discard(): void;
  /** Uploads again any file unsent past its reservation; true while the answer must wait. */
  refresh(): boolean;
}

const noItems: readonly StagedAttachment[] = [];

function formFields(request: RequestView): readonly RequestFormField[] {
  return request.presentation.kind === "form" ? request.presentation.fields : [];
}

/**
 * The files attached to a question's answers in this window. Once the question
 * is no longer open, whoever closed it, they are set aside.
 */
export function useAnswerFiles(request: RequestView): AnswerFiles {
  const { hostClient, snapshot } = useShell();
  const session = useQuestionSession(useQuestionSessionKey(request));
  const fields = formFields(request);
  const takesFiles = fields.some(questionTakesFiles);
  const deploymentId = snapshot.deploymentId;
  const userId = snapshot.user?.id ?? null;
  const staged = useStagedAttachments(
    takesFiles && deploymentId !== null && userId !== null
      ? {
          client: hostClient,
          deploymentId,
          holder: "answer",
          scope: JSON.stringify(["answer", deploymentId, userId, request.id]),
        }
      : null,
  );
  // An answer on its way keeps its files until the Host has taken it.
  const open = request.status === "pending" || session.sending;
  useEffect(() => {
    if (!open) for (const item of staged.items) staged.remove(item.localId);
    else staged.renew();
  }, [open, staged]);
  return useMemo(() => {
    const { items } = staged;
    const bySlot = new Map<string, StagedAttachment[]>();
    for (const item of items)
      if (item.slot !== null) bySlot.set(item.slot, [...(bySlot.get(item.slot) ?? []), item]);
    return {
      attach: (drafts) => {
        let attached = drafts;
        for (const field of fields) {
          if (!questionTakesFiles(field)) continue;
          const parts = (bySlot.get(field.id) ?? []).flatMap((item): ArtifactContentPart[] =>
            item.part ? [item.part] : [],
          );
          attached = withQuestionDraft(
            attached,
            field.id,
            attachQuestionFiles(field, questionDraft(attached, field.id), parts),
          );
        }
        return attached;
      },
      discard: () => {
        for (const item of items) staged.remove(item.localId);
      },
      of: (fieldId) => bySlot.get(fieldId) ?? noItems,
      refresh: staged.renew,
      release: () => staged.release(items.map((item) => item.localId)),
      settled: items.every((item) => item.status === "ready"),
      staged,
    };
  }, [fields, staged]);
}
