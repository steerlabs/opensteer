import { homeRefusalText } from "@opensteer/client/failure-text";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { throwIfAborted } from "@opensteer/shared/throwIfAborted";
import { delay } from "@opensteer/shared/delay";
import {
  ApprovePersonalHostAccountLinkRequestSchema,
  ApprovePersonalHostAccountLinkResponseSchema,
  ConfigurePersonalRemoteAccessRequestSchema,
  ConsumePersonalHostAccountLinkRequestSchema,
  PersonalHostAccountLinkErrorResponseSchema,
  LocalBootstrapSchema,
  PersonalRemoteAccessStatusSchema,
  PersonalHostAccountUnlinkStepRequestSchema,
  PersonalRemoteAdministrationOperationSchema,
  RequestPersonalHostReachRequestSchema,
  ResumePersonalHostAccountLinkRequestSchema,
  PublishPersonalConnectProjectionRequestSchema,
  type HostApiClient,
  type ConfigurePersonalRemoteAccessRequest,
  type PublishPersonalConnectProjectionRequest,
} from "@opensteer/protocol";
import type {
  IssuePersonalHostAccountLinkChallengeResponse,
  CompletePersonalHostAccountLinkResponse,
  RevokeConnectRequest,
} from "@opensteer/control-plane-protocol";
import {
  ConnectCredentialResponseSchema,
  RevokeConnectRequestSchema,
  RevokeConnectResponseSchema,
} from "@opensteer/control-plane-protocol";
import {
  DeploymentIdSchema,
  EnvironmentIdSchema,
  HostInstanceIdSchema,
  HostKeyFingerprintSchema,
  RunnerIdSchema,
  type EnvironmentId,
  type RunnerId,
} from "@opensteer/core";
import { apiVersionHeaders, hostKeyFingerprint } from "@opensteer/deployment-authority";
import { z } from "zod";
import {
  HostVersionMismatchError,
  verifyAccessEndpoint,
  type VerifiedHostEndpoint,
} from "@opensteer/client/connections";
import { createDesktopHostApi } from "../connections/desktop-host-api.js";
import { clientTimeoutError } from "@opensteer/client/connections";
import type { PersonalDeploymentManifest } from "../secrets/personal-deployment-store.js";
import {
  PersonalHostRuntimeRecordSchema,
  type PersonalHostRuntimeRecord,
} from "./personal-host-runtime.js";

export interface PersonalHostBootstrapResult {
  readonly runnerEnrollmentToken: string | null;
}

export interface PersonalHostControlPort {
  bootstrap(
    origin: string,
    manifest: PersonalDeploymentManifest,
    ownerClaimToken: string,
    signal: AbortSignal,
  ): Promise<PersonalHostBootstrapResult>;
  /**
   * Signs this app's owner session back in (the one it already holds, or a new one) and returns
   * its id. `present`: the person just signed in to their Opensteer account again, so the Home
   * reads that session as signed in moments ago ("Confirm it's you" without Touch ID).
   */
  claimOwner(
    origin: string,
    manifest: PersonalDeploymentManifest,
    ownerClaimToken: string,
    signal: AbortSignal,
    options?: { readonly present?: true },
  ): Promise<string>;
  ensureAgentHome(origin: string, deploymentId: string, signal: AbortSignal): Promise<void>;
  waitForHost(
    origin: string,
    manifest: PersonalDeploymentManifest,
    signal: AbortSignal,
  ): Promise<VerifiedHostEndpoint>;
  /**
   * The messaging service's own loopback readiness route. It is answered by the
   * messaging process rather than the Host, but it is polled through this port
   * because it is the supervisor's one HTTP seam: a second injected fetch would
   * be a second place for loopback request policy to drift.
   */
  waitForMessaging(origin: string, deploymentId: string, signal: AbortSignal): Promise<void>;
  /**
   * Whether this Deployment has any non-revoked external messaging connections
   * (such as Slack) that require `channel-runtime` at boot. When false, the
   * supervisor leaves `channel-runtime` stopped until demanded.
   */
  hasExternalMessagingConnections?(
    origin: string,
    deploymentId: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  waitForRunner(
    origin: string,
    deploymentId: string,
    environmentId: EnvironmentId,
    runnerId: RunnerId,
    signal: AbortSignal,
    /** Hears what the Host says it is still waiting for, on each not-ready answer. */
    onPending?: (pending: "agent-home" | undefined) => void,
  ): Promise<void>;
  checkPluginAgentWorkStopped?(
    origin: string,
    deploymentId: string,
    environmentId: EnvironmentId,
    runnerId: RunnerId,
    stoppedSince: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  waitForBrowserPlacement(
    origin: string,
    deploymentId: string,
    environmentId: EnvironmentId,
    runtimeId: string,
    signal: AbortSignal,
  ): Promise<void>;
  /**
   * Whether the running Host says Opensteer moved to another computer (`/healthz` answers
   * `superseded: true`, for good). Null when it didn't answer.
   */
  superseded?(origin: string, deploymentId: string, signal: AbortSignal): Promise<boolean | null>;
}

export class PersonalOwnerClaimRequiredError extends Error {
  constructor() {
    super(
      "The Personal Host could not create its passwordless local owner through the same-machine bootstrap contract.",
    );
    this.name = "PersonalOwnerClaimRequiredError";
  }
}

/**
 * A Host that answered has decided. No amount of waiting turns a settled
 * refusal — an expired session, a rejected request, a shape this Desktop
 * cannot read — into readiness, so the polls below surface it instead of
 * sleeping on it until their caller's deadline expires.
 */
export class PersonalHostBootstrapRefusedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "PersonalHostBootstrapRefusedError";
  }
}

