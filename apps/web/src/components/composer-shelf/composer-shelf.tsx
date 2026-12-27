import { observeResize } from "@opensteer/shared/resizeObserver";
import { AttachmentIdSchema } from "@opensteer/core";
import type { ShelfPiece, ShelfStatus } from "@opensteer/client/composer-shelf";
import type { HostClient } from "@opensteer/client/host";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { StagedAttachment } from "../attachments/use-staged-attachments.js";
import { Icon } from "../icon.js";
import type { ContextChip } from "../workspace/composer-context.js";
import { FileViewer } from "../references/file-viewer.js";
import { ShelfPreview } from "./shelf-preview.js";
import { DropGhost, FilePiece, ImagePiece, PlacePiece } from "./shelf-piece.js";
import type { WebComposerShelf } from "./use-composer-shelf.js";

type WebPiece = ShelfPiece<ContextChip, StagedAttachment>;

/**
 * Everything a message carries beside its words, inside the composer and above
 * them: the message it answers, then one row of places, photos and files that
 * scrolls sideways and never wraps, then one line on anything that needs the
 * person. The row's trailing edge fades while there is more of it.
 *
 * The keyboard reaches each piece through its own controls. Backspace or
 * Delete there takes the piece off and moves to its neighbour, or back to the
 * words once the row is empty; ← and → move along the row.
 */
