import { OpensteerError } from "@opensteer/core";

/** A cloud browser that an agent waited for and that did not open. The command was never sent. */
export const browserNotOpened = (full: boolean) =>
  new OpensteerError({
    code: "runner_offline",
    reason: "browser-not-opened",
    message: full
      ? "No room for this cloud browser right now."
      : "This cloud browser did not open in time.",
    next: full ? "Try again in a minute." : "Try again.",
  });
export const isBrowserNotOpened = (error: unknown): error is OpensteerError =>
  error instanceof OpensteerError && error.reason === "browser-not-opened";
