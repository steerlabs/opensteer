import { NativeBrowserOverlay } from "./native-browser-overlays.js";
import { observeVisualViewportKeyboardInset } from "./visual-viewport-keyboard.js";
import { LayerDocument, WindowLayer } from "./window-layer.js";
import { createContext, use, useEffect, useId, useRef, type ReactNode } from "react";
import { Icon, type IconName } from "./icon.js";
import { fromLivePage } from "../ui-utils.js";
import { useReadFailed } from "./read-gate.js";

const focusableSelector = "iframe, summary, a[href], button, textarea, input, select, [tabindex]";

interface DialogProps {
  /** Controls beside the close button, such as a ⋯ menu of the dialog's rarer actions. */
  actions?: ReactNode;
  children: ReactNode;
  /** Takes over from another dialog in place, so it does not enter again. */
  continued?: boolean;
  footer?: ReactNode;
  /**
   * A question with two answers, asked with a picture of what it is about: the mark over the title
   * says, before any word is read, whether this pauses, removes or moves something.
   */
  question?: DialogQuestion;
  /**
   * Shows a one-time secret (or is about to): a failed read of the page behind it neither closes
   * it nor takes the secret away. Only the person closing it does. Draw such a dialog in its
   * gate's `overlay`, outside the page's disabled fieldset, so its copy buttons still work.
   */
  holdsSecret?: boolean;
  /** Names the dialog for the control whose `aria-controls` points at it. */
  id?: string | undefined;
  labelledBy?: string;
  onClose: () => void;
  /** Where focus goes back to on close, when that is not what had it as the dialog opened. */
  returnFocusTo?: HTMLElement | null;
  title: ReactNode;
  /** A short question with two answers, which a full-width dialog would strand. */
  narrow?: boolean;
  wide?: boolean;
  /**
   * A whole place of its own over the window (Settings): its body is laid out by what it holds,
   * edge to edge, and names itself, so the title only labels it and the close button stands in
   * its corner. Full screen on a narrow window.
   */
  large?: boolean;
}

/** The mark over a question dialog's title: in the colour of what it does, or what it is about. */
export type DialogQuestion =
  | { readonly icon: IconName; readonly tone: "accent" | "amber" | "danger" | "neutral" }
  | { readonly art: ReactNode };

/** Whether a dialog is open around this one, which then opens in it. */
const InDialog = createContext(false);

/**
 * The shared modal: scrim, Escape/scrim close, focus trap, and focus
 * restoration to the opener. Every overlay in the product uses this shell so
 * behavior is consistent.
 *
 * A dialog is drawn over the whole window, after the app (window-layer.tsx). One opened from
 * another dialog is drawn inside that one instead: it is over the window already, and it is
 * that dialog's, in its look (Settings dresses what opens from it) and its keyboard.
 */
export function Dialog({ holdsSecret = false, ...props }: DialogProps) {
  // Inside a page whose last read failed nothing acts: a dialog closes without acting, unless it
  // holds a secret shown once, which a failed refresh behind it must not destroy.
  const failed = useReadFailed() && !holdsSecret;
  const nested = use(InDialog);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  useEffect(() => {
    if (failed) close.current();
  }, [failed]);
  if (failed) return null;
  const content = (
    <InDialog value>
      <DialogContent {...props} />
    </InDialog>
  );
  return (
    <NativeBrowserOverlay source="dialog">
      <WindowLayer inPlace={nested}>{content}</WindowLayer>
    </NativeBrowserOverlay>
  );
}

