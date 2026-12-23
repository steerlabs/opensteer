import { composerShelf, isInlineImageType } from "@opensteer/client/composer-shelf";
import type { HostClient } from "@opensteer/client/host";
import { attachmentMessageMaxCount } from "@opensteer/core";
import { useMemo, type ReactNode } from "react";
import type { AnswerFile, AnswerFiles } from "./answer-files.js";
import { NativeMenu } from "./composer-menu.js";
import { ComposerShelf } from "./shelf/composer-shelf.js";
import type { MobileComposerShelf, ShelfPlace } from "./shelf/use-composer-shelf.js";

/**
 * The `+` of a question that takes files, or of a waiting message being edited: Photo Library and
 * Choose File, as the message field offers them. What is picked goes with the one in view.
 */
export function AnswerAttachMenu(props: {
  readonly children: ReactNode;
  readonly fieldId: string;
  readonly files: AnswerFiles;
  readonly sending: boolean;
  readonly to?: "answer" | "message";
}): ReactNode {
  const { fieldId, files, sending, to = "answer" } = props;
  const full = files.items.length >= attachmentMessageMaxCount;
  const reason = sending
    ? `Your ${to} is on its way.`
    : full
      ? `${to === "answer" ? "An answer" : "A message"} holds at most ${attachmentMessageMaxCount} files.`
      : null;
  return (
    <NativeMenu
      accessibilityHint={`Attach a photo or file to your ${to}`}
      accessibilityLabel={`Attach to ${to}`}
      disabledReason={reason}
      options={[
        {
          disabled: reason !== null,
          icon: "photo",
          id: "answer-attach-photo",
          label: "Photo Library…",
          onPress: () => void files.pick(fieldId, "photo"),
        },
        {
          disabled: reason !== null,
          icon: "paperclip",
          id: "answer-attach-file",
          label: "Choose File…",
          onPress: () => void files.pick(fieldId, "file"),
        },
      ]}
    >
      {props.children}
    </NativeMenu>
  );
}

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
