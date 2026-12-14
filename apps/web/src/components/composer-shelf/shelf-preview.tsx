import { useEffect, useRef } from "react";
import { handleModalKeyDown } from "../dialog.js";
import { Icon } from "../icon.js";
import { NativeBrowserOverlay } from "../native-browser-overlays.js";
import { WindowLayer } from "../window-layer.js";

/**
 * A photo on the shelf, as large as the window allows: its name and kind
 * under it. Escape, the scrim or Close put it away, and focus goes back to the
 * piece it was opened from.
 */
export function ShelfPreview(props: {
  readonly detail: string;
  readonly name: string;
  readonly onClose: () => void;
  readonly src: string;
}) {
  return (
    <NativeBrowserOverlay source="shelf-preview">
      <WindowLayer>
        <PreviewLayer {...props} />
      </WindowLayer>
    </NativeBrowserOverlay>
  );
}

function PreviewLayer({
  detail,
  name,
  onClose,
  src,
}: {
  readonly detail: string;
  readonly name: string;
  readonly onClose: () => void;
  readonly src: string;
}) {
  const layer = useRef<HTMLDivElement | null>(null);
  const close = useRef<HTMLButtonElement | null>(null);
  const opener = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  useEffect(() => {
    const returnTo = opener.current;
    close.current?.focus();
    return () => {
      if (returnTo?.isConnected) returnTo.focus();
    };
  }, []);
  return (
    <div
      className="shelf-preview"
      onKeyDown={(event) => handleModalKeyDown(event, layer.current, onClose)}
      ref={layer}
      role="presentation"
    >
      <button
        aria-label="Close preview"
        className="shelf-preview__scrim"
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />
      <figure aria-label={name} aria-modal="true" className="shelf-preview__figure" role="dialog">
        <img alt={name} className="shelf-preview__image" src={src} />
        <figcaption className="shelf-preview__caption">
          <span className="shelf-preview__name" title={name}>
            {name}
          </span>
          <span>{detail}</span>
          <button
            aria-label="Close"
            className="icon-btn icon-btn--small"
            onClick={onClose}
            ref={close}
            type="button"
          >
            <Icon name="close" />
          </button>
        </figcaption>
      </figure>
    </div>
  );
}
