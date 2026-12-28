import { memo, useRef } from "react";
import type {
  ShelfDensity,
  ShelfFilePiece,
  ShelfImagePiece,
  ShelfPlacePiece,
} from "@opensteer/client/composer-shelf";
import type { HostClient } from "@opensteer/client/host";
import type { StagedAttachment } from "../attachments/use-staged-attachments.js";
import { Icon } from "../icon.js";
import type { ContextChip } from "../workspace/composer-context.js";
import { PlaceMark } from "../workspace/place-mark.js";
import { PiecePeek, usePeek } from "./piece-peek.js";

/**
 * The pieces of the composer's shelf. Every piece is an `li` of the row with
 * `data-shelf-piece`, and names the control the keyboard lands on with
 * `data-shelf-focus`: Backspace there takes the piece off.
 */

function classes(...names: readonly (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(" ");
}

/**
 * A place the message carries: its mark, its title as a person reads it, and
 * where it is. As a line beside other places; as a card beside files. A page
 * with a picture or an address shows it larger while the pointer rests on it.
 */
export const PlacePiece = memo(function PlacePiece({
  density,
  hostClient,
  onRemove,
  piece,
}: {
  readonly density: ShelfDensity;
  readonly hostClient: HostClient | null;
  readonly onRemove: (key: string) => void;
  readonly piece: ShelfPlacePiece<ContextChip>;
}) {
  const chip = piece.source;
  const anchor = useRef<HTMLLIElement | null>(null);
  const peekable =
    piece.placeKind === "page" && piece.state !== "reading" && (!!chip.thumbnail || !!piece.url);
  const peek = usePeek(peekable);
  const card = density === "tile";
  const reading = piece.state === "reading";
  const appIcon = card && chip.icon.kind === "app";
  const mark = reading ? (
    <span aria-hidden className="spinner" />
  ) : hostClient ? (
    <PlaceMark hostClient={hostClient} icon={chip.icon} />
  ) : (
    <span aria-hidden className="place-mark place-mark--glyph">
      <Icon name={piece.placeKind === "phone" ? "phone" : "globe"} />
    </span>
  );
  const secondary = card || piece.state !== "ready" ? piece.subtitle : (piece.site ?? piece.detail);
  return (
    <li
      aria-busy={reading || undefined}
      aria-label={piece.label}
      className={classes(
        "shelf-piece",
        "shelf-piece--place",
        card ? "shelf-piece--card" : "shelf-piece--line",
        piece.auto && "shelf-piece--auto",
        reading && "shelf-piece--reading",
        piece.state === "gone" && "shelf-piece--gone",
      )}
      data-shelf-piece={piece.key}
      ref={anchor}
      // The preview names it whole; without one, the tooltip does.
      title={peekable || piece.fullTitle === piece.title ? undefined : piece.fullTitle}
      {...peek.targetProps}
    >
      {card ? (
        <span
          aria-hidden
          className={classes("shelf-piece__well", appIcon && !reading && "shelf-piece__well--bare")}
        >
          {mark}
        </span>
      ) : (
        mark
      )}
      <span aria-hidden className="shelf-piece__text">
        <span className="shelf-piece__title">{piece.title}</span>
        {secondary ? <span className="shelf-piece__subtitle">{secondary}</span> : null}
      </span>
      <button
        aria-label={piece.removeLabel}
        className="shelf-piece__action"
        data-shelf-focus=""
        onClick={() => onRemove(piece.key)}
        title="Remove"
        type="button"
      >
        <Icon name="close" />
      </button>
      {peek.open ? (
        <PiecePeek
          anchor={anchor}
          thumbnail={chip.thumbnail}
          title={piece.fullTitle}
          url={piece.url}
        />
      ) : null}
    </li>
  );
});

/**
 * A photo: the picture is the piece. A press opens it larger, or tries a
 * failed upload again; its × shows on hover and focus, always under a finger.
 */
export const ImagePiece = memo(function ImagePiece({
  disabled,
  onPreview,
  onRemove,
  onRetry,
  piece,
}: {
  readonly disabled: boolean;
  readonly onPreview: (key: string) => void;
  readonly onRemove: (key: string) => void;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly piece: ShelfImagePiece<StagedAttachment>;
}) {
  const failed = piece.transfer === "failed";
  const sending = piece.transfer === "sending";
  const retries = failed && piece.retryable;
  return (
    <li
      aria-busy={busy(piece.transfer) || undefined}
      className={classes(
        "shelf-piece",
        "shelf-piece--image",
        failed && "shelf-piece--failed",
        piece.transfer === "paused" && "shelf-piece--paused",
        sending && "shelf-piece--sending",
      )}
      data-shelf-piece={piece.key}
    >
      <button
        aria-label={retries ? piece.retryLabel : `Preview ${piece.name}`}
        className="shelf-piece__frame"
        data-shelf-focus=""
        disabled={retries && disabled}
        onClick={() => (retries ? onRetry([piece.key]) : onPreview(piece.key))}
        title={piece.label}
        type="button"
      >
        <img alt="" draggable={false} src={piece.preview} />
        <TransferVeil transfer={piece.transfer} />
      </button>
      {sending ? null : (
        <button
          aria-label={piece.removeLabel}
          className="shelf-piece__badge"
          onClick={() => onRemove(piece.key)}
          title="Remove"
          type="button"
        >
          <Icon name="close" />
        </button>
      )}
    </li>
  );
});

/** A file: a document marked with its kind, its name, and where its upload stands. */
export const FilePiece = memo(function FilePiece({
  disabled,
  onPreview,
  onRemove,
  onRetry,
  piece,
}: {
  readonly disabled: boolean;
  readonly onPreview: ((key: string) => void) | null;
  readonly onRemove: (key: string) => void;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly piece: ShelfFilePiece<StagedAttachment>;
}) {
  const failed = piece.transfer === "failed";
  const sending = piece.transfer === "sending";
  const preview = piece.transfer === "ready" && piece.source.part ? onPreview : null;
  const tile = (
    <>
      <span aria-hidden className="shelf-piece__well">
        <DocumentBadge kind={piece.badge} />
        <TransferVeil transfer={piece.transfer} />
      </span>
      <span aria-hidden className="shelf-piece__text">
        <span className="shelf-piece__title">{piece.name}</span>
        <span className="shelf-piece__subtitle">{piece.detail}</span>
      </span>
    </>
  );
  return (
    <li
      aria-busy={busy(piece.transfer) || sending || undefined}
      aria-label={piece.label}
      className={classes(
        "shelf-piece",
        "shelf-piece--file",
        "shelf-piece--card",
        failed && "shelf-piece--failed",
        piece.transfer === "paused" && "shelf-piece--paused",
        sending && "shelf-piece--sending",
      )}
      data-shelf-piece={piece.key}
      title={piece.name}
    >
      {preview ? (
        <button
          aria-label={"Preview " + piece.name}
          className="shelf-piece__open"
          data-shelf-focus=""
          onClick={() => preview(piece.key)}
          type="button"
        >
          {tile}
        </button>
      ) : (
        tile
      )}
      {failed && piece.retryable ? (
        <button
          aria-label={piece.retryLabel}
          className="shelf-piece__action shelf-piece__action--retry"
          disabled={disabled}
          onClick={() => onRetry([piece.key])}
          title="Try again"
          type="button"
        >
          <Icon name="reload" />
        </button>
      ) : null}
      {sending ? null : (
        <button
          aria-label={piece.removeLabel}
          className="shelf-piece__action"
          data-shelf-focus={preview ? undefined : ""}
          onClick={() => onRemove(piece.key)}
          title="Remove"
          type="button"
        >
          <Icon name="close" />
        </button>
      )}
    </li>
  );
});

/** Where files dragged over the composer will land. */
export function DropGhost() {
  return (
    <li aria-hidden className="shelf-ghost">
      <Icon name="plus" />
    </li>
  );
}

function busy(transfer: string): boolean {
  return transfer === "uploading" || transfer === "checking";
}

/** An upload's state over its picture or well; nothing once it is ready. */
function TransferVeil({ transfer }: { readonly transfer: string }) {
  if (busy(transfer))
    return (
      <span aria-hidden className="shelf-piece__veil">
        <span className="spinner" />
      </span>
    );
  if (transfer === "paused")
    return (
      <span aria-hidden className="shelf-piece__veil">
        <span className="shelf-piece__pause">
          <Icon name="pause" />
        </span>
      </span>
    );
  if (transfer === "failed")
    return (
      <span aria-hidden className="shelf-piece__veil">
        <Icon name="alert-circle" />
      </span>
    );
  return null;
}

/** A document with its kind printed on it, in one neutral ink for every kind. */
function DocumentBadge({ kind }: { readonly kind: string }) {
  return (
    <span className="shelf-doc">
      <svg fill="none" viewBox="0 0 26 32">
        <path
          d="M4 1.25h12.4l8.35 8.35V28.5a2.25 2.25 0 0 1-2.25 2.25H4A2.25 2.25 0 0 1 1.75 28.5v-25A2.25 2.25 0 0 1 4 1.25Z"
          fill="currentColor"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeOpacity="0.55"
          strokeWidth="1.2"
        />
        <path
          d="M16.25 1.5v6a2 2 0 0 0 2 2h6.25"
          stroke="currentColor"
          strokeOpacity="0.55"
          strokeWidth="1.2"
        />
      </svg>
      <b>{kind}</b>
    </span>
  );
}
