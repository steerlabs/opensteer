import {
  OpensteerError,
  raisedBeforeEffect,
  type AppHostedBlocker,
  type AppHostedKind,
  type AppId,
} from "@opensteer/core";
import {
  CancelHostedAppResponseSchema,
  DeleteHostedAppResponseSchema,
  DeployHostedAppResponseSchema,
  HostedAppUploadResponseSchema,
  GetHostedAppResponseSchema,
  GetHostedAppOperationResponseSchema,
  GrantHostedAppAccessResponseSchema,
  hostedAppAccessGrantPath,
  hostedAppAccessRevokePath,
  hostedAppByAppIdPath,
  hostedAppCancelPath,
  hostedAppUploadPath,
  hostedAppDeployPath,
  hostedAppExecPath,
  HostedAppExecResponseSchema,
  type HostedAppExecRequest,
  type HostedAppExecResponse,
  hostedAppLogsPath,
  hostedAppOperationPath,
  HostedAppLogsResponseSchema,
  hostPublishTokenPath,
  hostPublishTrackHeader,
  HostPublishTokenResponseSchema,
  RevokeHostedAppAccessResponseSchema,
  type CancelHostedAppResponse,
  type DeployHostedAppMetadata,
  type HostedAppAccessSummary,
  type HostedAppLogsResponse,
  type HostedAppOperationStatus,
  type HostedAppSummary,
  type RevokeHostedAppAccessResponse,
} from "@opensteer/control-plane-protocol";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";

const negativeTokenTtlMs = 15_000;
const tokenRefreshSkewMs = 60_000;
const maxResponseBytes = 256 * 1_024;
const deployRequestTimeoutMs = 5 * 60 * 1_000;
const managementRequestTimeoutMs = 30_000;

export interface HostedAppsAccountLink {
  readonly issuer: string;
  readonly hostCredential: string;
}

export interface HostedAppsClientPort {
  /** What keeps this Home from publishing now; null when it can. */
  blocker(): Promise<AppHostedBlocker | null>;
  /** Registers an app's cloud record so a share link can be minted right away. */
  register(appId: AppId, name: string, kind: AppHostedKind): Promise<HostedAppSummary>;
  /** Uploads a static or server archive and starts (or commits) the cloud deploy. */
  deploy(
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
    signal?: AbortSignal,
  ): Promise<HostedAppSummary>;
  /**
   * Cancels an active deploy (and optionally removes the draft cloud record if never live). Naming
   * an `operationId` cancels only that attempt, and fences it when it has not arrived yet.
   */
  cancel(
    appId: AppId,
    input?: { readonly removeIfNeverLive?: boolean; readonly operationId?: string },
  ): Promise<CancelHostedAppResponse>;
  get(appId: AppId, signal?: AbortSignal): Promise<HostedAppSummary>;
  /**
   * One attempt by the operation ID this Home sent with it; null when the service has no record
   * of it. Null is not terminal evidence: a request may still be on its way. Cancel the attempt
   * (which fences it) and read again for evidence.
   */
  operation(
    appId: AppId,
    operationId: string,
    signal?: AbortSignal,
  ): Promise<HostedAppOperationStatus | null>;
  remove(appId: AppId): Promise<void>;
  exec(
    appId: AppId,
    input: HostedAppExecRequest,
    signal: AbortSignal,
  ): Promise<HostedAppExecResponse>;
  logs(appId: AppId, signal?: AbortSignal): Promise<HostedAppLogsResponse>;
  grantAccess(
    appId: AppId,
    input: { readonly accessId: string; readonly expiresAt: string | null },
  ): Promise<HostedAppAccessSummary>;
  revokeAccess(appId: AppId, accessId?: string): Promise<RevokeHostedAppAccessResponse>;
  /**
   * Whether this Home has lost the service for good, asked afresh: no account link, or the
   * account refused this Home or no longer publishes. Nothing it sent can then be followed or
   * cancelled, so what it started stays unknown. A service that is only unreachable now is not.
   */
  contactLost(): Promise<boolean>;
}

/**
 * What the Account last answered for this Home's link: a publish token, a refusal of the Home's
 * credential, publishing turned off, or no answer at all.
 */
type PublishSessionState = "ready" | "refused" | "off" | "unreachable";