function DialogContent({
  actions,
  children,
  continued = false,
  footer,
  id,
  labelledBy,
  onClose,
  returnFocusTo = null,
  title,
  narrow,
  question,
  wide,
  large,
}: Omit<DialogProps, "holdsSecret">) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // In Safari the keyboard can pan the page as well as covering its bottom.
  useEffect(() => {
    const layer = dialogRef.current?.parentElement;
    const view = layer?.ownerDocument.defaultView;
    if (!layer || !view) return;
    return observeVisualViewportKeyboardInset(view, (bottom) => {
      const viewport = view.visualViewport;
      const covered = viewport?.scale === 1 && viewport.height < view.innerHeight;
      layer.toggleAttribute("data-keyboard", covered);
      layer.style.top = covered ? `${Math.max(0, viewport.offsetTop)}px` : "";
      layer.style.bottom = covered ? `${bottom}px` : "";
      // The focused field may now be below the scrollable body's new bottom.
      const field = layer.ownerDocument.activeElement;
      if (covered && field?.closest(".dialog-layer") === layer)
        field.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }, []);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  // Read while the dialog first renders, before a field inside it takes focus.
  const doc = use(LayerDocument) ?? document;
  const active = doc.activeElement;
  const openerRef = useRef(
    returnFocusTo ??
      (doc.defaultView && active instanceof doc.defaultView.HTMLElement ? active : null),
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = openerRef.current;
    // A field that asked for focus (`autoFocus`) is where the person starts; a dialog with none
    // lands on its close button. A place of its own lands on itself instead: its first Tab
    // reaches its first control, and nothing in it is marked as chosen before the person chooses.
    if (!dialog.contains(doc.activeElement)) (large ? dialog : closeRef.current)?.focus();

    // A step can remove its own focused control without re-rendering the dialog. A child
    // opened in a separate window layer can also outlive the control that opened it.
    const changes = new MutationObserver((records) => {
      if (records.some((record) => record.removedNodes.length)) recoverDialogFocus(doc);
    });
    changes.observe(dialog, { childList: true, subtree: true });
    return () => {
      changes.disconnect();
      recoverDialogFocus(doc, opener);
    };
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) =>
    handleModalKeyDown(event, dialogRef.current, onClose);

  return (
    <div
      className={continued ? "dialog-layer dialog-layer--continued" : "dialog-layer"}
      role="presentation"
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        className="dialog-scrim"
        aria-label="Close dialog"
        onClick={onClose}
        tabIndex={-1}
      />
      <div
        ref={dialogRef}
        className={
          large
            ? "dialog dialog--large"
            : question
              ? "dialog dialog--narrow dialog--question"
              : wide
                ? "dialog dialog--wide"
                : narrow
                  ? "dialog dialog--narrow"
                  : "dialog"
        }
        id={id}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
      >
        <header className="dialog__header">
          {!question ? null : "art" in question ? (
            question.art
          ) : (
            <span aria-hidden className={`dialog__mark dialog__mark--${question.tone}`}>
              <Icon name={question.icon} />
            </span>
          )}
          <h2 className={large ? "dialog__title visually-hidden" : "dialog__title"} id={labelledBy}>
            {title}
          </h2>
          {actions}
          <button
            ref={closeRef}
            type="button"
            className="icon-btn"
            aria-label="Close"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="dialog__body">{children}</div>
        {footer ? <footer className="dialog__footer">{footer}</footer> : null}
      </div>
    </div>
  );
}

/**
 * Asks once before something is taken away or put back, each thing it does on a line of its own.
 * `children` is what is said when it did not happen.
 */
export function ConfirmDialog({
  busy = null,
  children,
  confirm,
  lines,
  onClose,
  onConfirm,
  title,
}: {
  /** What the button says while it happens; null while it waits to be pressed. */
  readonly busy?: string | null;
  readonly children?: ReactNode;
  readonly confirm: string;
  readonly lines: readonly string[];
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  readonly title: string;
}) {
  const titleId = useId();
  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            aria-disabled={busy !== null}
            className="btn btn--danger"
            onClick={() => {
              if (busy === null) onConfirm();
            }}
            type="button"
          >
            {busy ?? confirm}
          </button>
        </>
      }
      labelledBy={titleId}
      narrow
      onClose={onClose}
      title={<span id={titleId}>{title}</span>}
    >
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {children}
    </Dialog>
  );
}

/**
 * What a question dialog's answer does, one plain line each with its own mark; a line that deletes
 * something is the only one drawn in red.
 */
export interface DialogFact {
  readonly icon: IconName;
  readonly text: ReactNode;
  /** It deletes something. */
  readonly danger?: boolean;
}

export function DialogFacts({ facts }: { readonly facts: readonly DialogFact[] }) {
  return (
    <ul className="dialog-facts">
      {facts.map(({ danger = false, icon, text }, index) => (
        <li
          className={
            danger ? "dialog-facts__item dialog-facts__item--danger" : "dialog-facts__item"
          }
          key={index}
        >
          <Icon aria-hidden name={icon} />
          <span>{text}</span>
        </li>
      ))}
    </ul>
  );
}

// A field, popover or other dialog that took focus keeps it. If the opener is gone or
// can no longer take focus, the last layer in document order is the one still on top.
function recoverDialogFocus(doc: Document, opener?: HTMLElement | null) {
  if (doc.activeElement !== doc.body) return;
  if (opener?.isConnected) opener.focus();
  if (doc.activeElement !== doc.body) return;
  const dialogs = doc.querySelectorAll<HTMLElement>(".dialog-layer > .dialog");
  dialogs[dialogs.length - 1]?.focus({ preventScroll: true });
}

/**
 * A modal's keyboard: Escape closes it, and Tab stays inside it. Shared by
 * every overlay so they behave alike.
 */
export function handleModalKeyDown(
  event: React.KeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
  onClose: () => void,
): void {
  if (event.key === "Escape") {
    if (fromLivePage(event)) return;
    event.stopPropagation();
    onClose();
    return;
  }
  if (event.key !== "Tab" || event.defaultPrevented || !container) return;
  const active = container.ownerDocument.activeElement;
  const focusable = [...container.querySelectorAll<HTMLElement>(focusableSelector)].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled") &&
      !element.closest("[inert]") &&
      // A link under a closed disclosure can have an offset parent but no visible box.
      (element.checkVisibility?.({ visibilityProperty: true }) ??
        (element.offsetParent !== null && !element.closest("details:not([open]) > :not(summary)"))),
  );
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && (active === first || active === container)) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first?.focus();
  }
}
