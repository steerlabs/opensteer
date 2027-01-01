import { readBoundedJson } from "@opensteer/shared/boundedJson";
import {
  IssueAccountHostSessionGrantResponseSchema,
  PersonalHostAccessAuthoritySchema,
  type AccountHostSessionClientSurface,
} from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema, type NativeOAuthApplication } from "@opensteer/core";
import {
  HostApiErrorSchema,
  SessionExchangeRequestSchema,
  SessionExchangeResponseSchema,
  sessionExchangeDeliveryForClientSurface,
  sessionExchangePath,
  type SessionExchangeCredential,
  type SessionExchangeResponse,
  companyGateReason,
} from "@opensteer/protocol";
import {
  AccountRequestError,
  type AccountDeploymentDirectoryService,
  type AccountHostSessionGrant,
} from "../connections/account-deployment-directory.js";
import { apiVersionHeaders, type HostBootstrapMethod } from "@opensteer/deployment-authority";
import type { DesktopAccess, ResolvedConnection } from "../connections/connection-resolver.js";
import { ClientOperationError, unrefTimer } from "../connections/operation-error.js";
import { HostTransportError } from "../connections/host-transport-error.js";
import { isClientTooOldReason } from "../feedback/client-issue.js";

const defaultRequestTimeoutMs = 15_000;
const unauthenticatedCooldownMs = 5_000;
const maximumSessionResponseBytes = 64 * 1_024;

const blockedDetail = "This Opensteer no longer admits your Account. Ask its administrator.";

/**
 * Why a credential could not be turned into a Host session.
 * `account-required` belongs to Account authorization, `blocked` to Host
 * admission, and transport failures remain `unavailable` rather than being
 * misreported as either.
 */
export type HostSessionExchangeFailure = "account-required" | "blocked" | "unavailable";

export class HostSessionExchangeError extends ClientOperationError {
  readonly outcome: HostSessionExchangeFailure;
  readonly reason: "client-too-old" | undefined;

  constructor(outcome: HostSessionExchangeFailure, message: string, reason?: "client-too-old") {
    super(message, outcome === "unavailable" ? "transient" : "blocked");
    this.name = "HostSessionExchangeError";
    this.outcome = outcome;
    this.reason = reason;
  }
}

export type SessionExchangeAccount = Pick<
  AccountDeploymentDirectoryService,
  "issuePersonalHostSessionGrant"
> &
  Partial<Pick<AccountDeploymentDirectoryService, "accountIdentity">>;

export type SessionExchangeFetch = (
  deploymentId: string,
  input: URL | RequestInfo,
  init: RequestInit,
) => Promise<Response>;

/**
 * Which client surface this build asks the Account to sign its grants for, and
 * with it the credential delivery the Host will use. It follows from the
 * application's own OAuth identity rather than being chosen per call, so the
 * phone cannot request the desktop's cookie delivery or the reverse.
 */
const clientSurfaces = {
  desktop: "desktop",
  mobile: "native",
} as const satisfies Record<
  NativeOAuthApplication,
  Exclude<AccountHostSessionClientSurface, "browser">
>;

/**
 * Which arm of the one session-exchange contract this attachment can present.
 * `null` means the attachment does not exchange a credential at all: a
 * Home at its own address signs the person in itself, and a Personal Host running on
 * this machine already owns its owner session. Pure and total — the access
 * arm was decided by the resolver, never again here.
 */
export function credentialKindFor(
  access: DesktopAccess,
  bootstrapMethods: readonly HostBootstrapMethod[],
): SessionExchangeCredential["kind"] | null {
  for (const method of bootstrapMethods) {
    if (method === "connect-grant" && access === "connect") return "account-connect-grant";
  }
  return null;
}

/**
 * Opens a Host session for this Deployment through the one
 * `/v1/auth/session-exchange` contract, whichever application is asking: the
 * desktop's Electron partition, or a phone that keeps the session itself.
 *
 * The arm follows from the verified attachment, never from a caller-chosen
 * mode: a Personal Connect route presents the Account grant bound to that
 * signed route. Nothing is persisted here: under cookie delivery the HttpOnly
 * partition cookie the Host sets is the only durable credential, and under
 * header delivery the established session is handed back for the application
 * that owns a credential store to keep.
 */
