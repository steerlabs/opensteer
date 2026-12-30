import { visualMediaType, isPlayableMedia } from "@opensteer/shared/transcriptMedia";
import { TranscriptMedia } from "../transcript-media.js";
import { TranscriptVisual } from "../transcript-visual.js";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AttachmentIdSchema, type ArtifactContentPart, type AttachmentId } from "@opensteer/core";
import { TranscriptImageContext, useAssetImage } from "@opensteer/client/react";
import type { HostClient, MessageEntry } from "@opensteer/client/host";
import { act, failureWords } from "../use-action.js";
import { saveFile } from "../file-actions.js";
import { Icon } from "../icon.js";
import { attachmentDetail, isInlineImageType } from "@opensteer/client/composer-shelf";
import { useImageActions } from "../image-actions.js";
import { useReferenceScope } from "../references/reference-scope.js";
import { useNearViewport } from "../use-near-viewport.js";
import { InlineFailure } from "../notice.js";

/**
 * The HostClient available to transcript content. Without one, attachments
 * show as names and apps are unavailable.
 */
export const TranscriptHostClientContext = createContext<HostClient | null>(null);

/**
 * The title of a message that is an interactive visual, null for any other. Such a message's
 * words are only that title, so the visual is named by it and nothing is written above it.
 * Where the visual can't be drawn, the words stay.
 */
export function visualMessageTitle(
  client: HostClient | null,
  message: MessageEntry,
): string | null {
  const visual = message.attachments?.find((part) => part.mediaType === visualMediaType);
  return visual && client?.getSnapshot().transcriptMediaAvailable
    ? message.body.trim() || visual.name
    : null;
}

