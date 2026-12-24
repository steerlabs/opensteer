import type { ShellAuditEvent, ShellCloseReason, ShellSessionSummary } from "@opensteer/protocol";

/** Live sessions and history, in words. */

/** How long a session has been open. */
export function machineSessionElapsed(startedAt: string, now = Date.now()): string {
  const started = new Date(startedAt).getTime();
  if (!Number.isFinite(started)) return "just now";
  const seconds = Math.max(0, Math.floor((now - started) / 1_000));
  if (seconds < 60) return "less than a minute";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

export function machineSessionBytes(session: {
  readonly bytesIn: number;
  readonly bytesOut: number;
}): number {
  return session.bytesIn + session.bytesOut;
}

export function machineSessionLabel(session: ShellSessionSummary): string {
  const title = session.threadTitle.trim() === "" ? "Untitled thread" : session.threadTitle;
  return `Thread ${title} from ${session.callerMachineName}`;
}

/** Why a session ended, said the way the person who ended it would say it. */
export function machineSessionEndReason(reason: ShellCloseReason): string {
  switch (reason) {
    case "client-closed":
      return "the agent finished";
    case "target-closed":
      return "this computer closed it";
    case "run-ended":
      return "the run ended";
    case "stopped-by-owner":
      return "stopped by the owner";
    case "policy-changed":
      return "these settings changed";
    case "machine-revoked":
      return "the computer was removed";
    case "machine-disconnected":
      return "the computer went away";
    case "host-shutdown":
      return "Opensteer restarted";
    case "protocol-error":
      return "the connection broke";
    case "idle-timeout":
      return "it went idle";
    case "open-timeout":
      return "it never finished opening";
    case "open-failed":
      return "it could not be opened";
  }
}

/**
 * Records can go missing for several reasons — the helper, the Runner, the
 * Host, or a failed write — so the history says only what it knows: that it is
 * incomplete, and that what it kept is the beginning.
 */
export const machineHistoryTruncated = "History is incomplete; earlier requests were kept";

/**
 * One audited request, as a sentence rather than a wire record.
 *
 * The helper writes each record when the request arrives, before the operation
 * it asks for runs — so "Ran" and "Wrote" would claim an effect nobody
 * observed. Every label is therefore a request, and only a record that carries
 * an outcome of its own (a refusal, a channel's exit) states one.
 */
export function machineAuditLabel(event: ShellAuditEvent): string {
  switch (event.kind) {
    case "exec":
      return `Requested command ${event.command}`;
    case "sftp.open":
      return event.mode === "read"
        ? `Requested read of ${event.path}`
        : `Requested write to ${event.path}`;
    case "sftp.mutate":
      if (event.op === "mkdir") return `Requested new folder ${event.path}`;
      if (event.op === "remove") return `Requested removal of ${event.path}`;
      if (event.op === "rename") {
        return `Requested rename ${event.path} to ${event.target ?? "elsewhere"}`;
      }
      return `Requested change to ${event.path}`;
    case "forward":
      return `Requested a connection to ${event.host}:${event.port}`;
    case "denied":
      return event.detail.trim() === ""
        ? `Refused ${event.what}`
        : `Refused ${event.what}: ${event.detail}`;
    case "channel.closed":
      if (event.exitSignal !== undefined) return `Ended on signal ${event.exitSignal}`;
      return event.exitStatus === undefined ? "Ended" : `Exited ${event.exitStatus}`;
    case "truncated":
      return machineHistoryTruncated;
  }
}