export function ComposerShelf({
  disabled,
  hostClient,
  onDismissNotice,
  onLeave,
  onRemoveFile,
  onRemovePlace,
  onRemoveReply,
  onRetry,
  shelf,
}: {
  readonly disabled: boolean;
  readonly hostClient: HostClient | null;
  readonly onDismissNotice: () => void;
  /** Focus back to the words: a piece pressed away, or the row emptied under the keyboard. */
  readonly onLeave: () => void;
  readonly onRemoveFile: (localId: string) => void;
  readonly onRemovePlace: (key: string) => void;
  readonly onRemoveReply: () => void;
  readonly onRetry: (localIds: readonly string[]) => void;
  readonly shelf: WebComposerShelf;
}): ReactNode {
  const rowRef = useRef<HTMLUListElement | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  /** After a removal from the keyboard: the piece to land on, or "" for the words. */
  const landing = useRef<string | null>(null);
  const { pieces } = shelf;
  const keys = pieces.map((piece) => piece.key).join("\u0000");
  const overflow = useRowOverflow(rowRef, keys);
  useRevealNewPieces(rowRef, keys);

  useLayoutEffect(() => {
    const next = landing.current;
    if (next === null) return;
    landing.current = null;
    const target = next === "" ? null : pieceFocus(rowRef.current, next);
    if (target) target.focus();
    else onLeave();
  }, [keys, onLeave]);

  const remove = useCallback(
    (piece: WebPiece) => {
      if (piece.kind === "place") onRemovePlace(piece.key);
      else if (piece.transfer !== "sending") onRemoveFile(piece.key);
    },
    [onRemoveFile, onRemovePlace],
  );
  // A press on a piece's × leaves focus on nothing once the piece goes: it returns to the words.
  const removePlace = useCallback(
    (key: string) => {
      onRemovePlace(key);
      onLeave();
    },
    [onLeave, onRemovePlace],
  );
  const removeFile = useCallback(
    (key: string) => {
      onRemoveFile(key);
      onLeave();
    },
    [onLeave, onRemoveFile],
  );
  const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const row = rowRef.current;
    if (!row || event.nativeEvent.isComposing) return;
    const element = (event.target as HTMLElement).closest<HTMLElement>("[data-shelf-piece]");
    if (!element) return;
    const all = [...row.querySelectorAll<HTMLElement>("[data-shelf-piece]")];
    const index = all.indexOf(element);
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const neighbour = all[index + (event.key === "ArrowLeft" ? -1 : 1)];
      const target = neighbour ? focusOf(neighbour) : null;
      if (target) {
        event.preventDefault();
        target.focus();
      }
      return;
    }
    if (event.key !== "Backspace" && event.key !== "Delete") return;
    const piece = pieces.find((candidate) => candidate.key === element.dataset["shelfPiece"]);
    if (!piece || (piece.kind !== "place" && piece.transfer === "sending")) return;
    event.preventDefault();
    const neighbour = all[index - 1] ?? all[index + 1] ?? null;
    landing.current = neighbour?.dataset["shelfPiece"] ?? "";
    remove(piece);
  };

  if (shelf.empty) return null;
  const shown = previewing === null ? null : pieces.find((piece) => piece.key === previewing);
  const attachmentId =
    shown?.kind === "file" && shown.source.part
      ? AttachmentIdSchema.safeParse(shown.source.part.artifactId).data
      : undefined;
  return (
    <div className="composer-shelf" data-density={shelf.density}>
      {shelf.reply ? (
        <div aria-label={shelf.reply.label} className="composer-reply" role="group">
          <Icon className="composer-reply__mark" name="reply" />
          <span aria-hidden className="composer-reply__text">
            <span className="composer-reply__attribution">{shelf.reply.attribution}</span>
            {shelf.reply.excerpt ? (
              <span className="composer-reply__excerpt">{shelf.reply.excerpt}</span>
            ) : null}
          </span>
          <button
            aria-label="Remove quote"
            className="icon-btn icon-btn--small"
            onClick={onRemoveReply}
            title="Remove quote"
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>
      ) : null}
      {pieces.length > 0 || shelf.dropping ? (
        <div className="composer-shelf__pieces">
          <ul
            aria-label="Included with your message"
            className="composer-shelf__row"
            data-at-end={overflow.atEnd ? "" : undefined}
            data-overflow={overflow.overflowing ? "" : undefined}
            onKeyDown={handleKeyDown}
            ref={rowRef}
          >
            {pieces.map((piece) =>
              piece.kind === "place" ? (
                <PlacePiece
                  density={shelf.density}
                  hostClient={hostClient}
                  key={piece.key}
                  onRemove={removePlace}
                  piece={piece}
                />
              ) : piece.kind === "image" ? (
                <ImagePiece
                  disabled={disabled}
                  key={piece.key}
                  onPreview={setPreviewing}
                  onRemove={removeFile}
                  onRetry={onRetry}
                  piece={piece}
                />
              ) : (
                <FilePiece
                  disabled={disabled}
                  key={piece.key}
                  onPreview={hostClient ? setPreviewing : null}
                  onRemove={removeFile}
                  onRetry={onRetry}
                  piece={piece}
                />
              ),
            )}
            {shelf.dropping ? <DropGhost /> : null}
          </ul>
          {overflow.overflowing && pieces.length > 1 ? (
            <span aria-hidden className="composer-shelf__status">
              {pieces.length} items
            </span>
          ) : null}
        </div>
      ) : null}
      <UploadSummary pieces={pieces} />
      {shelf.status ? (
        <StatusLine
          disabled={disabled}
          onDismiss={onDismissNotice}
          onRetry={onRetry}
          status={shelf.status}
        />
      ) : null}
      {attachmentId && hostClient ? (
        <FileViewer
          client={hostClient}
          input={{ source: { kind: "attachment", attachmentId } }}
          onClose={() => setPreviewing(null)}
          threadId={null}
        />
      ) : null}
      {shown && shown.kind === "image" ? (
        <ShelfPreview
          detail={shown.detail}
          name={shown.name}
          onClose={() => setPreviewing(null)}
          src={shown.preview}
        />
      ) : null}
    </div>
  );
}

/**
 * Focus on the last piece, for Backspace at the start of an empty field.
 * Answers whether there was one to land on.
 */
export function focusLastPiece(composer: HTMLElement | null): boolean {
  const all = composer?.querySelectorAll<HTMLElement>(".composer-shelf [data-shelf-piece]");
  const last = all?.[all.length - 1];
  const target = last ? focusOf(last) : null;
  target?.focus();
  return target !== null;
}

function focusOf(piece: HTMLElement): HTMLElement | null {
  return piece.querySelector<HTMLElement>("[data-shelf-focus]:not(:disabled)");
}

