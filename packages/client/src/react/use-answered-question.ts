import { answeredQuestion, type AnsweredQuestion } from "@opensteer/core";
import { useCallback, useState } from "react";
import type { HostClient } from "../host/client.js";
import { answeredQuestionContent } from "../host/conversation-presentation.js";
import { useHostRead } from "./use-host-read.js";

/** A thread can carry an excerpt. A linked Request already has the whole record. */
export interface AnsweredQuestionViewProps {
  readonly answeredAt: string;
  readonly title: string;
  readonly question: AnsweredQuestion;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly source?: {
    readonly client: HostClient | null;
    readonly threadId: string | null;
    readonly requestId: string;
  };
}

/** Read a cut record on first expansion. Keep the read across folds, but
 * always return to the thread's compact preview when the reader closes it. */
export function useAnsweredQuestion({ question, title, open, source }: AnsweredQuestionViewProps) {
  const { client, threadId, requestId } = source ?? {};
  const cut = question.truncated === true;
  const [openedId, setOpenedId] = useState(open ? requestId : undefined);
  if (cut && open && openedId !== requestId) setOpenedId(requestId);
  const load = useCallback(async () => {
    if (!client || !threadId || !requestId) return null;
    const request = await client.readRequest(threadId, requestId);
    return request ? answeredQuestion(request) : null;
  }, [client, threadId, requestId]);
  const enabled = cut && !!client && !!threadId && !!requestId && openedId === requestId;
  const whole = useHostRead(
    enabled ? load : null,
    JSON.stringify([threadId, requestId]),
    client ?? null,
  );
  const full = open && whole.status === "ready" ? whole.data : null;
  const shown = full ?? question;
  const content = answeredQuestionContent(shown, title, open);
  const missing = open && cut && !full;
  const issue = !missing
    ? null
    : !enabled || whole.status === "ready"
      ? "The whole question is no longer available."
      : whole.status === "failed"
        ? "Couldn’t load the whole question."
        : "Loading the whole question…";
  return {
    ...content,
    expandable: cut || content.expandable,
    plain: shown.detailFormat === "plain",
    excerpt: shown.truncated === true,
    issue,
    retry: missing && whole.status === "failed" ? whole.reload : null,
  };
}