/**
 * What a person reads when a call to this computer's Home failed for no reason the Home gave: it
 * never answered (a socket closed, nothing listening), or its answer is not one this build reads.
 * A Home's refusal is worded by `homeRefusalText` (`PersonalHostRefusalError`); every other
 * failure of a call to it is this sentence, the original kept as its cause for the log.
 */
export class PersonalHostCallFailedError extends Error {
  constructor(cause: unknown) {
    super(
      "Opensteer couldn't get an answer from this computer's Opensteer. Try again in a moment.",
      { cause },
    );
    this.name = "PersonalHostCallFailedError";
  }
}

/** A Home's answer read by `schema`; one this build cannot read is a failed call, never a report. */
function hostAnswer<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new PersonalHostCallFailedError(parsed.error);
  return parsed.data;
}

/** The Home gave no answer, or said to ask again, so nothing is known to be wrong with it. */
class PersonalHostUnansweredError extends PersonalHostCallFailedError {}

/** A request that never answered is a failed call; a cancellation stays itself. */
async function answered(signal: AbortSignal, request: () => Promise<Response>): Promise<Response> {
  try {
    return await request();
  } catch (error) {
    if (signal.aborted) throw error;
    throw new PersonalHostUnansweredError(error);
  }
}

/** The longest one question waits for its answer before it is put again. */
const maximumAnswerMs = 30_000;
const unanswered = (error: unknown): boolean => error instanceof PersonalHostUnansweredError;

export class NativePersonalHostControl implements PersonalHostControlPort {
  readonly #fetch: PersonalHostFetch;
  readonly #pollIntervalMs: number;
  readonly #requestTimeoutMs: number;