function pieceFocus(row: HTMLElement | null, key: string): HTMLElement | null {
  const piece = [...(row?.querySelectorAll<HTMLElement>("[data-shelf-piece]") ?? [])].find(
    (element) => element.dataset["shelfPiece"] === key,
  );
  return piece ? focusOf(piece) : null;
}

/** Whether the row is wider than its room, and whether it is scrolled to its end. */
function useRowOverflow(
  rowRef: { readonly current: HTMLElement | null },
  keys: string,
): { readonly atEnd: boolean; readonly overflowing: boolean } {
  const [state, setState] = useState({ atEnd: true, overflowing: false });
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const measure = () => {
      const overflowing = row.scrollWidth > row.clientWidth + 1;
      const atEnd = !overflowing || row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
      setState((current) =>
        current.atEnd === atEnd && current.overflowing === overflowing
          ? current
          : { atEnd, overflowing },
      );
    };
    measure();
    row.addEventListener("scroll", measure, { passive: true });
    const stop = typeof ResizeObserver === "undefined" ? null : observeResize([row], measure);
    return () => {
      row.removeEventListener("scroll", measure);
      stop?.();
    };
  }, [keys, rowRef]);
  return state;
}

/** A piece added since the last draw scrolls into the row's view, as it springs in. */
function useRevealNewPieces(rowRef: { readonly current: HTMLElement | null }, keys: string): void {
  const seen = useRef<ReadonlySet<string> | null>(null);
  useLayoutEffect(() => {
    const now = new Set(keys ? keys.split("\u0000") : []);
    const before = seen.current;
    seen.current = now;
    const row = rowRef.current;
    if (before === null || !row) return;
    const added = [...now].filter((key) => !before.has(key));
    const newest = added.at(-1);
    if (newest === undefined) return;
    const piece = [...row.querySelectorAll<HTMLElement>("[data-shelf-piece]")].find(
      (element) => element.dataset["shelfPiece"] === newest,
    );
    if (!piece) return;
    const start = piece.offsetLeft;
    const end = start + piece.offsetWidth;
    const left =
      end > row.scrollLeft + row.clientWidth
        ? end - row.clientWidth
        : start < row.scrollLeft
          ? start
          : null;
    if (left === null) return;
    const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (typeof row.scrollTo === "function")
      row.scrollTo({ behavior: smooth ? "smooth" : "auto", left });
    else row.scrollLeft = left;
  }, [keys, rowRef]);
}

/** What a screen reader hears as uploads start and finish. */
function UploadSummary({ pieces }: { readonly pieces: readonly WebPiece[] }) {
  let uploading = 0;
  for (const piece of pieces)
    if (piece.kind !== "place" && (piece.transfer === "uploading" || piece.transfer === "checking"))
      uploading += 1;
  return (
    <p aria-live="polite" className="visually-hidden">
      {uploading > 0 ? `${uploading} uploading` : ""}
    </p>
  );
}

/** The row's one line: what needs the person, and the one thing that answers it. */
function StatusLine({
  disabled,
  onDismiss,
  onRetry,
  status,
}: {
  readonly disabled: boolean;
  readonly onDismiss: () => void;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly status: ShelfStatus;
}) {
  const { action } = status;
  return (
    <p
      className={`composer-shelf__status composer-shelf__status--${status.tone}`}
      role={status.tone === "danger" ? "alert" : "status"}
    >
      <Icon name={status.tone === "danger" ? "alert-circle" : "cloud-off"} />
      <span>{status.text}</span>
      {action?.kind === "retry" ? (
        <button
          className="composer-shelf__status-action"
          disabled={disabled}
          onClick={() => onRetry(action.keys)}
          type="button"
        >
          {action.label}
        </button>
      ) : action?.kind === "dismiss" ? (
        <button
          aria-label={action.label}
          className="composer-shelf__status-action composer-shelf__status-action--quiet"
          onClick={onDismiss}
          title={action.label}
          type="button"
        >
          <Icon name="close" />
        </button>
      ) : null}
    </p>
  );
}