export class HostSessionExchange {
  readonly #account: SessionExchangeAccount;
  readonly #clientSurface: Exclude<AccountHostSessionClientSurface, "browser">;
  readonly #exchanges = new Map<string, Promise<SessionExchangeResponse>>();
  readonly #fetch: SessionExchangeFetch;
  readonly #now: () => Date;
  readonly #probes = new Map<string, Promise<"authenticated" | "blocked" | "unauthenticated">>();
  readonly #requestTimeoutMs: number;
  readonly #unauthenticatedUntil = new Map<string, number>();

  constructor(options: {
    readonly account: SessionExchangeAccount;
    readonly application: NativeOAuthApplication;
    readonly fetch: SessionExchangeFetch;
    readonly now?: () => Date;
    readonly requestTimeoutMs?: number;
  }) {
    this.#account = options.account;
    this.#clientSurface = clientSurfaces[options.application];
    this.#fetch = options.fetch;
    this.#now = options.now ?? (() => new Date());
    this.#requestTimeoutMs = boundedDuration(
      options.requestTimeoutMs ?? defaultRequestTimeoutMs,
      "Session exchange request timeout",
    );
  }

  supports(resolved: ResolvedConnection): boolean {
    return credentialKindFor(resolved.access, resolved.bootstrapMethods) !== null;
  }

  /**
   * Exchanges this attachment's credential, replacing whatever session the
   * partition holds. Who asks while another does gets that one's session: a
   * second would replace it under whoever already uses it.
   */
  async establish(
    resolved: ResolvedConnection,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<SessionExchangeResponse> {
    for (let running; (running = this.#exchanges.get(resolved.key));) {
      // Stopped or refused for the other, this one asks for itself.
      const established = await running.catch(() => null);
      options.signal?.throwIfAborted();
      if (established) return established;
    }
    const exchange = this.#establish(resolved, options);
    this.#exchanges.set(resolved.key, exchange);
    try {
      return await exchange;
    } finally {
      this.#exchanges.delete(resolved.key);
    }
  }

  async #establish(
    resolved: ResolvedConnection,
    options: { readonly signal?: AbortSignal },
  ): Promise<SessionExchangeResponse> {
    options.signal?.throwIfAborted();
    this.#requireKind(resolved);
    const delivery = sessionExchangeDeliveryForClientSurface(this.#clientSurface);
    if (resolved.route === null) {
      throw new Error("This Opensteer attachment does not use a signed access route.");
    }
    const route = resolved.route;
    const key = resolved.key;
    this.#unauthenticatedUntil.delete(key);
    let leased: AccountHostSessionGrant;
    try {
      leased = await this.#leaseGrant(resolved, options.signal);
      options.signal?.throwIfAborted();
      leased.signal.throwIfAborted();
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      const failure = await accountFailure(error, this.#account);
      options.signal?.throwIfAborted();
      throw this.#fail(key, failure);
    }
    const grant = IssueAccountHostSessionGrantResponseSchema.parse(leased.response).grant;
    const accountSignal = leased.signal;
    const credential: SessionExchangeCredential = {
      expectedRoute: route,
      grant,
      kind: "account-connect-grant",
    };

    try {
      return await this.#request(
        resolved,
        sessionExchangePath,
        {
          body: JSON.stringify(
            SessionExchangeRequestSchema.parse({
              credential,
              credentialDelivery: delivery,
              schemaVersion: 2,
            }),
          ),
          method: "POST",
        },
        async (response, signal) => {
          if (!response.ok) {
            if (response.status === 401 || (await isHostsNo(response, signal))) {
              await response.body?.cancel();
              throw this.#fail(key, new HostSessionExchangeError("blocked", blockedDetail));
            }
            if (await isVersionRefusal(response, signal)) {
              throw this.#fail(key, clientTooOldError());
            }
            throw this.#fail(
              key,
              new HostSessionExchangeError(
                "unavailable",
                "This Opensteer could not open a session right now.",
              ),
            );
          }
          let payload: unknown;
          try {
            payload = await readBoundedJson(response, { ...boundedJsonOptions, signal });
          } catch {
            if (signal.aborted) throw signal.reason;
            throw this.#fail(
              key,
              new HostSessionExchangeError(
                "unavailable",
                "This Opensteer returned an invalid session response.",
              ),
            );
          }
          const established = SessionExchangeResponseSchema.parse(payload);
          if (established.credentialDelivery !== delivery) {
            throw this.#fail(
              key,
              new HostSessionExchangeError(
                "unavailable",
                "This Opensteer returned a session in the wrong form.",
              ),
            );
          }
          this.#unauthenticatedUntil.delete(key);
          // Under cookie delivery the partition cookie the Host just set is the only
          // credential kept; under header delivery the caller owns the returned one,
          // because only the application knows where a credential may be stored.
          return established;
        },
        options.signal && accountSignal
          ? AbortSignal.any([options.signal, accountSignal])
          : (options.signal ?? accountSignal),
      );
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (error instanceof HostSessionExchangeError) throw error;
      throw this.#fail(
        key,
        new HostSessionExchangeError(
          "unavailable",
          error instanceof HostTransportError
            ? error.message
            : "This Opensteer could not be reached.",
        ),
      );
    }
  }

  /**
   * Whether the partition already holds a usable session. `blocked` is a real
   * answer rather than an exception so every attachment method reports Host
   * admission the same way.
   */
  async probe(
    resolved: ResolvedConnection,
    options: { readonly fresh?: boolean } = {},
  ): Promise<"authenticated" | "blocked" | "unauthenticated"> {
    if (resolved.access !== "private") this.#requireKind(resolved);
    const key = resolved.key;
    // A refusal in flight or remembered here may predate the cookie being checked.
    if (options.fresh) return this.#probe(resolved, key);
    const until = this.#unauthenticatedUntil.get(key);
    if (until !== undefined && this.#now().getTime() < until) return "unauthenticated";
    const existing = this.#probes.get(key);
    if (existing) return existing;
    const probe = this.#probe(resolved, key);
    this.#probes.set(key, probe);
    try {
      return await probe;
    } finally {
      if (this.#probes.get(key) === probe) this.#probes.delete(key);
    }
  }

  async #probe(
    resolved: ResolvedConnection,
    key: string,
  ): Promise<"authenticated" | "blocked" | "unauthenticated"> {
    return this.#request(
      resolved,
      "/v1/auth/session",
      { method: "GET" },
      async (response, signal) => {
        if (response.status === 401) {
          await response.body?.cancel();
          this.#unauthenticatedUntil.set(key, this.#now().getTime() + unauthenticatedCooldownMs);
          return "unauthenticated";
        }
        if (await isHostsNo(response, signal)) return "blocked";
        if (!response.ok) {
          const reason = await refusalReason(response, signal);
          if (isClientTooOldReason(reason)) {
            throw clientTooOldError();
          }
          // It waits for its company and answers nothing about sessions: the app opens it, and
          // shows the company's screen, which says what it does answer.
          if (reason === companyGateReason) return "authenticated";
          throw new HostSessionExchangeError("unavailable", "This Opensteer could not be reached.");
        }
        await response.body?.cancel();
        this.#unauthenticatedUntil.delete(key);
        return "authenticated";
      },
    );
  }

  #leaseGrant(
    resolved: ResolvedConnection,
    signal?: AbortSignal,
  ): Promise<AccountHostSessionGrant> {
    if (resolved.access !== "connect" || resolved.route === null) {
      throw new Error("An Account grant requires a Connect route.");
    }
    const deploymentId = DeploymentIdSchema.parse(resolved.deploymentId);
    return this.#account.issuePersonalHostSessionGrant(
      deploymentId,
      {
        clientSurface: this.#clientSurface,
        expectedAuthority: PersonalHostAccessAuthoritySchema.parse(
          resolved.route.document.authority,
        ),
        expectedRoute: resolved.route,
        targetKind: "personal-connect",
      },
      signal ? { signal } : undefined,
    );
  }

  #requireKind(resolved: ResolvedConnection): SessionExchangeCredential["kind"] {
    const kind = credentialKindFor(resolved.access, resolved.bootstrapMethods);
    if (!kind) {
      throw new Error("This Opensteer attachment does not open a session from a credential.");
    }
    return kind;
  }

  #fail(key: string, error: HostSessionExchangeError): HostSessionExchangeError {
    this.#unauthenticatedUntil.set(key, this.#now().getTime() + unauthenticatedCooldownMs);
    return error;
  }

  async #request<Result>(
    resolved: ResolvedConnection,
    path: string,
    input: { readonly body?: string; readonly method: "GET" | "POST" },
    read: (response: Response, signal: AbortSignal) => Promise<Result>,
    accountSignal?: AbortSignal,
  ): Promise<Result> {
    // The grant audience is this origin, and the cookie the Host sets must land
    // on the origin every later Host request uses. A remote Personal session
    // opens only on its separately signed access route, which is what the
    // resolver already selected.
    const origin: string = resolved.origin;
    const endpoint = new URL(path, origin).toString();
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new HostTransportError("timed-out")),
      this.#requestTimeoutMs,
    );
    unrefTimer(timeout);
    const relayAccountAbort = () => controller.abort(accountSignal?.reason);
    if (accountSignal?.aborted) relayAccountAbort();
    else accountSignal?.addEventListener("abort", relayAccountAbort, { once: true });
    try {
      controller.signal.throwIfAborted();
      const response = await this.#fetch(resolved.deploymentId, endpoint, {
        ...(input.body === undefined ? {} : { body: input.body }),
        cache: "no-store",
        credentials: "include",
        headers: {
          accept: "application/json",
          // Only a Home reached by its route exchanges sessions; one at its own address signs people in itself.
          ...apiVersionHeaders(),
          origin,
          ...(input.body === undefined ? {} : { "content-type": "application/json" }),
        },
        method: input.method,
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      if (response.redirected || (response.url !== "" && response.url !== endpoint)) {
        throw new Error("Opensteer session requests must not redirect.");
      }
      return await read(response, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      controller.abort();
      clearTimeout(timeout);
      accountSignal?.removeEventListener("abort", relayAccountAbort);
    }
  }
}