  constructor(
    options: {
      readonly fetch?: PersonalHostFetch;
      readonly pollIntervalMs?: number;
      readonly requestTimeoutMs?: number;
    } = {},
  ) {
    this.#fetch = options.fetch ?? ((_deploymentId, input, init) => globalThis.fetch(input, init));
    this.#pollIntervalMs = boundedDuration(options.pollIntervalMs ?? 250, "Host poll interval");
    this.#requestTimeoutMs = boundedDuration(
      options.requestTimeoutMs ?? 2_000,
      "Host request timeout",
    );
  }

  async superseded(
    origin: string,
    deploymentId: string,
    signal: AbortSignal,
  ): Promise<boolean | null> {
    try {
      return await this.#ask(signal, async (deadline) => {
        const response = await this.#request(
          deploymentId,
          new URL("/healthz", origin),
          deadline,
          false,
          "GET",
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        const answer = z
          .object({ ok: z.literal(true), superseded: z.literal(true).optional() })
          .safeParse(await readBoundedJson(response, personalHostJsonOptions(4 * 1_024)));
        return answer.success ? answer.data.superseded === true : null;
      });
    } catch {
      return null;
    }
  }

  async waitForHost(
    origin: string,
    manifest: PersonalDeploymentManifest,
    signal: AbortSignal,
  ): Promise<VerifiedHostEndpoint> {
    const expectedDeploymentId = DeploymentIdSchema.parse(manifest.deploymentId);
    const expectedHostInstanceId = HostInstanceIdSchema.parse(manifest.hostInstanceId);
    const expectedFingerprint = HostKeyFingerprintSchema.parse(manifest.hostKeyFingerprint);
    return this.#ask(
      signal,
      async (deadline) => {
        const health = await this.#request(
          manifest.deploymentId,
          new URL("/healthz", origin),
          deadline,
          false,
          "GET",
        );
        if (!health.ok) throw new Error(`Host health returned HTTP ${health.status}.`);
        const verified = await verifyAccessEndpoint({
          expectedDeploymentId,
          fetch: (input, init) => this.#fetch(manifest.deploymentId, input, init ?? {}),
          kind: "canonical",
          origin,
          signal: deadline,
          timeoutMs: maximumAnswerMs,
        });
        const discovery = verified.discovery;
        if (
          discovery.hostInstanceId !== expectedHostInstanceId ||
          !verified.discoveryEnvelope ||
          hostKeyFingerprint(verified.discoveryEnvelope.publicKey.spki) !== expectedFingerprint
        ) {
          throw new PersonalHostAuthorityMismatchError();
        }
        return verified;
      },
      (error) =>
        !(
          error instanceof PersonalHostAuthorityMismatchError ||
          error instanceof HostVersionMismatchError
        ),
    );
  }

  /**
   * A spawned messaging service is not an attached one: it binds its port well
   * before its Runner stream authenticates, so only `hostAuthenticated` says
   * the service can carry a provider. Every other answer — not listening yet,
   * 503, a body this build cannot read — is the ordinary waiting case, and the
   * caller's deadline is what ends the wait.
   */
  async waitForMessaging(origin: string, deploymentId: string, signal: AbortSignal): Promise<void> {
    const readiness = new URL("/readyz", origin);
    await this.#ask(
      signal,
      async (deadline) => {
        const response = await this.#request(deploymentId, readiness, deadline, false, "GET");
        if (!response.ok) await response.body?.cancel().catch(() => undefined);
        const answer = MessagingReadinessSchema.safeParse(
          response.ok
            ? await readBoundedJson(response, personalHostJsonOptions(64 * 1_024))
            : undefined,
        );
        if (!answer.success || !answer.data.ok || !answer.data.hostAuthenticated)
          throw new Error("Messaging is not attached yet.");
      },
      () => true,
    );
  }

  async bootstrap(
    origin: string,
    manifest: PersonalDeploymentManifest,
    ownerClaimToken: string,
    signal: AbortSignal,
  ): Promise<PersonalHostBootstrapResult> {
    const claimToken = OwnerClaimTokenSchema.parse(ownerClaimToken);
    const read = (credentials: boolean) =>
      this.#ask(
        signal,
        async (deadline) => {
          const response = await this.#request(
            manifest.deploymentId,
            new URL("/v1/local-bootstrap", origin),
            deadline,
            credentials,
            "GET",
            { authorization: `Bearer ${claimToken}` },
          );
          if (response.ok)
            return hostAnswer(
              LocalBootstrapSchema,
              await readBoundedJson(response, personalHostJsonOptions(64 * 1_024)),
            );
          if (credentials) throw new PersonalOwnerClaimRequiredError();
          throw new Error(`Personal Host bootstrap returned HTTP ${response.status}.`);
        },
        unanswered,
      );
    await read(false);
    // The process-launch capability bootstraps the desktop's ordinary owner
    // session after every Host start; it grants no extra administrative powers.
    // The Host keeps the session this partition already holds instead of minting one.
    // The first claim makes the owner, and one put again while it still runs is refused for good:
    // that one is put once and waited for, for as long as the start waits.
    if (manifest.ownerInitialized)
      await this.#ask(
        signal,
        (deadline) => this.#claim(origin, manifest, claimToken, deadline),
        unanswered,
      );
    else await this.#claim(origin, manifest, claimToken, signal, { once: true });
    const afterClaim = await read(true);
    if (afterClaim.setupUrl !== null) throw new PersonalOwnerClaimRequiredError();
    return { runnerEnrollmentToken: afterClaim.runnerEnrollmentToken };
  }

  async ensureAgentHome(
    origin: string,
    deploymentIdInput: string,
    signal: AbortSignal,
  ): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    await this.#ask(
      signal,
      async (deadline) => {
        const result = await this.#hostApi(deploymentId, origin)["personal.shell.get"](
          {},
          { signal: deadline },
        );
        if (result.ok) return;
        if (result.error.retryable) throw new PersonalHostUnansweredError(result.error);
        throw bootstrapRefusal(result.error);
      },
      unanswered,
    );
  }

  async claimOwner(
    origin: string,
    manifest: PersonalDeploymentManifest,
    ownerClaimToken: string,
    signal: AbortSignal,
    options: { readonly present?: true } = {},
  ): Promise<string> {
    const claimToken = OwnerClaimTokenSchema.parse(ownerClaimToken);
    return this.#ask(signal, (deadline) =>
      this.#claim(origin, manifest, claimToken, deadline, options),
    );
  }

  async #claim(
    origin: string,
    manifest: PersonalDeploymentManifest,
    token: string,
    signal: AbortSignal,
    options: { readonly once?: true; readonly present?: true } = {},
  ): Promise<string> {
    const api = this.#hostApi(manifest.deploymentId, origin, options.once);
    const claimed = await api["auth.setup.claim"](
      {
        kind: "local-machine-owner",
        token,
        ...(options.present ? { present: true as const } : {}),
      },
      { signal },
    );
    if (claimed.ok) return claimed.data.session.id;
    if (claimed.error.retryable) throw new PersonalHostUnansweredError(claimed.error);
    throw new PersonalOwnerClaimRequiredError();
  }

  async waitForRunner(
    origin: string,
    deploymentIdInput: string,
    environmentIdInput: EnvironmentId,
    runnerIdInput: RunnerId,
    signal: AbortSignal,
    onPending?: (pending: "agent-home" | undefined) => void,
  ): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const environmentId = EnvironmentIdSchema.parse(environmentIdInput);
    const runnerId = RunnerIdSchema.parse(runnerIdInput);
    await this.#waitForReadiness(
      deploymentId,
      origin,
      { kind: "runner", environmentId, runnerId },
      signal,
      onPending,
    );
  }

  async checkPluginAgentWorkStopped(
    origin: string,
    deploymentIdInput: string,
    environmentIdInput: EnvironmentId,
    runnerIdInput: RunnerId,
    stoppedSince: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const environmentId = EnvironmentIdSchema.parse(environmentIdInput);
    const runnerId = RunnerIdSchema.parse(runnerIdInput);
    const read = this.#hostApi(deploymentId, origin)["personal.readiness.get"];
    const result = await this.#ask(signal, (deadline) =>
      read({ kind: "runner", environmentId, runnerId }, { signal: deadline }),
    );
    if (!result.ok) throw bootstrapRefusal(result.error);
    return result.data.ready && result.data.pluginAgentWorkStoppedSince === stoppedSince;
  }

  async waitForBrowserPlacement(
    origin: string,
    deploymentIdInput: string,
    environmentIdInput: EnvironmentId,
    runtimeIdInput: string,
    signal: AbortSignal,
  ): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const environmentId = EnvironmentIdSchema.parse(environmentIdInput);
    const runtimeId = RuntimeIdSchema.parse(runtimeIdInput);
    await this.#waitForReadiness(
      deploymentId,
      origin,
      { kind: "browser-placement", environmentId, runtimeId },
      signal,
    );
  }

  async hasExternalMessagingConnections(
    origin: string,
    deploymentIdInput: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    try {
      const result = await this.#ask(signal, (deadline) =>
        this.#hostApi(deploymentId, origin)["channels.get"]({}, { signal: deadline }),
      );
      if (!result.ok) return true;
      return result.data.connections.some(
        (connection) => connection.transportKind !== "computer" && connection.status !== "revoked",
      );
    } catch (error) {
      throwIfAborted(signal, "Personal setup was cancelled.");
      // Fail safe to starting messaging if the probe itself errored unexpectedly.
      void error;
      return true;
    }
  }

  async #waitForReadiness(
    deploymentId: string,
    origin: string,
    target: Parameters<HostApiClient["personal.readiness.get"]>[0],
    signal: AbortSignal,
    onPending?: (pending: "agent-home" | undefined) => void,
  ) {
    const read = this.#hostApi(deploymentId, origin)["personal.readiness.get"];
    await this.#ask(
      signal,
      async (deadline) => {
        const result = await read(target, { signal: deadline });
        if (!result.ok) throw bootstrapRefusal(result.error);
        onPending?.(result.data.ready ? undefined : result.data.pending);
        if (!result.data.ready) throw new Error("The Host is not ready yet.");
      },
      (error) => !(error instanceof PersonalHostBootstrapRefusedError),
    );
  }

  #hostApi(deploymentId: string, origin: string, callerDeadline = false): HostApiClient {
    return createDesktopHostApi({
      callerDeadline,
      origin,
      fetch: (input, init) => this.#fetch(deploymentId, input, init),
    });
  }

  /**
   * The one way this control asks. No answer in time is no failure: a busy computer answers late,
   * and an answer lost on the way never comes, so the question is put again with twice the time.
   * `again` says which failures are worth asking again after too; every other one is the answer.
   * How long to go on is the caller's alone to say, with `signal`.
   */
  async #ask<T>(
    signal: AbortSignal,
    question: (deadline: AbortSignal) => Promise<T>,
    again: (error: unknown) => boolean = () => false,
  ): Promise<T> {
    let answerMs = this.#requestTimeoutMs;
    let pollMs = Math.min(25, this.#pollIntervalMs);
    for (;;) {
      throwIfAborted(signal, "Personal setup was cancelled.");
      const late = new AbortController();
      const timeout = setTimeout(
        () => late.abort(clientTimeoutError("Personal Host request timed out.")),
        answerMs,
      );
      timeout.unref?.();
      try {
        return await question(AbortSignal.any([signal, late.signal]));
      } catch (error) {
        throwIfAborted(signal, "Personal setup was cancelled.");
        if (late.signal.aborted) answerMs = Math.min(answerMs * 2, maximumAnswerMs);
        else if (!again(error)) throw error;
      } finally {
        clearTimeout(timeout);
      }
      await delay(pollMs, signal);
      pollMs = Math.min(this.#pollIntervalMs, pollMs * 2);
    }
  }

  async #request(
    deploymentId: string,
    url: URL,
    signal: AbortSignal,
    credentials: boolean,
    method: "GET" | "POST",
    headers: Readonly<Record<string, string>> = {},
    body?: BodyInit,
  ): Promise<Response> {
    return answered(signal, () =>
      this.#fetch(deploymentId, url, {
        cache: "no-store",
        ...(body === undefined ? {} : { body }),
        credentials: credentials ? "include" : "omit",
        // These control routes sit outside the typed API; the Host exempts nobody from the epoch.
        headers: { accept: "application/json", ...apiVersionHeaders(), ...headers },
        method,
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal,
      }),
    );
  }
}

