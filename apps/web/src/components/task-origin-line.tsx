import type { SentencePart } from "@opensteer/client/host";
import { SentenceText } from "../ui/address-text.js";

export function TaskOriginLine({ parts }: { readonly parts: readonly SentencePart[] | undefined }) {
  return parts ? (
    <span className="side-task__origin">
      <SentenceText parts={parts} />
    </span>
  ) : null;
}
