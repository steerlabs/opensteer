import { lazy, Suspense, useState } from "react";
import { MessageFold } from "./message-fold.js";
import { readableMarkdown } from "./references/readable-markdown.js";

const Markdown = lazy(() => import("./markdown.js"));

/** Enough to show a short draft whole while the answers stay in view. */
const detailFoldLines = 8;

/**
 * Only the pending card folds its draft here. A receipt opens the whole
 * question from its title, including any draft. An excerpt offers no copy.
 */
export function RequestDetail({
  excerpt = false,
  markdown,
  mono = false,
  fold = false,
  text,
}: {
  excerpt?: boolean;
  markdown: boolean;
  mono?: boolean;
  fold?: boolean;
  text: string;
}) {
  const [open, setOpen] = useState(false);
  const plain = (words: string) => (
    <div
      className={mono ? "request-detail__text request-detail__text--mono" : "request-detail__text"}
    >
      {words}
    </div>
  );
  const body = markdown ? (
    <Suspense fallback={plain(readableMarkdown(text))}>
      <Markdown excerpt={excerpt} text={text} />
    </Suspense>
  ) : (
    plain(text)
  );
  return (
    <div className="request-detail">
      {fold ? (
        <MessageFold lines={detailFoldLines} onOpenChange={setOpen} open={open}>
          {body}
        </MessageFold>
      ) : (
        body
      )}
    </div>
  );
}