export type PersonalHostFetch = (
  deploymentId: string,
  input: URL | RequestInfo,
  init: RequestInit,
) => Promise<Response>;

/** Local-machine control and public one-use exchanges for a running Personal
 * Host. The renderer never receives this port or any Account/Host credential. */
export class NativePersonalRemoteHostControl {
  readonly #fetch: PersonalHostFetch;
  readonly #requestTimeoutMs: number;
  readonly #executorAuthorization: ((runtime: PersonalHostRuntimeRecord) => string) | undefined;

  constructor(options: {
    readonly fetch?: PersonalHostFetch;
    readonly requestTimeoutMs?: number;
    readonly executorAuthorization?: (runtime: PersonalHostRuntimeRecord) => string;
  }) {
    this.#executorAuthorization = options.executorAuthorization;
    this.#fetch = options.fetch ?? ((_deploymentId, input, init) => globalThis.fetch(input, init));
    this.#requestTimeoutMs = boundedDuration(
      options.requestTimeoutMs ?? 10_000,
      "Personal remote Host request timeout",
    );
  }

  async status(runtimeInput: PersonalHostRuntimeRecord) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access",
      {
        method: "GET",
        origin: runtime.localOrigin,
      },
    );
    return hostAnswer(PersonalRemoteAccessStatusSchema, await this.#json(response));
  }

  async configure(
    runtimeInput: PersonalHostRuntimeRecord,
    input: ConfigurePersonalRemoteAccessRequest,
  ) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access",
      {
        body: ConfigurePersonalRemoteAccessRequestSchema.parse(input),
        method: "PUT",
        origin: runtime.localOrigin,
      },
    );
    return hostAnswer(PersonalRemoteAccessStatusSchema, await this.#json(response));
  }

  async connectCredential(
    runtimeInput: PersonalHostRuntimeRecord,
    input:
      | import("@opensteer/control-plane-protocol").ProvisionConnectRequest
      | import("@opensteer/control-plane-protocol").RotateConnectCredentialRequest,
    rotate: boolean,
  ) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      `/v1/personal-remote-access/executor/connect-${rotate ? "rotate" : "provision"}`,
      {
        authorization: this.#requireExecutorAuthorization(runtime),
        body: input,
        method: "POST",
        origin: runtime.localOrigin,
        timeoutMs: 35_000,
      },
    );
    return hostAnswer(ConnectCredentialResponseSchema, await this.#json(response));
  }

  /** Best-effort bounded lease release at the Account before the local Host stops on Sign out. */
  async releaseMainComputerLease(
    runtimeInput: PersonalHostRuntimeRecord,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<void> {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/executor/main-computer-lease",
      {
        authorization: this.#requireExecutorAuthorization(runtime),
        method: "DELETE",
        origin: runtime.localOrigin,
        timeoutMs: options.timeoutMs ?? 5_000,
      },
    );
    await response.body?.cancel();
  }

  /** Nudges the local Host to renew its Account lease now (e.g. after a Cloud Computer purchase). */
  async renewMainComputerLease(
    runtimeInput: PersonalHostRuntimeRecord,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<void> {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/executor/main-computer-lease/renew",
      {
        authorization: this.#requireExecutorAuthorization(runtime),
        method: "POST",
        origin: runtime.localOrigin,
        timeoutMs: options.timeoutMs ?? 5_000,
      },
    );
    await response.body?.cancel();
  }

  async approveAccountLink(
    runtimeInput: PersonalHostRuntimeRecord,
    challenge: IssuePersonalHostAccountLinkChallengeResponse,
  ) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/account-link/proof",
      {
        body: ApprovePersonalHostAccountLinkRequestSchema.parse(challenge),
        method: "POST",
        origin: runtime.localOrigin,
      },
    );
    return hostAnswer(ApprovePersonalHostAccountLinkResponseSchema, await this.#json(response));
  }

  async consumeAccountLink(
    runtimeInput: PersonalHostRuntimeRecord,
    input: CompletePersonalHostAccountLinkResponse,
  ) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/account-link/consume",
      {
        body: ConsumePersonalHostAccountLinkRequestSchema.parse(input),
        method: "POST",
        origin: runtime.localOrigin,
      },
      true,
    );
    const body = await this.#json(response);
    if (response.ok) return hostAnswer(PersonalRemoteAccessStatusSchema, body);
    throw accountLinkFailure(response, body, "completion");
  }

  async resumeAccountLink(runtimeInput: PersonalHostRuntimeRecord) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/account-link/resume",
      {
        body: ResumePersonalHostAccountLinkRequestSchema.parse({ schemaVersion: 1 }),
        method: "POST",
        origin: runtime.localOrigin,
      },
      true,
    );
    const body = await this.#json(response);
    if (response.ok) return hostAnswer(PersonalRemoteAccessStatusSchema, body);
    throw accountLinkFailure(response, body, "activation");
  }

  /**
   * Asks this computer's Host to become reachable from the person's other devices: their own
   * request, as Settings sends it, which this app's desktop supervisor then carries out.
   */
  async requestReach(runtimeInput: PersonalHostRuntimeRecord, idempotencyKey: string) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/reach-request",
      {
        body: RequestPersonalHostReachRequestSchema.parse({ idempotencyKey, schemaVersion: 1 }),
        method: "POST",
        origin: runtime.localOrigin,
      },
    );
    return hostAnswer(PersonalRemoteAdministrationOperationSchema, await this.#json(response));
  }

  async revokeAccountSessionsForUnlink(runtimeInput: PersonalHostRuntimeRecord): Promise<void> {
    await this.#accountUnlinkStep(runtimeInput, "revoke-sessions");
  }

  async removeAccountLinkForUnlink(runtimeInput: PersonalHostRuntimeRecord): Promise<void> {
    await this.#accountUnlinkStep(runtimeInput, "remove-link");
  }

  async publishConnectProjection(
    runtimeInput: PersonalHostRuntimeRecord,
    input: PublishPersonalConnectProjectionRequest,
  ): Promise<void> {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/connect-projection",
      {
        body: PublishPersonalConnectProjectionRequestSchema.parse(input),
        method: "PUT",
        origin: runtime.localOrigin,
      },
    );
    if (response.status !== 204) {
      await response.body?.cancel();
      throw new Error("Personal Host returned an invalid Connect projection response.");
    }
  }

  async revokeConnectResource(
    runtimeInput: PersonalHostRuntimeRecord,
    input: RevokeConnectRequest,
  ) {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      "/v1/personal-remote-access/connect-resource",
      {
        body: RevokeConnectRequestSchema.parse(input),
        method: "DELETE",
        origin: runtime.localOrigin,
      },
    );
    return hostAnswer(RevokeConnectResponseSchema, await this.#json(response));
  }

  async #accountUnlinkStep(
    runtimeInput: PersonalHostRuntimeRecord,
    step: "remove-link" | "revoke-sessions",
  ): Promise<void> {
    const runtime = PersonalHostRuntimeRecordSchema.parse(runtimeInput);
    const response = await this.#request(
      runtime.discovery.deploymentId,
      runtime.localOrigin,
      `/v1/personal-remote-access/account-unlink/${step}`,
      {
        body: PersonalHostAccountUnlinkStepRequestSchema.parse({ schemaVersion: 1 }),
        method: "POST",
        origin: runtime.localOrigin,
      },
    );
    if (response.status !== 204) {
      await response.body?.cancel();
      throw new Error("Personal Host returned an invalid Account unlink response.");
    }
  }

  #requireExecutorAuthorization(runtime: PersonalHostRuntimeRecord): string {
    if (!this.#executorAuthorization) throw new Error("The Personal supervisor is required.");
    return this.#executorAuthorization(runtime);
  }

  async #request(
    deploymentId: string,
    baseOrigin: string,
    path: string,
    input: {
      readonly authorization?: string;
      readonly body?: unknown;
      readonly method: "DELETE" | "GET" | "POST" | "PUT";
      readonly origin: string;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
    allowErrorStatus = false,
  ): Promise<Response> {
    const endpoint = new URL(path, baseOrigin).toString();
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(clientTimeoutError("Personal Host request timed out.")),
      input.timeoutMs ?? this.#requestTimeoutMs,
    );
    timeout.unref?.();
    const relayAccountAbort = () => controller.abort(input.signal?.reason);
    if (input.signal?.aborted) relayAccountAbort();
    else input.signal?.addEventListener("abort", relayAccountAbort, { once: true });
    try {
      const response = await answered(controller.signal, () =>
        this.#fetch(deploymentId, endpoint, {
          ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
          cache: "no-store",
          credentials: input.authorization ? "omit" : "include",
          headers: {
            accept: "application/json",
            ...apiVersionHeaders(),
            ...(input.authorization ? { authorization: input.authorization } : {}),
            origin: input.origin,
            ...(input.body === undefined ? {} : { "content-type": "application/json" }),
          },
          method: input.method,
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
        }),
      );
      input.signal?.throwIfAborted();
      if (response.redirected || (response.url !== "" && response.url !== endpoint)) {
        await response.body?.cancel();
        throw new Error("Personal Host requests must not redirect.");
      }
      if (!allowErrorStatus && !response.ok) throw await personalHostRefusal(response);
      return response;
    } finally {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", relayAccountAbort);
    }
  }

  /** A Home's answer as JSON; one this build cannot read is a failed call, never a report. */
  async #json(response: Response): Promise<unknown> {
    try {
      return await readBoundedJson(response, personalHostJsonOptions(256 * 1_024));
    } catch (error) {
      throw new PersonalHostCallFailedError(error);
    }
  }
}