type CachedPublishSession = {
  readonly linkKey: string;
  readonly expiresAtMs: number;
} & (
  | { readonly state: "ready"; readonly publishApiUrl: string; readonly token: string }
  | { readonly state: Exclude<PublishSessionState, "ready"> }
);

const sessionWords: Record<PublishSessionState, string> = {
  ready: "Opensteer cloud publishing is available",
  refused: "The Opensteer Account refused this Home's credential; sharing needs a new sign-in",
  off: "The Opensteer Account does not offer publishing; sharing is off",
  unreachable: "Could not reach the Opensteer Account for a publish token; sharing is off for now",
};

/**
 * Host client for Opensteer's standalone hosted-apps service:
 * 1. Requests a short-lived Ed25519 JWT from the linked Account service (`POST /v1/host/publish-token`)
 *    and caches it until 60s before expiry.
 * 2. Sends all publish, cancel, access, log, and delete calls directly to `publishApiUrl`
 *    (`publish.opensteerapp.com`), keeping GKE Account pods off the publish path.
 */
export class HostedAppsClient implements HostedAppsClientPort {
  readonly #releaseTrack: "beta" | "stable";
  readonly #accountLink: () => Promise<HostedAppsAccountLink | null>;
  readonly #fetch: typeof fetch;
  readonly #nowMs: () => number;
  readonly #log: (message: string, details: Record<string, unknown>) => void;
  #sessionCache: CachedPublishSession | null = null;
  /** The last answer logged, so a change is logged once rather than on every read. */
  #loggedState: PublishSessionState = "ready";

  constructor(options: {
    readonly releaseTrack?: "beta" | "stable";
    readonly accountLink: () => Promise<HostedAppsAccountLink | null>;
    readonly fetch?: typeof fetch;
    readonly nowMs?: () => number;
    readonly log?: (message: string, details: Record<string, unknown>) => void;
  }) {
    this.#releaseTrack = options.releaseTrack ?? "stable";
    this.#accountLink = options.accountLink;
    this.#fetch = options.fetch ?? fetch;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#log = options.log ?? (() => undefined);
  }

  async contactLost(): Promise<boolean> {
    if (!(await this.#accountLink())) return true;
    this.#sessionCache = null;
    const state = (await this.#resolveSession())?.state;
    return state === "refused" || state === "off";
  }

  async blocker(): Promise<AppHostedBlocker | null> {
    const session = await this.#resolveSession();
    return sessionBlocker(session);
  }

  async register(appId: AppId, name: string, kind: AppHostedKind): Promise<HostedAppSummary> {
    const session = await this.#requireSession({ beforeEffect: true });
    const parsed = await this.#requestJson(
      session.publishApiUrl,
      session.token,
      "PUT",
      hostedAppByAppIdPath(appId),
      { name, kind },
      GetHostedAppResponseSchema,
      managementRequestTimeoutMs,
      undefined,
      // The service refuses a registration before its commit; any other failure may follow it.
      { refusalBeforeEffect: true },
    );
    return parsed.hostedApp;
  }

  async deploy(
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
    signal?: AbortSignal,
  ): Promise<HostedAppSummary> {
    const session = await this.#requireSession();
    let uploadId: string | undefined;
    if (!metadata.reuse && !(metadata.kind === "server" && metadata.fromPreview)) {
      const upload = await this.#requestJson(
        session.publishApiUrl,
        session.token,
        "POST",
        hostedAppUploadPath(metadata.appId),
        {
          hostedAppId: metadata.expectedHostedAppId,
          sizeBytes: archive.byteLength,
          ...(metadata.operationId !== undefined ? { operationId: metadata.operationId } : {}),
        },
        HostedAppUploadResponseSchema,
        managementRequestTimeoutMs,
        signal,
      );
      uploadId = upload.uploadId;
      const timeout = AbortSignal.timeout(deployRequestTimeoutMs);
      const response = await this.#fetch(upload.url, {
        method: "PUT",
        headers: { "content-length": String(archive.byteLength), "if-none-match": "*" },
        body: new Uint8Array(archive),
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      await response.body?.cancel();
      if (!response.ok) {
        throw new OpensteerError({
          code: "internal",
          message: "Could not upload the app archive.",
        });
      }
    }
    const parsed = await this.#requestJson(
      session.publishApiUrl,
      session.token,
      "POST",
      hostedAppDeployPath(metadata.appId),
      { metadata, uploadId },
      DeployHostedAppResponseSchema,
      deployRequestTimeoutMs,
      signal,
    );
    return parsed.hostedApp;
  }