/** The files a message carries, in the order they were sent. */
export function MessageAttachments({
  attachments,
  visualTitle,
}: {
  readonly attachments: readonly ArtifactContentPart[];
  /** Names the message's visual, when it is one (`visualMessageTitle`). */
  readonly visualTitle?: string | null;
}) {
  const client = useContext(TranscriptHostClientContext);
  // A photo is the person's, whichever task shows it: one address, so it is loaded once.
  const images = useMemo(() => (client ? { client, threadId: null } : null), [client]);
  if (attachments.length === 0) return null;
  const media = client?.getSnapshot().transcriptMediaAvailable === true;
  return (
    <ul aria-label="Attachments" className="message-attachments">
      {attachments.map((part) => {
        const id = AttachmentIdSchema.safeParse(part.artifactId).data;
        return (
          <li key={part.artifactId}>
            {id && media && part.mediaType === visualMediaType ? (
              <TranscriptVisual
                source={{ kind: "attachment", attachmentId: id }}
                title={visualTitle ?? part.name}
              />
            ) : id && media && isPlayableMedia(part.mediaType) ? (
              <>
                <TranscriptMedia
                  title={part.name}
                  source={{
                    kind: "attachment",
                    attachmentId: id,
                  }}
                />
                <FileAttachment client={client} part={part} />
              </>
            ) : client && id && isInlineImageType(part.mediaType) ? (
              <TranscriptImageContext value={images}>
                <ImageAttachment attachmentId={id} client={client} part={part} />
              </TranscriptImageContext>
            ) : (
              <FileAttachment client={client} part={part} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A picture this light comes as it is: a smaller copy would save nothing and blur thin lines. */
const lightImageBytes = 128 * 1024;

/**
 * A photo at the size of a page, not the size the camera took: opening or saving it reads that one.
 * Where the Host has no smaller one, the original is shown.
 */
function ImageAttachment({
  attachmentId,
  client,
  part,
}: {
  readonly attachmentId: AttachmentId;
  readonly client: HostClient;
  readonly part: ArtifactContentPart;
}) {
  const frameRef = useRef<HTMLButtonElement | null>(null);
  const near = useNearViewport(frameRef);
  const light = (part.sizeBytes ?? Infinity) <= lightImageBytes;
  const preview = useAssetImage(
    { kind: "attachment", attachmentId },
    light ? "original" : "preview",
    { enabled: near },
  );
  const original = useOriginalImage(client, part, near && (preview.failed || preview.unsupported));
  const scope = useReferenceScope();
  const { artifactId, mediaType, name } = part;
  const read = useMemo(
    () => async () =>
      new File([await client.readAttachment(artifactId)], name, { type: mediaType }),
    [artifactId, client, mediaType, name],
  );
  const actions = useImageActions(read);

  if (original.failed) {
    return <FileAttachment client={client} note="Preview unavailable" part={part} />;
  }
  return (
    <>
      <button
        aria-label={`Open ${part.name}`}
        className="message-attachment message-attachment--image"
        onClick={() => {
          if (scope) void scope.navigation.openReference({ kind: "attachment", attachmentId });
        }}
        ref={frameRef}
        title={part.name}
        type="button"
        {...actions.target}
      >
        {original.url ? (
          <img alt="" src={original.url} />
        ) : preview.image ? (
          <img alt="" key={preview.retry} onError={preview.onError} src={preview.image.source} />
        ) : (
          <span aria-hidden className="message-attachment__placeholder">
            <span className="spinner" />
          </span>
        )}
      </button>
      {actions.menu}
    </>
  );
}

function FileAttachment({
  client,
  note,
  part,
}: {
  readonly client: HostClient | null;
  readonly note?: string;
  readonly part: ArtifactContentPart;
}) {
  const { download, error, pending } = useDownload(client, part);
  const detail = note ?? attachmentDetail(part.name, part.mediaType, part.sizeBytes);
  const content = (
    <>
      <span aria-hidden className="message-attachment__icon">
        <Icon name="file" />
      </span>
      <span className="message-attachment__text">
        <span className="message-attachment__name" title={part.name}>
          {part.name}
        </span>
        <span className="message-attachment__detail">{detail}</span>
      </span>
    </>
  );
  if (!download) {
    return <span className="message-attachment message-attachment--file">{content}</span>;
  }
  return (
    <>
      <button
        aria-busy={pending}
        aria-label={`Download ${part.name}, ${detail}`}
        className="message-attachment message-attachment--file"
        disabled={pending}
        onClick={download}
        type="button"
      >
        {content}
        <span aria-hidden className="message-attachment__trailing">
          {pending ? <span className="spinner" /> : <Icon name="download" />}
        </span>
      </button>
      {error ? <InlineFailure>{error}</InlineFailure> : null}
    </>
  );
}

/**
 * The original's bytes as an object URL, read through the signed-in client and revoked when the
 * image leaves. The Host's declared type labels the bytes; only a native raster type reaches here.
 */
function useOriginalImage(
  client: HostClient,
  part: ArtifactContentPart,
  enabled: boolean,
): { readonly failed: boolean; readonly url: string | null } {
  const [image, setImage] = useState<{
    readonly failed: boolean;
    readonly id: string;
    readonly url: string | null;
  } | null>(null);
  const { artifactId, mediaType } = part;

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let url: string | null = null;
    void client.readAttachment(artifactId, controller.signal).then(
      (bytes) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
        setImage({ failed: false, id: artifactId, url });
      },
      () => {
        if (!controller.signal.aborted) setImage({ failed: true, id: artifactId, url: null });
      },
    );
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [artifactId, client, enabled, mediaType]);

  return enabled && image?.id === artifactId ? image : { failed: false, url: null };
}

function useDownload(
  client: HostClient | null,
  part: ArtifactContentPart,
): {
  readonly download: (() => void) | null;
  readonly error: string | null;
  readonly pending: boolean;
} {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (!client) return { download: null, error: null, pending: false };

  const download = () => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(
      client,
      { label: "download this file", done: "downloaded", happened: "this file downloaded" },
      () => client.readAttachment(part.artifactId),
    )
      .then((bytes) => saveFile(bytes, part.name))
      .catch((reason: unknown) => {
        if (mounted.current) setError(failureWords(reason));
      })
      .finally(() => {
        if (mounted.current) setPending(false);
      });
  };
  return { download, error, pending };
}
