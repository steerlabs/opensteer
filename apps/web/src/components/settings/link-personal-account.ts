import {
  linkPersonalHostAccount,
  RemoteAccessPortError,
  type HomeAccountLinkCourier,
  type HostClient,
} from "@opensteer/client/host";
import { declareAccountUnderstanding } from "@opensteer/control-plane-protocol";
import {
  IssuePersonalHostAccountLinkChallengeResponseSchema,
  CompletePersonalHostAccountLinkResponseSchema,
} from "@opensteer/protocol";
import type { PersonalRemoteAdministrationStatus } from "@opensteer/protocol";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";

interface AccountLinkFrom {
  readonly bridge: OpensteerDesktopBridge | null;
  readonly hostClient: Pick<HostClient, "dispatch">;
  readonly name: string;
  /** The app and the Opensteer it links are on the same computer. */
  readonly ownComputer?: boolean;
  readonly portalOrigin: string | null;
}

/** Whether an Opensteer can be signed in to its account from here. */
export function canLinkAccount({ bridge, ownComputer, portalOrigin }: AccountLinkFrom): boolean {
  if (portalOrigin !== null) return true;
  if (!bridge) return false;
  return Boolean(
    ownComputer || (bridge.issuePersonalAccountLinkChallenge && bridge.completePersonalAccountLink),
  );
}

/**
 * Whatever this app reaches the person's Account through. The app signs in to the Account itself,
 * and links the Opensteer of its own computer whole; a browser links in the Account's own page.
 */
export function homeAccountCourier(from: AccountLinkFrom): HomeAccountLinkCourier {
  const { bridge, hostClient, name, portalOrigin } = from;
  if (bridge && from.ownComputer) return () => bridge.linkPersonal();
  const issue = bridge?.issuePersonalAccountLinkChallenge;
  const complete = bridge?.completePersonalAccountLink;
  return bridge && issue && complete
    ? (authorityEnvelope) =>
        linkPersonalHostAccount(
          hostClient,
          {
            issuePersonalHostAccountLinkChallenge: (request) => issue.call(bridge, request),
            completePersonalHostAccountLink: (_challengeId, request) =>
              complete.call(bridge, request),
          },
          authorityEnvelope,
          name,
        )
    : (authorityEnvelope) =>
        linkAccountThroughPortal({ authorityEnvelope, hostClient, name, portalOrigin });
}

/**
 * A plain browser links through the Account portal in a popup: the portal
 * signs the person in and is the courier for the link credentials. Every
 * failure is a sentence a person can read.
 */
export async function linkAccountThroughPortal(input: {
  readonly authorityEnvelope: PersonalRemoteAdministrationStatus["authorityEnvelope"];
  readonly hostClient: Pick<HostClient, "dispatch">;
  readonly name: string;
  readonly portalOrigin: string | null;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const portal = input.portalOrigin;
  if (!portal) throw new RemoteAccessPortError("Opensteer accounts aren’t available here.");
  const origin = new URL(portal).origin;
  const nonce = globalThis.crypto.randomUUID();
  const url = new URL("/personal-host-link", origin);
  url.searchParams.set("origin", window.location.origin);
  url.searchParams.set("nonce", nonce);
  declareAccountUnderstanding(url);
  const popup = window.open(url, "_blank", "popup,width=520,height=640");
  if (!popup) throw new RemoteAccessPortError("Allow the sign-in window to open, then try again.");
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let ready: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  const readiness = new Promise<void>((resolve, reject) => {
    ready = resolve;
    rejectReady = reject;
  });
  const receive = (event: MessageEvent<unknown>) => {
    if (
      event.origin !== origin ||
      event.source !== popup ||
      typeof event.data !== "object" ||
      event.data === null
    )
      return;
    const data = event.data as Record<string, unknown>;
    if (data.nonce !== nonce) return;
    if (data.kind === "cancelled") {
      const error = new RemoteAccessPortError("Signing in was cancelled.");
      rejectReady?.(error);
      for (const call of pending.values()) call.reject(error);
      pending.clear();
      return;
    }
    if (data.kind === "ready") {
      ready?.();
      return;
    }
    const call = typeof data.kind === "string" ? pending.get(data.kind) : undefined;
    if (!call) return;
    pending.delete(String(data.kind));
    if (data.error)
      call.reject(
        new RemoteAccessPortError("Adding this computer to your account didn’t finish. Try again."),
      );
    else call.resolve(data.result);
  };
  window.addEventListener("message", receive);
  const stop = (error: Error) => {
    rejectReady?.(error);
    for (const call of pending.values()) call.reject(error);
    popup.close();
  };
  const timeout = setTimeout(
    () => stop(new RemoteAccessPortError("Signing in took too long. Try again.")),
    5 * 60_000,
  );
  const abort = () => stop(new RemoteAccessPortError("Signing in was cancelled."));
  input.signal?.addEventListener("abort", abort, { once: true });
  const call = (kind: string, payload: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      pending.set(kind, { resolve, reject });
      popup.postMessage({ kind, input: payload, nonce }, origin);
    });
  try {
    await readiness;
    await linkPersonalHostAccount(
      input.hostClient,
      {
        issuePersonalHostAccountLinkChallenge: async (challenge) =>
          IssuePersonalHostAccountLinkChallengeResponseSchema.parse(
            await call("challenge", challenge),
          ),
        completePersonalHostAccountLink: async (_challengeId, completion) =>
          CompletePersonalHostAccountLinkResponseSchema.parse(await call("complete", completion)),
      },
      input.authorityEnvelope,
      input.name,
    );
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", abort);
    window.removeEventListener("message", receive);
    popup.close();
  }
}
