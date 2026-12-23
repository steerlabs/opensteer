import type { TaskTone } from "@opensteer/client/host";
import { useRef, type ReactNode } from "react";
import { Icon } from "../icon.js";
import { useBarYield } from "./bar-yield.js";
import { TaskState, taskStateWords } from "./task-mark.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The sheet's edge, under a place on a phone: who the conversation is with —
 * mark or orb, name, and whether it needs the reader — tapped or dragged to
 * open the whole conversation or put it away; beside it, the way back to the
 * conversation alone.
 */
export function SheetHandle({
  mark,
  onToggle,
  open,
  picture = null,
  title,
  tone,
}: {
  readonly mark: ReactNode;
  readonly onToggle: (open: boolean) => void;
  readonly open: boolean;
  /** The conversation's own page, when it is not the one shown. */
  readonly picture?: ReactNode;
  readonly title: string;
  readonly tone: TaskTone | null;
}) {
  const { nav } = useWorkspace();
  const start = useRef<number | null>(null);
  const dragged = useRef(false);
  const words = tone === null ? "" : taskStateWords(tone);
  const rowRef = useRef<HTMLDivElement | null>(null);
  // The name truncates first; then the chevron, the mark, the state and the
  // picture give way. Hide computer never does: it leads back to the page above.
  useBarYield(rowRef, 4);
  return (
    <div className="thread__sheet-row" ref={rowRef}>
      <button
        aria-expanded={open}
        aria-label={`${title}${words ? ` — ${words}` : ""}. ${open ? "Show less of the conversation" : "Show the conversation"}`}
        className="thread__sheet-handle"
        onClick={() => {
          // The drag that ended here already decided.
          if (dragged.current) dragged.current = false;
          else onToggle(!open);
        }}
        onPointerDown={(event) => {
          start.current = event.clientY;
          dragged.current = false;
        }}
        onPointerUp={(event) => {
          const from = start.current;
          start.current = null;
          if (from === null || Math.abs(event.clientY - from) < 24) return;
          dragged.current = true;
          onToggle(event.clientY < from);
        }}
        type="button"
      >
        <span aria-hidden className="thread__sheet-grip" />
        <span aria-hidden className="thread__sheet-mark" data-yield={2}>
          {mark}
        </span>
        <span className="thread__sheet-name" data-yield-name>
          {title}
        </span>
        {/* A question is in the conversation under this row, which opens on it. */}
        {tone === null || tone === "asking" ? null : (
          <span className="conv-header__yield" data-yield={3}>
            <TaskState state={tone} />
          </span>
        )}
        <span className="conv-header__yield" data-yield={1}>
          <Icon
            className={open ? "thread__sheet-chevron" : "thread__sheet-chevron is-up"}
            name="chevron-down"
          />
        </span>
      </button>
      {picture === null ? null : (
        <span className="conv-header__yield" data-yield={4}>
          {picture}
        </span>
      )}
      <button
        aria-label="Hide computer"
        className="icon-btn thread__sheet-hide"
        onClick={() => nav.hideComputer()}
        title="Hide computer"
        type="button"
      >
        <Icon name="monitor-off" />
      </button>
    </div>
  );
}
