import { z } from "zod";
import { OpensteerError } from "@opensteer/core";
import {
  HostLeaseReleaseRequestSchema,
  HostLeaseReleaseResponseSchema,
  HostLeaseRequestSchema,
  HostLeaseResponseSchema,
  HostTransferArchiveRequestSchema,
  HostTransferCopyRequestSchema,
  HostTransferBeginRequestSchema,
  HostTransferBeginResponseSchema,
  hostLeasePath,
  hostOffersCloudComputerHeader,
  hostCopiesAheadHeader,
  hostReadsAiPlansHeader,
  hostReadsIncludedAiHeader,
  hostTransferArchivePath,
  hostTransferCopyPath,
  hostTransferPath,
  hostTransfersPath,
  type HostLeaseReleaseRequest,
  type HostLeaseRequest,
  type HostLeaseResponse,
  type HostTransferArchiveRequest,
  type HostTransferCopyRequest,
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
import {
  AccountRequestError,
  AccountUnreachable,
  readAccountJson,
} from "../access/account-directory-client.js";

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
  /** The source serves this transfer's copies while it goes on working. */
  offerTransferCopy(transferId: string, request: HostTransferCopyRequest): Promise<void>;
  cancelTransfer(transferId: string): Promise<void>;
  completeTransfer(
    transferId: string,
    request: HostTransferCompleteRequest,
  ): Promise<HostTransferCompleteResponse>;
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

  async idle(kind: string, token: string, due?: number | null) {
    return z
      .object({
        phase: z.enum(["open", "armed", "sleep", "wake"]),
        token: z.string(),
        updateUntil: z.number().optional(),
      })
      .parse(
        await this.#json(
          "POST",
          "/v1/cloud-computers/idle",
          { kind, token, due },
          "Home idle",
          false,
          10_000,
        ),
      );
  }

  async lease(request: HostLeaseRequest): Promise<HostLeaseResponse> {
    return HostLeaseResponseSchema.parse(
      await this.#json(
        "POST",
        hostLeasePath,
        HostLeaseRequestSchema.parse(request),
        "Lease",
        false,
        requestTimeoutMs,
        {
          [hostOffersCloudComputerHeader]: "1",
          [hostCopiesAheadHeader]: "1",
          [hostReadsAiPlansHeader]: "1",
          [hostReadsIncludedAiHeader]: "1",
        },
      ),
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

  async offerTransferCopy(transferId: string, request: HostTransferCopyRequest): Promise<void> {
    await this.#json(
      "POST",
      hostTransferCopyPath(transferId),
      HostTransferCopyRequestSchema.parse(request),
      "Transfer copy",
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
    headers: Readonly<Record<string, string>> = {},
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
      headers,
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
    headers: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(path, issuer), {
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        headers: {
          ...headers,
          accept: "application/json",
          ...(credential !== null ? { authorization: `Bearer ${credential}` } : {}),
          ...(body === null ? {} : { "content-type": "application/json" }),
        },
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AccountUnreachable(error);
    }
    if (!response.ok) {
      const refusal = await mainComputerRefusalReason(response);
      await response.body?.cancel().catch(() => undefined);
      throw new MainComputerAccountError({
        request: `${label} API returned HTTP ${response.status}`,
        status: response.status,
        refusal,
      });
    }
    if (allowEmpty && (!response.body || response.headers.get("content-length") === "0"))
      return null;
    return readAccountJson(response, label, maximumResponseBytes);
  }
}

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
      await readAccountJson(response, "Refusal", maximumResponseBytes),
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
    error instanceof AccountUnreachable ||
    (error instanceof AccountRequestError && (error.status >= 500 || error.status === 429))
  );
}
