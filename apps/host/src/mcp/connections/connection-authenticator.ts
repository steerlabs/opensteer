import {
  OpensteerError,
  type AgentConnectionId,
  type AgentGrant,
  type ThreadAccessMode,
  type UserId,
} from "@opensteer/core";
import type { AgentConnectionRoute } from "@opensteer/protocol";
import type { AgentConnectionStore, Company } from "@opensteer/database";
import { createHash } from "node:crypto";
import { assertCompanyAllows } from "../../company/company-limits.js";

export const connectionCredentialPrefix = "ost_mcp_";
/** A refresh token's prefix: never a bearer, only ever exchanged at the token endpoint. */
export const connectionRefreshPrefix = "ost_mcr_";
export function credentialHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
export interface AuthenticatedConnection {
  readonly connectionId: AgentConnectionId;
  readonly userId: UserId;
  readonly accessMode: ThreadAccessMode;
  readonly grant: AgentGrant;
  readonly grantRevision: number;
  readonly consentVersion: number;
  /** The connection's idle deadline, never one access token's end. */
  readonly expiresAt: number;
  readonly label?: string;
  readonly clientName?: string;
  readonly verificationStatus?: "verified" | "unverified" | "withdrawn";
  readonly verifiedProviderId?: string | null;
  /**
   * The person's Stop, as this same read of its row found it: it may still connect and list its
   * tools, and every call it makes is refused until they resume it.
   */
  readonly stopped: boolean;
}

/** No session cache: an MCP session ID never substitutes for a live bearer check. */
export class ConnectionAuthenticator {
  readonly store: Pick<AgentConnectionStore, "authenticate">;
  readonly #company: Pick<Company, "policy">;
  readonly #onFirstUse?: ((userId: UserId) => void) | undefined;
  constructor(
    store: Pick<AgentConnectionStore, "authenticate">,
    options: {
      readonly company: Pick<Company, "policy">;
      readonly onFirstUse?: ((userId: UserId) => void) | undefined;
    },
  ) {
    this.store = store;
    this.#company = options.company;
    this.#onFirstUse = options.onFirstUse;
  }

  async authenticate(
    bearer: string,
    resource?: AgentConnectionRoute | string,
  ): Promise<AuthenticatedConnection> {
    if (!/^ost_mcp_[A-Za-z0-9_-]{43}$/.test(bearer)) throw invalidConnection();
    const connection = await this.store.authenticate(credentialHash(bearer), resource);
    // Only an MCP connection signs in, and every one of them expires.
    if (!connection?.expiresAt) throw invalidConnection();
    // Told only to an agent that is connected. It works again when the limit goes.
    assertCompanyAllows(this.#company.policy, "agents");
    // The store always reads these from the row; a connection without them is refused, never
    // read as everything.
    // Its grant as the Home holds it now: what a device it covers holds there (`grantAsHeld`).
    const { heldGrant: grant, grantRevision, consentVersion } = connection;
    if (!grant || grantRevision === undefined || consentVersion === undefined)
      throw invalidConnection();
    const verificationStatus: "verified" | "unverified" | "withdrawn" | undefined =
      connection.verificationWithdrawnAt
        ? "withdrawn"
        : connection.identity?.verified
          ? "verified"
          : connection.identity
            ? "unverified"
            : undefined;
    const verifiedProviderId =
      connection.identityAtConsent?.kind === "verified"
        ? connection.identityAtConsent.directoryId
        : null;
    if (connection.firstUse === true) this.#onFirstUse?.(connection.userId);
    return {
      connectionId: connection.id,
      userId: connection.userId,
      accessMode: connection.accessMode,
      grant,
      grantRevision,
      consentVersion,
      expiresAt: Date.parse(connection.expiresAt),
      stopped: connection.stoppedAt !== null,
      ...(connection.label ? { label: connection.label } : {}),
      ...(connection.clientName ? { clientName: connection.clientName } : {}),
      ...(verificationStatus ? { verificationStatus } : {}),
      ...(verifiedProviderId !== null ? { verifiedProviderId } : {}),
    };
  }
}
function invalidConnection() {
  return new OpensteerError({
    code: "unauthorized",
    message: "The connected agent credential is invalid or expired.",
  });
}