export class PersonalHostAuthorityMismatchError extends Error {
  constructor(message = "Personal Host authority does not match its durable Desktop manifest.") {
    super(message);
    this.name = "PersonalHostAuthorityMismatchError";
  }
}

export class PersonalHostAccountLinkCompletionGrantRejectedError extends Error {
  readonly code = "personal-account-link-completion-grant-rejected";

  constructor() {
    super("The saved Account-link completion grant is invalid or expired.");
    this.name = "PersonalHostAccountLinkCompletionGrantRejectedError";
  }
}

/**
 * The central reservation this link was built on is gone, so the Host's
 * `activating` row can never become active. The link coordinator
 * (`DesktopPersonalAccountLinkCoordinator.ensureLinkedForMutation`) answers it
 * by removing that row and adding this Mac again from scratch, once per call;
 * this error reaches a screen only when that fresh start was lost too, and the
 * next Try again gets a fresh start of its own. The sentence says only what
 * happened, so it names nothing the person would have to find.
 */
export class PersonalAccountLinkReservationLostError extends Error {
  readonly code: "personal-account-link-cancelled" | "personal-account-link-reservation-expired";

  constructor(
    reason: "personal-account-link-cancelled" | "personal-account-link-reservation-expired",
  ) {
    super(
      reason === "personal-account-link-cancelled"
        ? "Adding this Mac to your account was cancelled before it finished."
        : "Adding this Mac to your account took too long and didn’t finish.",
    );
    this.code = reason;
    this.name = "PersonalAccountLinkReservationLostError";
  }
}

