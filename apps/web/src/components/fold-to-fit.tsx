import { observeResize } from "@opensteer/shared/resizeObserver";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { canvasFont, textWidth } from "./text-width.js";

/** The field moves above the toolbar before its controls give up their labels. */
export const composerFold = {
  field: 0,
  assignee: 1,
  computer: 2,
  access: 3,
  reasoning: 4,
  reasoningMeter: 5,
  model: 6,
} as const;

/**
 * A line of controls holding one row that fits itself into whatever the
 * line's other controls leave it, by folding marked parts in stages instead of
 * letting the browser squeeze every label at once.
 *
 * A part of the line marked `data-fold="n"` receives `data-folded` once the
 * row (see `FoldRow`) does not fit with only the stages below n folded;
 * CSS decides what folding means for it. A part that also declares
 * `data-fold-floor="px"` is first shortened, to no less than that width, and
 * folded only when shortening is not enough. A part that declares
 * `data-fold-text` keeps room for that text whole on one line, in its own
 * font, until its stage folds; text of more than one line needs the whole
 * line, so it always folds. That room is measured in the same pass as the
 * row, so the row is never fitted against a room that has since changed.
 * Nothing in the row may shrink on its own: overflow has to show at the row's
 * edge, where it is measured, not as one control sliding under the next. The
 * row is one line, always; it never wraps or stacks.
 *
 * The line's width is measured, never the viewport's: the same composer sits
 * in a full window, a split pane and a phone, and only its own width says what
 * fits. Each pass starts unfolded, so the result depends on nothing but the
 * width and the content and cannot oscillate; resize-triggered fitting runs in
 * the next animation frame, so its writes cannot resize another observer's box
 * during notification delivery.
 */
export function FoldToFit({ children, className }: { children: ReactNode; className: string }) {
  const lineRef = useRef<HTMLDivElement | null>(null);
  const gaugeRef = useRef<HTMLSpanElement | null>(null);

  useLayoutEffect(() => {
    const line = lineRef.current;
    const gauge = gaugeRef.current;
    if (!line || !gauge) return;
    const state: FitState = {
      dirty: true,
      fontEpoch: 0,
      lastLineWidth: 0,
      lastRowWidth: 0,
    };
    const fit = () => fitLine(line, state);
    fit();
    // The gauge spans the line's width at no height. Stacking and wrapping
    // change the line's height and the row's width, so observing either would
    // feed the observer its own result; the gauge changes only when the width
    // the line is given does.
    const stopResize = observeResize([gauge], fit);
    // A new model name, an account pill arriving, Stop appearing beside Send,
    // a field's words changing: the width is unchanged but what has to fit in
    // it is not. Folding writes no attribute watched here, so it never
    // retriggers itself. Mutations inside the composer editor are ignored
    // unless `data-fold-text` itself mutated, so typing does not re-fold.
    const mutation = new MutationObserver((records) => {
      let relevant = false;
      for (const record of records) {
        if (record.type === "attributes") {
          relevant = true;
          break;
        }
        if (!insideComposerEditor(record.target)) {
          relevant = true;
          break;
        }
      }
      if (!relevant) return;
      state.dirty = true;
      fit();
    });
    mutation.observe(line, {
      attributeFilter: ["data-fold-text"],
      characterData: true,
      childList: true,
      subtree: true,
    });
    // Labels measured in a fallback face are the wrong width once the real one
    // arrives. A document that loads no fonts (a test DOM) has none to wait for.
    const onFontsLoaded = () => {
      state.fontEpoch += 1;
      state.dirty = true;
      fit();
    };
    const fonts = "fonts" in document ? document.fonts : null;
    fonts?.addEventListener("loadingdone", onFontsLoaded);
    return () => {
      stopResize();
      mutation.disconnect();
      fonts?.removeEventListener("loadingdone", onFontsLoaded);
    };
  }, []);

  return (
    <div className={`fold-to-fit ${className}`} ref={lineRef}>
      <span aria-hidden className="fold-to-fit__gauge" ref={gaugeRef} />
      {children}
    </div>
  );
}

/** The row a `FoldToFit` line fits. */
export function FoldRow({ children, className }: { children: ReactNode; className: string }) {
  return (
    <div className={className} data-fold-row="">
      {children}
    </div>
  );
}

interface FitState {
  dirty: boolean;
  fontEpoch: number;
  lastLineWidth: number;
  lastRowWidth: number;
}

function insideComposerEditor(node: Node): boolean {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest('[data-composer-input], [contenteditable="true"]') != null;
}

/**
 * Folds stage by stage until the row fits. A stage with a floor is first
 * shortened, and folded only when shortening is not enough. Avoids needless
 * attribute/style churn and redundant forced layouts when width shrinks or
 * nothing changed.
 */
