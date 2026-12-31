import type { FastifyBaseLogger } from "fastify";
import type { CloudComputerSetupFailure, ProblemCode } from "@opensteer/protocol/problems";
import type { CloudComputerReport } from "@opensteer/control-plane-protocol";

/**
 * The Account service gives each failure one stable `jsonPayload.event` name for
 * operators to alert on. The fields have the same names in every event:
 * `computerId`, `code`, `phase`, `minutes`, `step`, `waitedMs`, `pool`, `free`, `codes`,
 * `status`, `company`, `accountId` and a redacted `error`. A name here is a contract with the alert files: rename one
 * only with its alert.
 */
export const accountEvents = {
  "account.browser_signup.counts": "info",
  "account.browser_signup.refused": "info",
  /** A person paid and has no working Cloud Computer. Pages. */
  "account.cloud_computer.not_ready": "error",
  /** The provisioner recorded a failed setup. */
  "account.cloud_computer.setup_failed": "error",
  /** Claiming a ready Home for its buyer failed. */
  /** A Cloud Computer's run of outages has lasted the limit, and none of them is paged now. */
  "account.cloud_computer.unstable": "warn",
  /** A ready Cloud Computer has not sent its health report for an hour. */
  "account.cloud_computer.report_missing": "warn",
  /** A Cloud Computer's lapse is over. It is kept until a person deletes it. */
  "account.cloud_computer.deletion_due": "warn",
  /** A Cloud Computer's health report names a problem that needs someone. */
  "account.cloud_computer.unhealthy": "warn",
  /** A billing pass step failed; it is retried every 60 seconds. */
  "account.billing.failed": "error",
  /** A deleted computer's subscription was cancelled late: look for a renewal to refund. */
  "account.billing.cancelled_late": "error",
  /** A deleted computer is not settled with Stripe an hour after its request. */
  "account.billing.deletion_unsettled": "error",
  /** Fewer than two free backup targets or egress endpoints: checkout or browsing will stop. */
  "account.pool.low": "warn",
  /** Removing a deleted computer's stored backups is not finished; it is retried. */
  "account.backup.erasure_pending": "error",
  /** The settings of an instance leave out a native browser app that is registered. */
  "account.browser_apps.paused": "warn",
  /** A sign-in used the one the operator allowed with `company-operator-main.js allow`. */
  "account.company.allowance_used": "info",
  /** Every Cloud Computer is given this release from now on. */
  "account.home_release.named": "info",
  /** The newest public release is given to nobody. Said once for each reason. */
  "account.home_release.refused": "warn",
  /** A heartbeat request was not answered with success. */
  "account.heartbeat.failed": "warn",
  /** One person's cloud browser was stopped from `/stop`. */
  "account.browser_stop.applied": "warn",
  /** A `/stop` press from an allowlisted owner was refused (throttled with a count). */
  "account.browser_stop.refused": "warn",
} as const satisfies Record<string, "error" | "warn" | "info">;
export type AccountEvent = keyof typeof accountEvents;

export interface AccountEventFields {
  readonly company?: string;
  readonly accountId?: string;
  readonly actorAccountId?: string;
  readonly count?: number;
  readonly newLastHour?: number;
  readonly peopleIn?: number;
  readonly waiting?: number;
  readonly stopsLastHour?: number;
  readonly computerId?: string;
  readonly code?: string;
  readonly phase?: string;
  readonly minutes?: number;
  readonly step?: string;
  readonly waitedMs?: number;
  readonly pool?: "backup" | "egress" | "computer";
  readonly free?: number;
  readonly codes?: readonly ProblemCode[];
  readonly status?: number | "unreachable";
  readonly error?: Record<string, unknown>;
  /** An error the logger serializes; only where the runbook's own logs carried one before. */
  readonly err?: unknown;
  readonly type?: string;
  readonly message?: string;
  readonly home?: string;
  readonly version?: string;
}

/** Writes one event: `{ event, ...fields }`, with the runbook's words as its message. */
export function logAccountEvent(
  log: Pick<FastifyBaseLogger, "error" | "warn" | "info">,
  event: AccountEvent,
  fields: AccountEventFields = {},
  message: string = event,
): void {
  log[accountEvents[event]]({ event, ...fields }, message);
}

/** A Cloud Computer's setup failure as one code: the provisioner's error or the claim's. */
export function cloudComputerSetupFailure(
  lastError: CloudComputerReport["lastError"],
  claim: "timeout" | "setup-failed" | "claim-failed" | null,
): CloudComputerSetupFailure | undefined {
  if (claim)
    return (
      {
        timeout: "claim-timeout",
        "setup-failed": "claim-setup-failed",
        "claim-failed": "claim-failed",
      } as const
    )[claim];
  if (!lastError) return undefined;
  const codes: Record<NonNullable<CloudComputerReport["lastError"]>, CloudComputerSetupFailure> = {
    "A bootstrap token is required to create this Cloud Computer.": "bootstrap-missing",
    "The provider has a newer Cloud Computer generation.": "newer-generation",
    "The Cloud Computer has more than one server for this generation.": "duplicate-server",
    "The Cloud Computer did not become ready before its deadline.": "readiness-timeout",
    "The Cloud Computer reported a different Home identity for this generation.":
      "identity-mismatch",
    "The Cloud Computer provider operation failed.": "provider-failed",
    "The Cloud Computer DNS operation failed.": "dns-failed",
  };
  return codes[lastError];
}
