import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { OpensteerError } from "@opensteer/core";
import {
  HostLeaseReleaseRequestSchema,
  HostLeaseReleaseResponseSchema,
  HostLeaseRequestSchema,
  HostLeaseResponseSchema,
  HostTransferArchiveRequestSchema,
  HostTransferBeginRequestSchema,
  HostTransferBeginResponseSchema,
  hostLeasePath,
  hostTransferArchivePath,
  hostTransferPath,
  hostTransfersPath,
  type HostLeaseReleaseRequest,
  type HostLeaseRequest,
  type HostLeaseResponse,
  type HostTransferArchiveRequest,
  type HostTransferBeginRequest,
} from "@opensteer/control-plane-protocol/main-computer";
import {
  MainComputerRefusalReasonSchema,
  HostTransferCompleteRequestSchema,
  HostTransferCompleteResponseSchema,
  hostTransferCompletePath,
  type HostTransferCompleteRequest,
  type HostTransferCompleteResponse,
  type MainComputerRefusalReason,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import { ControlPlaneErrorResponseSchema } from "@opensteer/control-plane-protocol";
import { AccountRequestError } from "../access/account-directory-client.js";

/** Where this Home's Account is and the credential it signs in with; null when not linked. */
export interface MainComputerAccountLink {
  readonly issuer: string;
  readonly hostCredential: string;
}

/** The Account's side of the main computer's lease and moves (`main-computer.ts`). */
export interface MainComputerAccount {
  lease(request: HostLeaseRequest): Promise<HostLeaseResponse>;
  releaseLease(
    request: HostLeaseReleaseRequest,
    options?: { readonly timeoutMs?: number },
  ): Promise<void>;
  beginTransfer(
    request: HostTransferBeginRequest,
  ): Promise<{ readonly transferId: string; readonly state: string }>;
  /** The source's archive is written: the transfer becomes `ready`. */
  attachTransferArchive(transferId: string, request: HostTransferArchiveRequest): Promise<void>;
  cancelTransfer(transferId: string): Promise<void>;
  completeTransfer(
    transferId: string,
    request: HostTransferCompleteRequest,
  ): Promise<HostTransferCompleteResponse>;
}

/** The Account could not be reached, or did not answer in time: nothing is known of the effect. */
export class MainComputerAccountUnreachable extends OpensteerError {
  constructor(cause?: unknown) {
    super({
      cause,
      code: "timeout",
      message: "Couldn't reach your Opensteer account. Check this computer's internet connection.",
      retryable: true,
    });
    this.name = "MainComputerAccountUnreachable";
  }
}

const maximumResponseBytes = 32 * 1024;
const requestTimeoutMs = 20_000;

/**
 * The Host's adapter for the Account's `/v1/host/lease` and `/v1/host/transfers`, signed in with the Host credential of its active Account link, as every
 * other `/v1/host/*` call is.
 */
export class MainComputerAccountClient implements MainComputerAccount {
  readonly #accountLink: () => Promise<MainComputerAccountLink | null>;
  readonly #accountIssuer: () => Promise<string | null>;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: {
    readonly accountLink: () => Promise<MainComputerAccountLink | null>;
    /** Where the Account lives even before this Host holds a credential (target move completion). */
    readonly accountIssuer?: () => Promise<string | null>;
    readonly fetch?: typeof globalThis.fetch;
  }) {
    this.#accountLink = options.accountLink;
    this.#accountIssuer =
      options.accountIssuer ?? (async () => (await options.accountLink())?.issuer ?? null);
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async lease(request: HostLeaseRequest): Promise<HostLeaseResponse> {
    return HostLeaseResponseSchema.parse(
      await this.#json("POST", hostLeasePath, HostLeaseRequestSchema.parse(request), "Lease"),
    );
  }

  async releaseLease(
    request: HostLeaseReleaseRequest,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<void> {
    HostLeaseReleaseResponseSchema.parse(
      await this.#json(
        "DELETE",
        hostLeasePath,
        HostLeaseReleaseRequestSchema.parse(request),
        "Lease release",
        false,
        options.timeoutMs ?? 4_000,
      ),
    );
  }

  async beginTransfer(request: HostTransferBeginRequest) {
    return HostTransferBeginResponseSchema.parse(
      await this.#json(
        "POST",
        hostTransfersPath,
        HostTransferBeginRequestSchema.parse(request),
        "Transfer begin",
      ),
    );
  }

  async attachTransferArchive(
    transferId: string,
    request: HostTransferArchiveRequest,
  ): Promise<void> {
    await this.#json(
      "POST",
      hostTransferArchivePath(transferId),
      HostTransferArchiveRequestSchema.parse(request),
      "Transfer archive",
      true,
    );
  }

  async cancelTransfer(transferId: string): Promise<void> {
    await this.#json("DELETE", hostTransferPath(transferId), null, "Transfer cancel", true);
  }

  async completeTransfer(
    transferId: string,
    request: HostTransferCompleteRequest,
  ): Promise<HostTransferCompleteResponse> {
    const issuer = await this.#accountIssuer();
    if (!issuer)
      throw new OpensteerError({
        code: "conflict",
        message: "This computer has no Opensteer account address to complete the move with.",
      });
    return HostTransferCompleteResponseSchema.parse(
      await this.#request(
        issuer,
        null,
        "POST",
        hostTransferCompletePath(transferId),
        HostTransferCompleteRequestSchema.parse(request),
        "Transfer complete",
      ),
    );
  }

  async #json(
    method: "DELETE" | "POST",
    path: string,
    body: unknown,
    label: string,
    allowEmpty = false,
    timeoutMs = requestTimeoutMs,
  ): Promise<unknown> {
    const link = await this.#accountLink();
    if (!link)
      throw new OpensteerError({
        code: "conflict",
        message: "This computer is not signed in to an Opensteer account.",
      });
    return this.#request(
      link.issuer,
      link.hostCredential,
      method,
      path,
      body,
      label,
      allowEmpty,
      timeoutMs,
    );
  }

  async #request(
    issuer: string,
    credential: string | null,
    method: "DELETE" | "POST",
    path: string,
    body: unknown,
    label: string,
    allowEmpty = false,
    timeoutMs = requestTimeoutMs,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(path, issuer), {
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        headers: {
          accept: "application/json",
          ...(credential !== null ? { authorization: `Bearer ${credential}` } : {}),
          ...(body === null ? {} : { "content-type": "application/json" }),
        },
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new MainComputerAccountUnreachable(error);
    }
    if (!response.ok) {
      const refusal = await mainComputerRefusalReason(response);
      await response.body?.cancel();
      throw new MainComputerAccountError({
        request: `${label} API returned HTTP ${response.status}`,
        status: response.status,
        refusal,
      });
    }
    if (allowEmpty && (response.status === 204 || response.headers.get("content-length") === "0")) {
      await response.body?.cancel();
      return null;
    }
    return readBoundedJson(response, {
      emptyError: () =>
        allowEmpty ? new EmptyResponse() : new Error(`${label} API returned an empty response`),
      invalidJsonError: (cause: unknown) =>
        new Error(`${label} API returned invalid JSON`, { cause }),
      maximumBytes: maximumResponseBytes,
      sizeError: () => new Error(`${label} API response exceeded its size limit`),
    }).catch((error: unknown) => {
      if (error instanceof EmptyResponse) return null;
      throw error;
    });
  }
}

