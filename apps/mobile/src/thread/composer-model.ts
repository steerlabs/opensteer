/**
 * What the composer bar shows, decided away from the bar that shows it.
 *
 * The bar has one job that is genuinely stateful — a message and its
 * idempotency key — and a second that is only arithmetic: which control is in
 * the round slot and whether the settings row is on screen. The second is
 * here so it can be read and tested without a renderer, and so the component
 * is left with layout.
 *
 * Expansion is derived, never stored. A stored flag would have to be cleared on
 * every path that empties the field, and one missed path leaves a two-row bar
 * over an empty thread.
 */

export type ComposerAction = "send" | "stop" | "resume" | "voice";

export type ComposerShape = "capsule" | "rounded";

export interface ComposerState {
  /**
   * What the draft carries beside its words that is a message on its own: the
   * files staged on it, uploaded or not, and the places chosen for it. A page
   * the bar picked up by itself is not counted — it neither opens the bar nor
   * makes a message — so the capsule stays a capsule beside it.
   */
  readonly attachments: number;
  /**
   * Every staged file is on the Host and every chosen place has been read;
   * words never go on without them.
   */
  readonly attachmentsReady: boolean;
  /** False while the Host is unreachable: a message is never queued blind. */
  readonly canRespond: boolean;
  /** What stops this Thread accepting anything, in words, or null. */
  readonly disabledReason: string | null;
  /** A resting docked field shows a single line and the number of attachments. */
  readonly compactAtRest?: boolean;
  readonly focused: boolean;
  /** A durable message this phone still owes the Host. */
  readonly pendingCommand: boolean;
  /**
   * A native menu or a sheet raised from the bar is on screen. It takes first
   * responder away from the field, and without this the row holding the control
   * that opened it would leave while the menu is still anchored to it.
   */
  readonly presenting: boolean;
  /**
   * The draft answers an earlier message. Like a file it opens the bar, to show
   * what is being answered; unlike one it is never a message on its own.
   */
  readonly quote?: boolean;
  /** An archived Thread: its transcript stays, its composer does not. */
  readonly readOnly: boolean;
  /**
   * A Stop holds messages, which Resume sends on. Writing a message sends
   * them on too, so Resume only takes the empty bar's circle.
   */
  readonly resumable?: boolean;
  readonly running: boolean;
  readonly sending: boolean;
  readonly text: string;
  /** The open Request is answered by choosing, so there is nothing to type. */
  readonly textHidden: boolean;
  /** Voice can be started from this bar. */
  readonly voice: boolean;
}

export interface ComposerView {
  /** The single round control at the trailing edge, or nothing to put there. */
  readonly action: ComposerAction | null;
  readonly canSend: boolean;
  readonly expanded: boolean;
  /** Archived: one sentence where the field would be, and no controls. */
  readonly readOnly: boolean;
  readonly shape: ComposerShape;
  readonly showField: boolean;
  readonly showPills: boolean;
}

export function composerView(state: ComposerState): ComposerView {
  const hasContent = state.text.trim().length > 0 || state.attachments > 0;
  const blocked = state.disabledReason !== null || !state.canRespond || state.readOnly;
  // Text, not trimmed text: a space typed on purpose has already changed the
  // bar's shape, and having it snap back would be the bar arguing.
  const expanded =
    !state.readOnly &&
    (state.focused ||
      state.presenting ||
      (state.compactAtRest !== true &&
        (state.text.length > 0 || state.attachments > 0 || state.quote === true)));
  return {
    // One circle, never two. A run with something typed keeps Send, because the
    // typed thing is what the person came back for; Stop stays reachable in the
    // bar's own menu for exactly that case. With nothing to send and nothing
    // running, the circle is voice where it exists, rather than a Send that
    // cannot be pressed. An archived thread has no circle at all: a control that
    // can never be used is worse than no control.
    action: state.readOnly
      ? null
      : state.textHidden
        ? state.running
          ? "stop"
          : null
        : stateAction(state, hasContent),
    canSend:
      !blocked && !state.sending && !state.pendingCommand && state.attachmentsReady && hasContent,
    expanded,
    readOnly: state.readOnly,
    shape: expanded ? "rounded" : "capsule",
    showField: !state.textHidden && !state.readOnly,
    showPills: expanded,
  };
}

function stateAction(state: ComposerState, hasContent: boolean): ComposerAction {
  if (hasContent) return "send";
  if (state.running) return "stop";
  if (state.resumable === true && state.quote !== true) return "resume";
  return state.voice ? "voice" : "send";
}
