import { createHash, randomBytes } from "node:crypto";
import {
  OpensteerError,
  type BrowserProfileId,
  type EnvironmentId,
  type UserId,
} from "@opensteer/core";
import type { BrowserSessionId } from "@opensteer/protocol";
import type { StandardCdpMode } from "@opensteer/protocol/standard-cdp";

export const standardCdpConnectPrefix = "/v1/browser/connect/";

export interface CdpAuthority {
  /** This attachment was admitted only because the browser was made for the connection. */
  readonly requiresOwnBrowser?: true;
  /** Internal to a reviewed script. No raw CDP ticket receives this authority. */
  readonly script?: import("@opensteer/database").TaskScriptScope & {
    readonly profileId: BrowserProfileId;
  };
  readonly agentBindingId: string;
  readonly ownerId: UserId;
  readonly environmentId?: EnvironmentId;
  readonly expiresAt?: number;
}

export interface StandardCdpFacts {
  readonly requiresOwnBrowser?: true;
  readonly profileId: BrowserProfileId | null;
  readonly profileBindingId: string | null;
  readonly runtimeId: string;
  readonly placementKey: string;
  readonly grantRevision: number | null;
  readonly agentConnectionId: string | null;
  readonly seed?: {
    readonly surfaceId: import("@opensteer/core").BrowserSurfaceId;
    readonly generation: number;
  };
  readonly accessMode?: import("@opensteer/core").ThreadAccessMode;
  /** The work the connection is for: its task, or the connected agent working directly. */
  readonly owner?: import("@opensteer/core").WorkOwner | null;
}

export interface StandardCdpTicketClaims {
  readonly authority: Omit<CdpAuthority, "environmentId">;
  readonly browserSessionId: BrowserSessionId;
  readonly mode: StandardCdpMode;
  readonly facts: StandardCdpFacts;
}

const ticketPattern = /^[A-Za-z0-9_-]{43}$/u;
const maxTickets = 4_096;
const maxTtl = 300_000;

type TicketInput = Omit<StandardCdpTicketClaims, "authority"> & {
  readonly authority: CdpAuthority;
  readonly ttl?: number;
};

interface StoredTicket {
  claims: StandardCdpTicketClaims;
  expiresAt: number;
}

export class StandardCdpTickets {
  readonly #claims: Map<string, StoredTicket>;
  readonly #now: () => number;

  constructor(now = Date.now, claims = new Map<string, StoredTicket>()) {
    this.#now = now;
    this.#claims = claims;
  }

  issue(input: TicketInput): string {
    return this.issueWithExpiry(input).ticket;
  }

  issueWithExpiry(input: TicketInput) {
    const { ttl = 60_000, authority, browserSessionId, mode, facts } = input;
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > maxTtl)
      throw new OpensteerError({
        code: "bad_request",
        message: "Browser connection links last at most five minutes.",
      });
    const now = this.#now();
    const expiresAt = Math.min(now + ttl, authority.expiresAt ?? Infinity);
    if (expiresAt <= now)
      throw new OpensteerError({ code: "forbidden", message: "Browser authority expired." });
    for (const [key, entry] of this.#claims) if (entry.expiresAt <= now) this.#claims.delete(key);
    if (this.#claims.size >= maxTickets)
      throw new OpensteerError({
        code: "conflict",
        message: "Too many pending browser connection links.",
      });
    const ticket = randomBytes(32).toString("base64url");
    const key = digest(ticket);
    const entry: StoredTicket = {
      claims: Object.freeze({
        authority: Object.freeze({
          ...(facts.requiresOwnBrowser ? { requiresOwnBrowser: true as const } : {}),
          agentBindingId: authority.agentBindingId,
          ownerId: authority.ownerId,
          ...(authority.expiresAt !== undefined ? { expiresAt: authority.expiresAt } : {}),
        }),
        browserSessionId,
        mode,
        facts: Object.freeze({ ...facts }),
      }),
      expiresAt,
    };

    this.#claims.set(key, entry);
    return { ticket, expiresAt };
  }

  consume(ticket: string): StandardCdpTicketClaims | undefined {
    if (!ticketPattern.test(ticket)) return undefined;
    const key = digest(ticket);
    const entry = this.#claims.get(key);
    if (!entry) return undefined;
    this.#claims.delete(key);
    return entry.expiresAt > this.#now() ? entry.claims : undefined;
  }

  bindingsForConnection(connectionId: string): Set<string> {
    const bindings = new Set<string>();
    for (const { claims } of this.#claims.values())
      if (claims.facts.agentConnectionId === connectionId)
        bindings.add(claims.authority.agentBindingId);
    return bindings;
  }

  revoke(agentBindingId: string): void {
    for (const [key, entry] of this.#claims)
      if (entry.claims.authority.agentBindingId === agentBindingId) this.#claims.delete(key);
  }

  /** Every outstanding ticket ends: this Home's addresses changed after it was issued (G3). */
  revokeAll(): void {
    this.#claims.clear();
  }
}

function digest(ticket: string): string {
  return createHash("sha256").update(ticket, "ascii").digest("hex");
}