  async cancel(
    appId: AppId,
    input?: { readonly removeIfNeverLive?: boolean; readonly operationId?: string },
  ): Promise<CancelHostedAppResponse> {
    const session = await this.#requireSession();
    return this.#requestJson(
      session.publishApiUrl,
      session.token,
      "POST",
      hostedAppCancelPath(appId),
      {
        ...(input?.removeIfNeverLive !== undefined
          ? { removeIfNeverLive: input.removeIfNeverLive }
          : {}),
        ...(input?.operationId !== undefined ? { operationId: input.operationId } : {}),
      },
      CancelHostedAppResponseSchema,
    );
  }

  async operation(
    appId: AppId,
    operationId: string,
    signal?: AbortSignal,
  ): Promise<HostedAppOperationStatus | null> {
    const session = await this.#requireSession();
    try {
      const parsed = await this.#requestJson(
        session.publishApiUrl,
        session.token,
        "GET",
        hostedAppOperationPath(appId, operationId),
        undefined,
        GetHostedAppOperationResponseSchema,
        managementRequestTimeoutMs,
        signal,
      );
      return parsed.operation;
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "not_found") return null;
      throw error;
    }
  }

  async get(appId: AppId, signal?: AbortSignal): Promise<HostedAppSummary> {
    const session = await this.#requireSession();
    const parsed = await this.#requestJson(
      session.publishApiUrl,
      session.token,
      "GET",
      hostedAppByAppIdPath(appId),
      undefined,
      GetHostedAppResponseSchema,
      managementRequestTimeoutMs,
      signal,
    );
    return parsed.hostedApp;
  }

  async remove(appId: AppId): Promise<void> {
    const session = await this.#requireSession();
    await this.#requestJson(
      session.publishApiUrl,
      session.token,
      "DELETE",
      hostedAppByAppIdPath(appId),
      undefined,
      DeleteHostedAppResponseSchema,
    );
  }

  async exec(
    appId: AppId,
    input: HostedAppExecRequest,
    signal: AbortSignal,
  ): Promise<HostedAppExecResponse> {
    const session = await this.#requireSession({ beforeEffect: true });
    return this.#requestJson(
      session.publishApiUrl,
      session.token,
      "POST",
      hostedAppExecPath(appId),
      input,
      HostedAppExecResponseSchema,
      75_000,
      signal,
      { refusalBeforeEffect: true },
    );
  }

  async logs(appId: AppId, signal?: AbortSignal): Promise<HostedAppLogsResponse> {
    const session = await this.#requireSession();
    return this.#requestJson(
      session.publishApiUrl,
      session.token,
      "GET",
      hostedAppLogsPath(appId),
      undefined,
      HostedAppLogsResponseSchema,
      managementRequestTimeoutMs,
      signal,
    );
  }

  async grantAccess(
    appId: AppId,
    input: { readonly accessId: string; readonly expiresAt: string | null },
  ): Promise<HostedAppAccessSummary> {
    const session = await this.#requireSession({ beforeEffect: true });
    const parsed = await this.#requestJson(
      session.publishApiUrl,
      session.token,
      "POST",
      hostedAppAccessGrantPath(appId),
      {
        accessId: input.accessId,
        ...(input.expiresAt !== null ? { expiresAt: input.expiresAt } : {}),
      },
      GrantHostedAppAccessResponseSchema,
    );
    return parsed.access;
  }

  async revokeAccess(appId: AppId, accessId?: string): Promise<RevokeHostedAppAccessResponse> {
    const session = await this.#requireSession();
    return this.#requestJson(
      session.publishApiUrl,
      session.token,
      "POST",
      hostedAppAccessRevokePath(appId),
      accessId ? { accessId } : {},
      RevokeHostedAppAccessResponseSchema,
    );
  }

  async #requireSession(options?: { beforeEffect: true }): Promise<{
    readonly publishApiUrl: string;
    readonly token: string;
  }> {
    const session = await this.#resolveSession();
    if (session?.state !== "ready") {
      const error = hostedAppsBlocked(sessionBlocker(session)!);
      throw options?.beforeEffect ? raisedBeforeEffect(error) : error;
    }
    return { publishApiUrl: session.publishApiUrl, token: session.token };
  }

  async #resolveSession(): Promise<CachedPublishSession | null> {
    const link = await this.#accountLink();
    if (!link) return null;
    const linkKey = `${link.issuer}:${link.hostCredential}`;
    const now = this.#nowMs();
    if (
      this.#sessionCache &&
      this.#sessionCache.linkKey === linkKey &&
      this.#sessionCache.expiresAtMs > now
    ) {
      return this.#sessionCache;
    }
    let answer: { session: CachedPublishSession; error?: unknown };
    try {
      const response = await this.#fetch(new URL(hostPublishTokenPath, link.issuer), {
        method: "POST",
        headers: {
          authorization: `Bearer ${link.hostCredential}`,
          [hostPublishTrackHeader]: this.#releaseTrack,
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      const parsed = await parseJsonResponse(response, HostPublishTokenResponseSchema);
      answer = {
        session: parsed.enabled
          ? {
              linkKey,
              state: "ready",
              publishApiUrl: parsed.publishApiUrl,
              token: parsed.token,
              expiresAtMs: Math.max(
                now + 10_000,
                Date.parse(parsed.expiresAt) - tokenRefreshSkewMs,
              ),
            }
          : { linkKey, state: "off", expiresAtMs: now + negativeTokenTtlMs },
      };
    } catch (error) {
      const refused = error instanceof OpensteerError && error.code === "unauthorized";
      answer = {
        session: {
          linkKey,
          state: refused ? "refused" : "unreachable",
          expiresAtMs: now + negativeTokenTtlMs,
        },
        error,
      };
    }
    this.#sessionCache = answer.session;
    if (answer.session.state !== this.#loggedState) {
      this.#loggedState = answer.session.state;
      this.#log(sessionWords[answer.session.state], {
        issuer: link.issuer,
        ...(answer.error !== undefined ? { err: answer.error } : {}),
      });
    }
    return answer.session;
  }

  async #requestJson<T>(
    baseUrl: string,
    token: string,
    method: string,
    path: string,
    body: unknown,
    schema: { parse(input: unknown): T },
    timeoutMs = managementRequestTimeoutMs,
    signal?: AbortSignal,
    options?: { readonly refusalBeforeEffect?: boolean },
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await this.#fetch(new URL(path, baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (response.status === 401) {
      this.#sessionCache = null;
    }
    const refused = response.status >= 400 && response.status < 500;
    return parseJsonResponse(response, schema).catch((error: unknown) => {
      throw refused && options?.refusalBeforeEffect && error instanceof Error
        ? raisedBeforeEffect(error)
        : error;
    });
  }
}