async function accountFailure(
  error: unknown,
  account: SessionExchangeAccount,
): Promise<HostSessionExchangeError> {
  if (error instanceof AccountRequestError) {
    // A grant request can get a 401 even while signed in. Only the local Account
    // can confirm it has signed out. An unknown identity keeps the failure transient.
    if (
      error.status === 401 &&
      (await account.accountIdentity?.().catch(() => undefined)) === null
    ) {
      return new HostSessionExchangeError(
        "account-required",
        "Sign in to your Opensteer account again to reconnect this Opensteer.",
      );
    }
    if (error.status === 403 || error.status === 404) {
      return new HostSessionExchangeError("blocked", blockedDetail);
    }
  }
  return new HostSessionExchangeError(
    "unavailable",
    "The Opensteer account could not authorize this Opensteer right now.",
  );
}

function clientTooOldError(): HostSessionExchangeError {
  return new HostSessionExchangeError(
    "blocked",
    "Update Opensteer to connect to this computer.",
    "client-too-old",
  );
}

async function isVersionRefusal(response: Response, signal: AbortSignal): Promise<boolean> {
  return isClientTooOldReason(await refusalReason(response, signal));
}

/**
 * Whether the Host itself keeps this device out. A 404 without the Host's own words comes from the
 * way to it, as while its computer is still starting, and says nothing about this device.
 */
