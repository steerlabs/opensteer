// The frame's height memory, held address and Escape handling are adapted from T3 Code, MIT,
// Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { useAssetImage } from "@opensteer/client/react";
import type { AttachmentId } from "@opensteer/core";
import { BoundedCache } from "@opensteer/shared/boundedCache";
import { VISUAL_DEFAULT_HEIGHT, visualEvent } from "@opensteer/shared/transcriptMedia";
import { handleModalKeyDown } from "./dialog.js";
import { ExternalLink } from "./external-link.js";
import { Icon } from "./icon.js";
import { useNativeBrowserOverlay } from "./native-browser-overlays.js";
import { useNearViewport } from "./use-near-viewport.js";

/** Each visual's last height in the conversation, so one scrolled back to opens at it. */
const knownHeights = new BoundedCache<string, number>({ maxEntries: 200 });

/** A refused address loads as an error page, which says nothing: a visual always reports in. */
const reportGraceMs = 1_500;
/** How long a page has to fit itself back into the column before its last height is taken. */
const settleMs = 150;

/**
 * An interactive page an agent drew, standing on the conversation's own ground. It opens over
 * the window in place: its frame never moves in the document, so what the reader did in it stays.
 */
export function TranscriptVisual({
  attachmentId,
  title,
}: {
  readonly attachmentId: AttachmentId;
  readonly title: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  const near = useNearViewport(box);
  const media = useAssetImage({ kind: "attachment", attachmentId }, "media", { enabled: near });
  // Once a page has reported in, its address is held: a renewed one would reload it and lose
  // what the reader did there.
  const [held, setHeld] = useState<string | null>(null);
  const src = held ?? media.image?.source ?? null;
  const [attempt, setAttempt] = useState(0);
  const [silentSrc, setSilentSrc] = useState<string | null>(null);
  const failed = held === null && (media.failed || (src !== null && src === silentSrc));
  const grace = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refreshed = useRef(false);
  useEffect(() => () => clearTimeout(grace.current), []);
  const reload = () => {
    refreshed.current = true;
    setSilentSrc(null);
    setAttempt((value) => value + 1);
    media.reload();
  };
  const awaitReport = () => {
    clearTimeout(grace.current);
    if (held !== null) return;
    grace.current = setTimeout(() => {
      if (refreshed.current) setSilentSrc(src);
      else reload();
    }, reportGraceMs);
  };

  const [height, setHeight] = useState(
    () => knownHeights.peek(attachmentId) ?? VISUAL_DEFAULT_HEIGHT,
  );
  // The conversation keeps the visual's place, at its old height, while it is open over it.
  const [place, setPlace] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const open = useNativeBrowserOverlay(expanded, undefined, "transcript-visual") && expanded;
  const close = () => setExpanded(false);
  useEffect(() => {
    if (expanded || place === null) return;
    const timer = setTimeout(() => setPlace(null), settleMs);
    return () => clearTimeout(timer);
  }, [expanded, place]);
  useEffect(() => {
    if (place === null) knownHeights.set(attachmentId, height);
  }, [attachmentId, height, place]);
  useLayoutEffect(() => {
    if (!open) return;
    // The top layer, which no scroller or transform clips. Taking the attribute away leaves it.
    // Without one, the layer's own styles still cover the window.
    if ("showPopover" in HTMLElement.prototype) layer.current?.showPopover();
    closeButton.current?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    // Passive, since React puts focus back in the frame after it runs layout cleanups.
    return () => expandButton.current?.focus({ preventScroll: true });
  }, [open]);

  const [link, setLink] = useState<string | null>(null);
  const receive = useEffectEvent((event: MessageEvent) => {
    const element = frame.current;
    if (!element?.contentWindow || event.source !== element.contentWindow) return;
    if (event.origin !== "null") return;
    const action = visualEvent(event.data);
    if (action?.type === "height") {
      clearTimeout(grace.current);
      refreshed.current = false;
      setHeld(src);
      setHeight(action.height);
      return;
    }
    // A page can say anything at any time: these answer only the reader, in this frame.
    if (element.ownerDocument.activeElement !== element) return;
    if (action?.type === "escape") close();
    // Escape is no user activation, but a press on a link is.
    if (action?.type === "link" && navigator.userActivation?.isActive !== false)
      setLink(action.url);
  });
  // Attached as the frame is, before paint: a fast page reports before passive effects run.
  useLayoutEffect(() => {
    const listener = (event: MessageEvent) => receive(event);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);

  if (failed)
    return (
      <div className="transcript-visual transcript-visual--failed" ref={box} role="status">
        <span>
          {media.updateRequired
            ? "Update Opensteer on the computer holding this file."
            : media.offline
              ? "Computer offline."
              : "This visual didn't load."}
        </span>
        <button
          aria-label={`Reload ${title}`}
          className="btn btn--small"
          onClick={reload}
          type="button"
        >
          <Icon name="reload" />
          Reload
        </button>
      </div>
    );
  return (
    <div className="transcript-visual" ref={box}>
      <div className="transcript-visual__frame" style={{ height: place ?? height }}>
        {src === null ? (
          <span className="visually-hidden" role="status">
            Loading {title}…
          </span>
        ) : (
          <div
            className={
              open
                ? "transcript-visual__layer transcript-visual__layer--open"
                : "transcript-visual__layer"
            }
            onKeyDown={
              open ? (event) => handleModalKeyDown(event, panel.current, close) : undefined
            }
            popover={open ? "manual" : undefined}
            ref={layer}
            role="presentation"
          >
            {open ? (
              <button
                aria-label="Close visual"
                className="dialog-scrim"
                onClick={close}
                tabIndex={-1}
                type="button"
              />
            ) : null}
            <div
              aria-labelledby={open ? titleId : undefined}
              aria-modal={open || undefined}
              className="transcript-visual__panel"
              ref={panel}
              role={open ? "dialog" : undefined}
            >
              {open ? (
                <header className="transcript-visual__header">
                  <h2 className="transcript-visual__title" id={titleId} title={title}>
                    {title}
                  </h2>
                  <button
                    aria-label="Close"
                    className="icon-btn"
                    onClick={close}
                    ref={closeButton}
                    type="button"
                  >
                    <Icon name="close" />
                  </button>
                </header>
              ) : null}
              <div className="transcript-visual__page">
                <iframe
                  allow="fullscreen"
                  // A new address is a new frame: navigating one adds a step to the app's history.
                  key={`${attempt}:${src}`}
                  onLoad={awaitReport}
                  ref={frame}
                  referrerPolicy="no-referrer"
                  sandbox="allow-scripts allow-forms"
                  src={src}
                  style={open ? { height } : undefined}
                  title={title}
                />
              </div>
              <div className="transcript-visual__link-track" role="status">
                {link ? (
                  <div className="transcript-visual__link">
                    <span className="transcript-visual__url">{link}</span>
                    <ExternalLink
                      className="btn btn--small"
                      href={link}
                      onOpen={() => setLink(null)}
                    >
                      Open link
                      <Icon name="external-link" />
                    </ExternalLink>
                    <button
                      aria-label="Dismiss"
                      className="icon-btn icon-btn--small"
                      onClick={() => setLink(null)}
                      type="button"
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                ) : null}
              </div>
              {open ? (
                // Tab leaves a frame for whatever follows it, unseen by this document's keys.
                <span
                  onFocus={(event) =>
                    (event.relatedTarget === closeButton.current
                      ? frame
                      : closeButton
                    ).current?.focus()
                  }
                  tabIndex={0}
                />
              ) : null}
            </div>
          </div>
        )}
      </div>
      {src === null ? null : (
        <div className="transcript-visual__marks">
          <button
            aria-label={`Expand ${title}`}
            className="mark transcript-visual__expand"
            onClick={() => {
              setPlace(height);
              setExpanded(true);
            }}
            ref={expandButton}
            title="Expand"
            type="button"
          >
            <Icon name="expand" />
          </button>
        </div>
      )}
    </div>
  );
}
