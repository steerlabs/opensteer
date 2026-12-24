import { composerShelf, isInlineImageType } from "@opensteer/client/composer-shelf";
import type { HostClient } from "@opensteer/client/host";
import { useMemo, type ReactNode } from "react";
import type { AnswerFile, AnswerFiles } from "./answer-files.js";
import { ComposerShelf } from "./shelf/composer-shelf.js";
import type { MobileComposerShelf, ShelfPlace } from "./shelf/use-composer-shelf.js";

/** The shelf of an answer's files: the message field's, drawn from the answer's tray. */
export function useAnswerShelf(
  items: readonly AnswerFile[],
  notice: string | null,
  sending: boolean,
): MobileComposerShelf {
  return useMemo(
    () =>
      composerShelf<ShelfPlace, AnswerFile>({
        media: items.map((item) => ({
          error: item.error,
          key: item.key,
          mediaType: item.mediaType,
          name: item.name,
          preview: isInlineImageType(item.mediaType) ? item.key : null,
          retryable: item.retryable,
          sizeBytes: item.sizeBytes,
          source: item,
          transfer: sending
            ? "sending"
            : item.status === "ready"
              ? "ready"
              : item.status === "failed"
                ? "failed"
                : "uploading",
        })),
        notice,
      }),
    [items, notice, sending],
  );
}

export function AnswerFileShelf(props: {
  readonly files: AnswerFiles;
  readonly hostClient: HostClient;
  readonly sending: boolean;
  readonly shelf: MobileComposerShelf;
}): ReactNode {
  const { files } = props;
  return (
    <ComposerShelf
      disabled={props.sending}
      hostClient={props.hostClient}
      onDismissNotice={files.dismissNotice}
      onRemoveFile={files.remove}
      onRemovePlace={() => undefined}
      onRemoveReply={() => undefined}
      onRetry={(keys) => {
        for (const key of keys) files.retry(key);
      }}
      shelf={props.shelf}
    />
  );
}
