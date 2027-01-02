import type { ClientIssue } from "../feedback/client-issue.js";
import type { ClientConnectionState } from "./connection-controller.js";

export function homeWakeLabel(state: ClientConnectionState) {
  return state.homeWake === "delayed"
    ? "Opensteer is taking longer than usual"
    : state.homeWake === "waiting"
      ? "Waking Opensteer"
      : null;
}

export function connectionNotice(state: ClientConnectionState): ClientIssue | null {
  if (state.homeWake && state.issue?.code === "connection") return null;
  if (!state.showInterruption || state.phase === "idle" || state.phase === "ready") return null;
  const issue = state.issue;
  return (
    issue && {
      ...issue,
      ...(state.name ? { name: state.name } : {}),
      ...(state.route ? { route: state.route } : {}),
      ...(state.asleep !== undefined ? { asleep: state.asleep } : {}),
      ...(state.signedOut ? { signedOut: true } : {}),
      target: state.target,
    }
  );
}
export function showsClientLive(state: ClientConnectionState): boolean {
  return state.phase !== "idle" && state.phase !== "blocked" && !state.showInterruption;
}