class EmptyResponse extends Error {}

/** The Account's refusal of a main-computer step, with the reason it gave when it gave one. */
export class MainComputerAccountError extends AccountRequestError {
  readonly refusal: MainComputerRefusalReason | null;
  constructor(options: {
    readonly request: string;
    readonly status: number;
    readonly refusal: MainComputerRefusalReason | null;
  }) {
    super({ request: options.request, status: options.status });
    this.refusal = options.refusal;
  }
}

/** A typed main-computer reason only on a `409 conflict`, as the Account sends them. */
async function mainComputerRefusalReason(
  response: Response,
): Promise<MainComputerRefusalReason | null> {
  if (response.status !== 409) return null;
  try {
    const body = ControlPlaneErrorResponseSchema.safeParse(
      await readBoundedJson(response, {
        emptyError: () => new EmptyResponse(),
        invalidJsonError: () => new EmptyResponse(),
        maximumBytes: maximumResponseBytes,
        sizeError: () => new EmptyResponse(),
      }),
    );
    if (!body.success || body.data.error.code !== "conflict") return null;
    return MainComputerRefusalReasonSchema.safeParse(body.data.error.reason).data ?? null;
  } catch {
    return null;
  }
}

/** Whether an Account failure is one where nothing is known (retry later), not a refusal. */
export function accountUnavailable(error: unknown): boolean {
  return (
    error instanceof MainComputerAccountUnreachable ||
    (error instanceof AccountRequestError && (error.status >= 500 || error.status === 429))
  );
}
