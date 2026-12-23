import { useAccessReceipt } from "@opensteer/client/react";
import { AccessReceipt } from "./access/receipt.js";
import {
  formatClockTime,
  type AnsweredQuestionEntry,
  type HostClient,
} from "@opensteer/client/host";
import { useAnsweredQuestion, type AnsweredQuestionViewProps } from "@opensteer/client/react";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { useLayoutEffect, useRef } from "react";
import { MessageAttachments } from "./attachments/message-attachments.js";
import { Icon } from "./icon.js";
import { RequestDetail } from "./request-detail.js";
import { TraceLine } from "./trace.js";
import { usePersistentDisclosure } from "./transcript-context.js";

export function AnsweredQuestionRow({
  client,
  entry,
  threadId,
}: {
  client: HostClient | null;
  entry: AnsweredQuestionEntry;
  threadId: string | null;
}) {
  const [open, setOpen] = usePersistentDisclosure(`question:${entry.requestId}`);
  const card = useAccessReceipt(client, threadId, threadId ? entry.requestId : null);
  if (card?.result) return <AccessReceipt card={card} />;
  return (
    <AnsweredQuestionView
      answeredAt={entry.createdAt}
      onToggle={() => setOpen(!open)}
      open={open}
      question={entry.question}
      source={{ client, threadId, requestId: entry.requestId }}
      title={entry.title}
    />
  );
}

/** The question opens in place. The person's answer stays in the thread either way. */
export function AnsweredQuestionView(props: AnsweredQuestionViewProps) {
  const { answeredAt, onToggle, open, title } = props;
  const content = useAnsweredQuestion(props);
  const row = useRef<HTMLElement>(null);
  const previousOpen = useRef(open);
  useLayoutEffect(() => {
    const opening = open && !previousOpen.current;
    previousOpen.current = open;
    const section = row.current;
    if (!opening || !section) return;
    // The transcript follows its foot as the row grows. Keep the tapped
    // heading reachable after layout, without moving on a virtual remount.
    const stop = observeResize([section], () => {
      stop();
      section.querySelector(".trace-line__head")?.scrollIntoView({ block: "nearest" });
    });
    return stop;
  }, [open]);
  return (
    <section aria-label={`Question: ${title}`} className="answered-question" ref={row}>
      <TraceLine
        className="answered-question__question"
        icon={<Icon name="help-circle" />}
        label={title}
        wrap
        {...(content.expandable ? { onToggle, open } : {})}
      >
        {open ? (
          <div className="answered-question__context">
            {content.detail ? (
              <RequestDetail
                excerpt={content.excerpt}
                markdown={!content.plain}
                text={content.detail}
              />
            ) : null}
            {content.prompts.map((prompt, index) => (
              <p key={index}>{prompt}</p>
            ))}
            {content.issue ? (
              <p className="answered-question__issue" role="status">
                {content.issue}
                {content.retry ? (
                  <button className="link-button" onClick={content.retry} type="button">
                    Try again
                  </button>
                ) : null}
              </p>
            ) : null}
          </div>
        ) : null}
      </TraceLine>
      <div className="answered-question__response">
        <p className="answered-question__status" data-dismissed={content.dismissed || undefined}>
          <Icon name={content.dismissed ? "stop" : "check-circle"} />
          {content.status} · <time dateTime={answeredAt}>{formatClockTime(answeredAt)}</time>
        </p>
        {content.answers.map(({ prompt, text, attachments }, index) => (
          <div className="answered-question__answer" key={index}>
            {prompt ? <p className="answered-question__prompt">{prompt}</p> : null}
            {text ? <p className="answered-question__words">{text}</p> : null}
            {attachments.length > 0 ? <MessageAttachments attachments={attachments} /> : null}
          </div>
        ))}
      </div>
    </section>
  );
}
