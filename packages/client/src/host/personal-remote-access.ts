import { homeFailureText } from "./failure-text.js";
import { clientIssue, presentClientIssue, deviceSignOutHint } from "../feedback/client-issue.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "./host-session-client.js";
import { HostClientRequestError, type HostClient } from "./client.js";
import { hostsDeployment } from "../computers/computers.js";
import { isSeparateSignIn } from "../computers/devices.js";
import type {
  PersonalRemoteAdministrationIntent,
  PersonalRemoteAdministrationStatus,
} from "@opensteer/protocol";
import type { AccountDeploymentDirectoryService } from "../connections/account-deployment-directory.js";
import { PersonalHostAccountLinkOperationIdSchema } from "@opensteer/control-plane-protocol";

export const remoteAccessDisconnectWarning =
  "Devices that open this computer from elsewhere will be signed out, and you may need to be at the computer to connect them again.";

export async function requestPersonalRemoteAccess(
  client: Pick<HostClient, "dispatch">,
  intent: PersonalRemoteAdministrationIntent,
) {
  const result = await client.dispatch({
    type: "personal.remoteAccess.request",
    intent,
    idempotencyKey: mutationIdempotencyKey("personal-remote-access"),
  });
  if (result.type !== "personal.remoteAccess.request")
    throw new Error("Unexpected remote access response");
  return result.operation;
}

export async function removeHostSession(
  client: Pick<HostClient, "dispatch" | "rpc" | "getSnapshot">,
  sessionId: import("@opensteer/core").AuthSessionId,
): Promise<void> {
  // Check again here so every Home answers the same way.
  const { sessions } = unwrapRpcResult(await client.rpc["sessions.list"]({}));
  const login = sessions.find((session) => session.id === sessionId);
  if (!login) return;
  const device = client.getSnapshot().machines.find((entry) => entry.id === login.deviceId);
  if (login.leftBehind || (login.deviceId && (!device || device.leftBehind)))
    throw new HostClientRequestError({
      code: "conflict",
      status: 409,
      message: "Couldn’t check this sign-in.",
    });
  if (!isSeparateSignIn(login, device && hostsDeployment(device) ? device.id : undefined))
    throw new HostClientRequestError({
      code: "conflict",
      status: 409,
      reason: "device-sign-out",
      message: deviceSignOutHint,
    });
  await client.dispatch({
    type: "session.revoke",
    sessionId,
    idempotencyKey: mutationIdempotencyKey("session"),
  });
}

/** The device signing in is the courier; only Host and Account receive link credentials. */
export async function linkPersonalHostAccount(
  client: Pick<HostClient, "dispatch">,
  account: Pick<
    AccountDeploymentDirectoryService,
    "issuePersonalHostAccountLinkChallenge" | "completePersonalHostAccountLink"
  >,
  authorityEnvelope: import("@opensteer/deployment-authority").HostDiscoveryEnvelope,
  name: string,
): Promise<void> {
  const operationId = PersonalHostAccountLinkOperationIdSchema.parse(
    `plo_${globalThis.crypto.randomUUID()}`,
  );
  const challenge = await account.issuePersonalHostAccountLinkChallenge({
    authorityEnvelope,
    name,
    operationId,
  });
  const approved = await client.dispatch({
    type: "personal.accountLink.approve",
    challenge,
    idempotencyKey: mutationIdempotencyKey("account-link-proof"),
  });
  if (approved.type !== "personal.accountLink.approve")
    throw new Error("Unexpected Account proof response");
  const completion = await account.completePersonalHostAccountLink(challenge.challengeId, {
    challengeCredential: challenge.challengeCredential,
    proof: approved.proof,
  });
  await client.dispatch({
    type: "personal.accountLink.complete",
    completion,
    idempotencyKey: mutationIdempotencyKey("account-link-complete"),
  });
}

/** Finishes an `activating` link through the Host; a fresh challenge would be refused. */
export async function resumePersonalHostAccountLink(
  client: Pick<HostClient, "dispatch">,
): Promise<void> {
  const resumed = await client.dispatch({
    type: "personal.accountLink.resume",
    idempotencyKey: mutationIdempotencyKey("account-link-resume"),
  });
  if (resumed.type !== "personal.accountLink.resume")
    throw new Error("Unexpected Account link response");
}

export interface PersonalRemoteAccessClientSnapshot {
  readonly status: PersonalRemoteAdministrationStatus | null;
  /** Reading the status failed. */
  readonly error: string | null;
  /** The last request failed, in a sentence a person can read. */
  readonly actionError: string | null;
  readonly working: boolean;
}

export class PersonalRemoteAccessClient {
  readonly #client: Pick<HostClient, "rpc" | "dispatch" | "subscribePersonalRemoteAccess">;
  readonly #listeners = new Set<() => void>();
  #snapshot: PersonalRemoteAccessClientSnapshot = {
    status: null,
    error: null,
    actionError: null,
    working: false,
  };
  #watch: AbortController | null = null;

  constructor(client: Pick<HostClient, "rpc" | "dispatch" | "subscribePersonalRemoteAccess">) {
    this.#client = client;
  }
  getSnapshot = (): PersonalRemoteAccessClientSnapshot => this.#snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  start(): () => void {
    const controller = new AbortController();
    this.#watch?.abort();
    this.#watch = controller;
    this.#observe(controller.signal);
    return () => controller.abort();
  }

  #observe(signal: AbortSignal): void {
    let reading = false;
    let invalidated = false;
    const refresh = async (): Promise<void> => {
      if (signal.aborted) return;
      if (reading) {
        invalidated = true;
        return;
      }
      reading = true;
      invalidated = false;
      try {
        const status = unwrapRpcResult(
          await this.#client.rpc["personal.remoteAccess.get"]({}, { signal }),
        );
        if (signal.aborted) return;
        this.#set({
          status,
          error: null,
        });
      } catch (error) {
        // Said in the app's words: a failure's own text (a validator's report, a socket's
        // error) is never put in front of a person.
        if (!signal.aborted)
          this.#set({
            error: presentClientIssue(
              clientIssue(error, { operation: "read", label: "your Opensteer account" }) ?? {
                code: "read-failed",
                resource: "your Opensteer account",
              },
            ).title,
          });
      } finally {
        reading = false;
        if (invalidated && !signal.aborted) void refresh();
      }
    };
    const detach = this.#client.subscribePersonalRemoteAccess(() => void refresh());
    signal.addEventListener("abort", detach, { once: true });
    void refresh();
  }

  request = async (intent: PersonalRemoteAdministrationIntent): Promise<void> => {
    await this.#run(async () => {
      await requestPersonalRemoteAccess(this.#client, intent);
    });
  };

  async #run(operation: () => Promise<void>): Promise<void> {
    if (this.#snapshot.working) return;
    this.#set({ working: true, actionError: null });
    try {
      await operation();
    } catch (error) {
      this.#set({
        actionError:
          // The Home's refusal in its words; never a report of input this app sent wrong.
          homeFailureText(error, "Something went wrong. Try again."),
      });
    } finally {
      this.#set({ working: false });
    }
  }

  #set(change: Partial<PersonalRemoteAccessClientSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) listener();
  }
}
