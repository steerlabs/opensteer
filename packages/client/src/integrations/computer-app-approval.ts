import { macAppIdentityOf, type DesktopAppIdentity } from "@opensteer/integration-core";
import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "../host/index.js";
import { invalidateComputerSetupRequests } from "./computer-setup-requests.js";

export async function reviewComputerAppApproval(
  host: Pick<HostClient, "rpc">,
  setupRequestId: string,
  signal?: AbortSignal,
) {
  return unwrapRpcResult(
    await host.rpc["integration.computer.setup.review"](
      { setupRequestId },
      signal ? { signal } : undefined,
    ),
  );
}
export type ComputerAppApprovalReview = Awaited<ReturnType<typeof reviewComputerAppApproval>>;

export async function respondComputerAppApproval(
  host: Pick<HostClient, "dispatch">,
  setupRequestId: string,
  decision: "allow" | "deny",
) {
  const result = await host.dispatch({
    type: "integration.computer.setup.respond",
    setupRequestId,
    decision,
    idempotencyKey: mutationIdempotencyKey(`computer-app-answer:${setupRequestId}`),
  });
  if (result.type !== "integration.computer.setup.respond")
    throw new Error("The approval was not recorded.");
  invalidateComputerSetupRequests(host);
}

/** One thing an approval lets agents do, or keeps from them. */
export interface ComputerAppApprovalAbility {
  readonly allowed: boolean;
  readonly text: string;
}

/**
 * An approval as every surface shows it: what it is for, what agents may then
 * do, and the technical facts folded away. Only transient owner review
 * surfaces may render it.
 */
export interface ComputerAppApprovalView {
  /** What stands for it: the app's own icon, or every app. */
  readonly mark: "app" | "apps";
  /** The question, naming what is approved. */
  readonly title: string;
  readonly name: string;
  /** Which computer, where there are several, and why it was asked. */
  readonly context: string | null;
  /** A desktop app: a Mac app's own icon marks it, a Windows or Linux app its initial. */
  readonly app: DesktopAppIdentity | null;
  readonly runnerId: string;
  readonly abilities: readonly ComputerAppApprovalAbility[];
  readonly warning: string | null;
  readonly details: { readonly label: string; readonly text: string } | null;
}

export function computerAppApprovalView(
  review: ComputerAppApprovalReview,
  /** The computer it is on, where the person has more than one to tell apart. */
  computerName: string | null = null,
): ComputerAppApprovalView {
  const { request, app } = review;
  const why = request.reason ?? (request.threadTitle ? `For “${request.threadTitle}”` : null);
  const base = {
    context: [computerName ? `On ${computerName}` : null, why].filter(Boolean).join(" · ") || null,
    runnerId: request.runnerId,
  };
  if (request.kind === "policy")
    return {
      ...base,
      mark: "apps",
      title: "Allow apps automatically?",
      name: "Any app",
      app: null,
      abilities: [
        { allowed: true, text: "Use any app a task needs, including new ones" },
        { allowed: false, text: "Never password managers or terminals" },
        { allowed: false, text: "Apps you limited or blocked stay that way" },
      ],
      warning: "This includes browsers, Mail and System Settings, signed in as you.",
      details: null,
    };
  // A Windows or Linux app rides beside the Mac-only `app` slots.
  const desktop = review.desktopApp;
  const resolved = app ?? desktop ?? null;
  const identity: DesktopAppIdentity | null =
    app?.identity ??
    request.app ??
    desktop?.identity ??
    ("desktopApp" in request ? request.desktopApp : undefined) ??
    null;
  const name = review.name ?? identity?.displayName ?? request.definitionId;
  const writes = request.access === "read-write";
  // A desktop app is used through its window; any other app through its data.
  const mac = identity !== null;
  // Only a Mac is operated in the background; elsewhere acting takes the person's pointer.
  const sharedPointer = identity !== null && macAppIdentityOf(identity) === null;
  return {
    ...base,
    mark: identity ? "app" : "apps",
    title: `Allow ${name}?`,
    name,
    app: identity,
    abilities: [
      { allowed: true, text: mac ? "See what’s on screen" : "Read its data" },
      writes
        ? {
            allowed: true,
            text: sharedPointer
              ? "Click and type using your pointer and keyboard"
              : mac
                ? "Click, type and make changes"
                : "Add and change things",
          }
        : { allowed: false, text: "No changes" },
    ],
    warning:
      resolved?.risk === "elevated"
        ? "It can reach your files, signed-in accounts or settings."
        : null,
    details: resolved ? { label: "Details", text: resolved.path } : null,
  };
}