function sessionBlocker(session: CachedPublishSession | null): AppHostedBlocker | null {
  if (!session || session.state === "refused") return "signed-out";
  return session.state === "ready" ? null : "unavailable";
}

/** The refusal a publish, share or cloud read meets while this Home cannot publish. */
export function hostedAppsBlocked(blocker: AppHostedBlocker): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    reason: "hosted-apps-unavailable",
    message:
      blocker === "signed-out"
        ? "Sign in to your Opensteer account to share apps."
        : "Opensteer's cloud isn't available right now, so apps can't be shared. Try again later.",
  });
}

async function parseJsonResponse<T>(
  response: Response,
  schema: { parse(input: unknown): T },
): Promise<T> {
  const bytes = await readBoundedResponse(response, {
    maximumBytes: maxResponseBytes,
    sizeError: () =>
      new OpensteerError({
        code: "internal",
        message: "Opensteer cloud hosting returned an oversized response.",
      }),
  });
  const text = new TextDecoder("utf-8").decode(bytes);
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    const errMessage =
      (json as { error?: { message?: string } } | undefined)?.error?.message ??
      `Opensteer cloud hosting request failed (HTTP ${response.status})`;
    const code =
      response.status === 404
        ? "not_found"
        : response.status === 409
          ? "conflict"
          : response.status === 400
            ? "bad_request"
            : response.status === 401 || response.status === 403
              ? "unauthorized"
              : "internal";
    throw new OpensteerError({ code, message: errMessage });
  }
  return schema.parse(json);
}
