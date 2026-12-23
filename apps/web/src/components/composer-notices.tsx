import { feedbackActions } from "@opensteer/client/feedback";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./icon.js";

/**
 * What stands between the person and their next message, in one stack above the message box: one
 * card style, always in this order, so a card never trades places with another. The computer comes
 * first, since nothing below it works until it does; then what this task and this message need.
 */
const order = {
  /** The main computer is moving, paused or asleep. */
  computer: 0,
  away: 1,
  /** Opensteer Passwords could have signed the agent in. */
  passwords: 2,
  /** The account this task runs on is out of usage. */
  usage: 3,
  /** The task has ended, or is Done. */
  ended: 4,
  /** What the next message does: summarizes first, or moves the task to another engine. */
  next: 5,
  /** Something the person asked of this task was refused. */
  refused: 6,
  /** Messages that wait could not be read. */
  waiting: 7,
  voice: 8,
  /** Why this message can't go now, or didn't. */
  blocked: 9,
  unsaved: 10,
  context: 11,
  failed: 12,
} as const;

interface Slot {
  readonly element: HTMLElement | null;
  readonly hold: (element: HTMLElement | null) => void;
}
const SlotContext = createContext<Slot | null>(null);

/** Everything in it says its notices in the one `ComposerNoticeSlot` it holds. */
export function ComposerNotices({ children }: { readonly children: ReactNode }) {
  const [element, hold] = useState<HTMLElement | null>(null);
  const slot = useMemo(() => ({ element, hold }), [element]);
  return <SlotContext value={slot}>{children}</SlotContext>;
}

export function ComposerNoticeSlot() {
  const slot = useContext(SlotContext);
  return <div className="composer-notices" ref={slot?.hold} />;
}

/** A message box and its stack right above it, unless the view around it already places one. */
export function ComposerNoticeArea({ children }: { readonly children: ReactNode }) {
  const outer = useContext(SlotContext);
  if (outer) return <>{children}</>;
  return (
    <ComposerNotices>
      <ComposerNoticeSlot />
      {children}
    </ComposerNotices>
  );
}

export interface ComposerNoticeProps {
  readonly about: keyof typeof order;
  /** `failed`: something went wrong. `waiting`: it passes, or the person can end it. */
  readonly tone?: "plain" | "waiting" | "failed";
  readonly icon?: IconName | ReactNode;
  /** What is so. */
  readonly title: ReactNode;
  /** Why, or what to do. */
  readonly detail?: ReactNode;
  readonly action?:
    | {
        readonly label: string;
        readonly run: () => void;
        readonly disabled?: boolean | undefined;
        readonly title?: string | undefined;
      }
    | null
    | undefined;
  readonly onClose?: (() => void) | undefined;
}

export function ComposerNotice({
  about,
  action,
  detail,
  icon,
  onClose,
  title,
  tone = "plain",
}: ComposerNoticeProps) {
  const slot = useContext(SlotContext);
  const mark = icon ?? (tone === "plain" ? "info" : "alert-circle");
  const card = (
    <div
      className={`composer-notice composer-notice--${tone}`}
      data-about={about}
      role={tone === "failed" ? "alert" : "status"}
      style={{ order: order[about] }}
    >
      <span aria-hidden className="composer-notice__icon">
        {typeof mark === "string" ? <Icon name={mark as IconName} /> : mark}
      </span>
      <p className="composer-notice__words">
        <span className="composer-notice__title">{title}</span>
        {detail ? <span className="composer-notice__detail">{detail}</span> : null}
      </p>
      {action ? (
        <button
          className="btn btn--small"
          disabled={action.disabled}
          onClick={action.run}
          title={action.title}
          type="button"
        >
          {action.label}
        </button>
      ) : null}
      {onClose ? (
        <button
          aria-label={feedbackActions.close}
          className="icon-btn composer-notice__close"
          onClick={onClose}
          title={feedbackActions.close}
          type="button"
        >
          <Icon name="close" />
        </button>
      ) : null}
    </div>
  );
  if (!slot) return card;
  return slot.element ? createPortal(card, slot.element) : null;
}