/**
 * Turns the Host's machine-readable failure reason into the exact error the
 * Desktop recovery path branches on. Prose is never matched: the Host may
 * reword a message, and a reworded message must not change what Desktop does.
 */
function accountLinkFailure(
  response: Response,
  body: unknown,
  stage: "activation" | "completion",
): Error {
  const parsed = PersonalHostAccountLinkErrorResponseSchema.safeParse(body);
  if (parsed.success) {
    const reason = parsed.data.error.reason;
    if (reason === "personal-account-link-grant-expired") {
      return new PersonalHostAccountLinkCompletionGrantRejectedError();
    }
    return new PersonalAccountLinkReservationLostError(reason);
  }
  return hostRefusal(body, response.status) ?? new Error(`Account-link ${stage} failed.`);
}

/** The Host's own refusal: an OpensteerError message, already a sentence a person can read. */
export class PersonalHostRefusalError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PersonalHostRefusalError";
    this.status = status;
  }
}

const HostErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string().trim().min(1),
    reason: z.string().optional(),
  }),
});

/**
 * What a person reads for the Home's refusal: the Home's own sentence only where the one rule
 * says it is one (`homeRefusalText`), never a validator's report or an internal fault's text.
 */
function hostRefusal(body: unknown, status: number): PersonalHostRefusalError | null {
  const parsed = HostErrorBodySchema.safeParse(body);
  if (!parsed.success) return null;
  const words = homeRefusalText({ ...parsed.data.error, status }, "");
  if (words === "") return null;
  return new PersonalHostRefusalError(words.replace(/\s+/gu, " ").slice(0, 300), status);
}

