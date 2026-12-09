import {
  messageDeliveryActions,
  type MessageDeliveryAction,
  type MessageDeliveryPhase,
} from "@opensteer/client/host";
import { useQuietMoment } from "@opensteer/client/react";
import { memo, type ReactNode } from "react";

const defaultCopy = {
  delete: "Delete",
  edit: "Edit",
  remove: "Remove local copy",
  retry: "Send again",
  sending: "Sending…",
  restoring: "Returning to draft",
  waiting: "Waiting to send",
};

/** How long a message being sent on a good connection says nothing at all. */
const quietMs = 1_000;

/**
 * A person's own message that is still on this device, drawn where the
 * delivered message will stand: delivery is a change of state in place, not a
 * second bubble. Waiting dims the bubble at once; sending only once a moment
 * has passed; a refusal outlines it, with Edit and Delete beneath. The bubble
 * is the caller's `.msg--user`.
 */
export const MessageDelivery = memo(function MessageDelivery(props: {
  readonly children: ReactNode;
  readonly phase: MessageDeliveryPhase;
  /** When this message was first shown, in epoch milliseconds: the quiet moment counts from it. */
  readonly since: number;
  readonly attempted: boolean;
  /** A send the computer may already have received. */
  readonly unconfirmed?: boolean;
  /** False for every waiting message of a run but the last. */
  readonly showStatus: boolean;
  /** The refusal in full, "Not sent. Message is too long."; shown only when rejected. */
  readonly rejection?: string | null;
  readonly onAction?: ((action: MessageDeliveryAction) => void) | undefined;
  /** What a waiting message says instead of "Waiting to send", such as while the main computer is asleep. */
  readonly waiting?: string | null | undefined;
}) {
  const copy = props.waiting ? { ...defaultCopy, waiting: props.waiting } : defaultCopy;
  const quiet = useQuietMoment(props.phase === "sending" ? props.since : null, quietMs);
  const dimmed = props.phase === "waiting" || (props.phase === "sending" && !quiet);
  const onAction = props.onAction;
  // Inline only when refused; a waiting message is taken back from its own menu
  // (`messageDeliveryActions`), so a run of waiting bubbles reserves no line.
  const actions =
    onAction === undefined || (props.phase !== "rejected" && props.phase !== "restoring")
      ? []
      : messageDeliveryActions(props.phase, props.attempted, props.unconfirmed === true);
  const status =
    props.phase === "rejected" || props.phase === "restoring"
      ? props.phase
      : !props.showStatus || props.phase === "delivered"
        ? null
        : props.phase === "waiting"
          ? "waiting"
          : quiet
            ? null
            : "sending";
  return (
    <div
      className={[
        "delivery",
        dimmed ? "delivery--pending" : "",
        props.phase === "rejected" ? "delivery--rejected" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {props.children}
      {status === null ? null : (
        <div className="delivery__status" key={status} role="status">
          {status === "rejected" ? (
            <span className="delivery__reason">{props.rejection ?? null}</span>
          ) : (
            <span>{copy[status]}</span>
          )}
          {actions.length === 0 || onAction === undefined ? null : (
            <span className="delivery__actions">
              {actions.map((name) => (
                <button
                  className="delivery__action"
                  key={name}
                  onClick={() => onAction(name)}
                  type="button"
                >
                  {name === "dont-send" ? copy.delete : copy[name]}
                </button>
              ))}
            </span>
          )}
        </div>
      )}
    </div>
  );
});
