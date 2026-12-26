import { defaultTaskSymbol } from "@opensteer/core";
import { memo, type CSSProperties } from "react";
import {
  contactInitial,
  markColorPaint,
  type HostSnapshot,
  type TaskMark as ResolvedTaskMark,
  type TaskTone,
} from "@opensteer/client/host";
import { observeOffscreenCssAnimation } from "../../lib/visible-animation.js";
import { Icon } from "../icon.js";
import { IconGlyph } from "../icon-glyph.js";

export type TaskMarkSize = 16 | 20 | 22;

/**
 * Subject and identity only; lifecycle belongs beside it. A tile tinted with
 * the task's colour under its symbol, and a neutral tile when colour is missing.
 * Unnamed tasks show the default symbol.
 */
function TaskMarkTile({
  mark,
  size,
  quiet = false,
}: {
  readonly mark: ResolvedTaskMark;
  readonly size: TaskMarkSize;
  readonly quiet?: boolean;
}) {
  const paint = mark.color === null ? null : markColorPaint[mark.color];
  return (
    <span
      aria-hidden="true"
      className={`task-mark task-mark--${size}${quiet ? " task-mark--quiet" : ""}`}
      data-icon={mark.icon ?? undefined}
      data-color={mark.color ?? "neutral"}
      style={paint ? { background: paint.wash, color: paint.glyph } : undefined}
    >
      <IconGlyph icon={mark.icon ?? defaultTaskSymbol} />
    </span>
  );
}

export const TaskMark = memo(TaskMarkTile, sameTaskMarkProps);

/**
 * Whoever a chat is with, round where a task is a tile: the initial of its name, or the symbol
 * someone gave it.
 */
export function ContactAvatar({
  mark,
  name,
  size,
}: {
  readonly mark: ResolvedTaskMark;
  readonly name: string;
  readonly size: 16 | 20 | 26 | 30 | 72;
}) {
  const symbol = mark.icon === defaultTaskSymbol ? null : mark.icon;
  return (
    <span aria-hidden="true" className={`contact-avatar contact-avatar--${size}`}>
      {symbol ? <IconGlyph icon={symbol} /> : contactInitial(name)}
    </span>
  );
}

/** Rows build their mark afresh each render; what it draws is its icon and colour. */
function sameTaskMarkProps(
  left: Parameters<typeof TaskMarkTile>[0],
  right: Parameters<typeof TaskMarkTile>[0],
): boolean {
  return (
    left.size === right.size &&
    left.quiet === right.quiet &&
    left.mark.icon === right.mark.icon &&
    left.mark.color === right.mark.color
  );
}

/** A stable trailing slot; unread does not change a task's lifecycle. */
export function TaskState({
  state,
  sidebar = false,
  failureSeen = false,
  unread = false,
}: {
  readonly state: TaskTone;
  readonly sidebar?: boolean;
  readonly failureSeen?: boolean | undefined;
  readonly unread?: boolean;
}) {
  // The list stays still while the ring in the open conversation turns.
  return (
    <span aria-hidden="true" className={`task-state task-state--${state}`} data-state={state}>
      {state === "working" ? (
        sidebar ? (
          <svg className="task-state__activity" viewBox="0 0 12 12">
            <path
              d="M2 4v4M6 1v10M10 3v6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <WorkingRing />
        )
      ) : state === "asking" ? (
        sidebar ? (
          "Your turn"
        ) : (
          <span className="task-state__dot" />
        )
      ) : state === "failed" && !(failureSeen && unread) ? (
        <span className="task-state__disc" data-seen={failureSeen || undefined}>
          <svg viewBox="0 0 12 12">
            <path
              d="m4 4 4 4M8 4 4 8"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.7"
            />
          </svg>
        </span>
      ) : state === "waiting" ? (
        <svg className="task-state__pause" viewBox="0 0 12 12">
          <path
            d="M4.4 3.6v4.8M7.6 3.6v4.8"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.7"
          />
        </svg>
      ) : state === "stopped" && sidebar ? (
        <>Stopped{unread ? <span className="task-row__unread" /> : null}</>
      ) : unread ? (
        <span className="task-row__unread" />
      ) : null}
    </span>
  );
}

/**
 * Work in progress: one slow arc that traces the mark at work, in the colour
 * its tile wears, and ember on Chat, a neutral tile or on its own. Around a
 * task's tile it goes just before the tile, which it lies under. `settling`
 * closes it and lets it fade once the work stops.
 */
export function WorkingRing({
  mark,
  settling = false,
}: {
  readonly mark?: ResolvedTaskMark | null;
  readonly settling?: boolean;
}) {
  return (
    <span
      ref={settling ? undefined : observeOffscreenCssAnimation}
      aria-hidden="true"
      className="working-ring"
      data-settling={settling || undefined}
      style={
        mark && mark.color !== null
          ? ({ "--working-hue": markColorPaint[mark.color].glyph } as CSSProperties)
          : undefined
      }
    />
  );
}

/** A failure on a mark that has no row of its own to say it. A task that asks says so in its row. */
export function TaskBadge({ state }: { readonly state: TaskTone }) {
  return state === "failed" ? (
    <span className="task-badge">
      <TaskState state={state} />
    </span>
  ) : null;
}

export function taskStateWords(state: TaskTone): string {
  switch (state) {
    case "working":
      return "working";
    case "asking":
      return "asking";
    case "waiting":
      return "waiting";
    case "idle":
      return "idle";
    case "stopped":
      return "stopped";
    case "finished":
      return "finished";
    case "failed":
      return "couldn’t finish";
  }
}

/** Opensteer's own cursor: the product's ember, deepened the way task colours are. */
export const opensteerCursorPaint = "#a46149";

/**
 * Whether a cursor is Opensteer's own: Voice's and what it started, so the
 * cursor that leaves the pill keeps its color on the page it opened. What Voice
 * starts is a top-level task with no parent: Voice's delegation ties it back,
 * held while a call observes Voice's Thread.
 */
export function ownCursor(
  threadId: string,
  snapshot: Pick<HostSnapshot, "assignments" | "voiceThreadId">,
): boolean {
  const voice = snapshot.voiceThreadId;
  return (
    voice !== null &&
    (threadId === voice ||
      Object.values(snapshot.assignments).some(
        ({ parentThreadId, workerThread }) =>
          parentThreadId === voice && workerThread.id === threadId,
      ))
  );
}

export function taskCursorPaint(mark: ResolvedTaskMark, own: boolean): string {
  return own
    ? opensteerCursorPaint
    : mark.color === null
      ? "var(--surface-hover)"
      : markColorPaint[mark.color].cursor;
}

/** Words waiting on a conversation, unsent. It sits beside a row's state, never in its place. */
export function UnsentMark() {
  return (
    <span aria-hidden className="side-unsent" title="Unsent draft">
      <Icon name="pencil" />
    </span>
  );
}