async function personalHostRefusal(response: Response): Promise<Error> {
  const body = await readBoundedJson(response, personalHostJsonOptions(16 * 1_024)).catch(
    async () => {
      await response.body?.cancel().catch(() => undefined);
      return null;
    },
  );
  return (
    hostRefusal(body, response.status) ??
    new Error(`Personal Host answered HTTP ${response.status}.`)
  );
}

/**
 * Classifies a refused bootstrap answer. Only a Host fault or a refusal that
 * names itself retryable can still become success on a later poll; every other
 * answer is the Host's final word and would repeat for as long as anyone waits.
 */
function bootstrapRefusal(error: {
  readonly code: string;
  readonly message: string;
  readonly reason?: string | undefined;
  readonly retryable: boolean;
}): Error {
  const words = homeRefusalText(error, "");
  const message = words
    ? `Personal Host refused the setup read: ${words}`
    : `Personal Host refused the setup read (${error.code}).`;
  // A bare server fault carries no reason; every named, non-retryable failure is final.
  if (error.retryable || (error.code === "internal" && error.reason === undefined))
    return new Error(message);
  return new PersonalHostBootstrapRefusedError(
    error.reason === "invalid-response" ? "incompatible" : error.code,
    message,
  );
}

const RuntimeIdSchema = z.string().trim().min(1).max(255);

const MessagingReadinessSchema = z.object({
  hostAuthenticated: z.boolean(),
  ok: z.boolean(),
});

const OwnerClaimTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43,128}$/u, "Personal owner claim capability is invalid");

const personalHostJsonOptions = (maximumBytes: number) => ({
  expectedContentType: "application/json",
  fatalUtf8: false,
  maximumBytes,
  sizeError: () => new Error("Personal Host response is too large."),
  unexpectedContentTypeError: () => new Error("Personal Host returned an unexpected content type."),
});

function boundedDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}