function fitLine(line: HTMLElement, state: FitState): void {
  const row = line.querySelector<HTMLElement>("[data-fold-row]");
  if (!row) return;
  const lineWidth = line.clientWidth;
  const rowWidth = row.clientWidth;
  if (
    !state.dirty &&
    lineWidth > 0 &&
    rowWidth > 0 &&
    lineWidth === state.lastLineWidth &&
    rowWidth === state.lastRowWidth
  ) {
    return;
  }
  const parts = [...line.querySelectorAll<HTMLElement>("[data-fold]")];
  const anyModified = parts.some(
    (part) => part.dataset.folded !== undefined || part.style.maxWidth !== "",
  );
  const shrinking =
    !state.dirty && lineWidth > 0 && state.lastLineWidth > 0 && lineWidth < state.lastLineWidth;

  if (!state.dirty && !anyModified) {
    if (row.scrollWidth <= rowWidth) {
      state.lastLineWidth = lineWidth;
      state.lastRowWidth = rowWidth;
      return;
    }
  } else if (shrinking && anyModified) {
    if (row.scrollWidth <= rowWidth) {
      state.lastLineWidth = lineWidth;
      state.lastRowWidth = rowWidth;
      return;
    }
  } else {
    for (const part of parts) {
      if (part.dataset.folded !== undefined) delete part.dataset.folded;
      if (part.style.maxWidth !== "") part.style.removeProperty("max-width");
      const room = textRoom(part, state.fontEpoch);
      const nextMinWidth = room === null ? "" : room === wholeLine ? "100%" : `${room}px`;
      if (part.style.minWidth !== nextMinWidth) {
        if (nextMinWidth === "") part.style.removeProperty("min-width");
        else part.style.minWidth = nextMinWidth;
      }
    }
  }

  state.dirty = false;
  const byStage = new Map<number, HTMLElement[]>();
  for (const part of parts) {
    const stage = stageOf(part);
    const members = byStage.get(stage);
    if (members) members.push(part);
    else byStage.set(stage, [part]);
  }
  const stages = [...byStage.keys()].sort((left, right) => left - right);

  for (const stage of stages) {
    const overflow = row.scrollWidth - row.clientWidth;
    if (overflow <= 0) break;
    const members = byStage.get(stage)!;
    // When shrinking from an already-folded state, skip stages that are already folded.
    if (shrinking && members.every((part) => part.dataset.folded !== undefined)) continue;
    let shortened = false;
    for (const part of members) {
      if (shorten(part, overflow)) shortened = true;
    }
    if (shortened && row.scrollWidth <= row.clientWidth) break;
    for (const part of members) {
      if (part.style.maxWidth !== "") part.style.removeProperty("max-width");
      if (part.style.minWidth !== "") part.style.removeProperty("min-width");
      if (part.dataset.folded === undefined) part.dataset.folded = "";
    }
  }
  state.lastLineWidth = line.clientWidth;
  state.lastRowWidth = row.clientWidth;
}

/**
 * Takes the row's overflow out of one part's width, down to no less than its
 * floor; whether that was enough is the caller's next measurement. The extra
 * pixel absorbs the rounding in the row's integer measurements.
 */
function shorten(part: HTMLElement, overflow: number): boolean {
  const floor = Number(part.dataset.foldFloor);
  if (!floor) return false;
  const width = part.getBoundingClientRect().width;
  if (width <= floor) return false;
  const target = Math.floor(width - overflow - 1);
  const next = `${Math.max(target, floor)}px`;
  if (part.style.maxWidth === next) return false;
  part.style.maxWidth = next;
  return true;
}

/** The room asked for by text that cannot be one line. */
const wholeLine = Number.POSITIVE_INFINITY;

const textRoomCache = new WeakMap<
  HTMLElement,
  { readonly text: string; readonly fontEpoch: number; readonly room: number | null }
>();

/**
 * The border-box width that shows a part's `data-fold-text` whole on one line
 * in its own font, `wholeLine` for text of several lines, or null when it
 * declares none or nothing can measure it.
 */
function textRoom(part: HTMLElement, fontEpoch: number): number | null {
  const text = part.dataset.foldText;
  if (!text) return null;
  if (text.includes("\n")) return wholeLine;
  const cached = textRoomCache.get(part);
  if (cached && cached.text === text && cached.fontEpoch === fontEpoch) return cached.room;
  const style = getComputedStyle(part);
  const width = textWidth(canvasFont(style), text);
  if (width === null) return null;
  const edges =
    (Number.parseFloat(style.paddingLeft) || 0) +
    (Number.parseFloat(style.paddingRight) || 0) +
    (Number.parseFloat(style.borderLeftWidth) || 0) +
    (Number.parseFloat(style.borderRightWidth) || 0);
  const room = Math.ceil(width + edges);
  textRoomCache.set(part, { text, fontEpoch, room });
  return room;
}

function stageOf(part: HTMLElement): number {
  return Number(part.dataset.fold);
}