export async function isHostsNo(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status === 403) {
    await response.body?.cancel();
    return true;
  }
  if (response.status !== 404) return false;
  try {
    const payload = (await readBoundedJson(response, { ...boundedJsonOptions, signal })) as {
      readonly error?: unknown;
    } | null;
    return HostApiErrorSchema.safeParse(payload?.error).success;
  } catch {
    if (signal.aborted) throw signal.reason;
    return false;
  }
}

/** The reason a Host gave with its refusal, where it could mean something here. */
async function refusalReason(response: Response, signal: AbortSignal): Promise<string | undefined> {
  if (response.status === 426) {
    await response.body?.cancel();
    return "client-too-old";
  }
  if (response.status !== 400 && response.status !== 409) {
    await response.body?.cancel();
    return undefined;
  }
  try {
    const payload = (await readBoundedJson(response, { ...boundedJsonOptions, signal })) as {
      readonly error?: unknown;
    } | null;
    const parsed = HostApiErrorSchema.safeParse(payload?.error);
    return parsed.success ? parsed.data.reason : undefined;
  } catch {
    if (signal.aborted) throw signal.reason;
    return undefined;
  }
}

const boundedJsonOptions = {
  expectedContentType: "application/json",
  maximumBytes: maximumSessionResponseBytes,
  sizeError: () => new Error("This Opensteer session response is too large."),
  unexpectedContentTypeError: () =>
    new Error("This Opensteer returned an unexpected content type."),
} as const;

function boundedDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300_000) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}
