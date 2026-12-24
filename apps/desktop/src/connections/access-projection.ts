import { hostKeyFingerprint, type HostCapability } from "@opensteer/deployment-authority";
import type { DeploymentId } from "@opensteer/core";
import type { DesktopDeploymentSummary } from "@opensteer/protocol/desktop";
import {
  describeConnectionAccess,
  usesHostNativeOAuth,
  type DeploymentCatalogStore,
  type DeploymentConnection,
  type LocalHostRuntime,
} from "@opensteer/client/connections";
import type {
  PersonalHostRuntimeRecord,
  PersonalHostRuntimeSource,
} from "../supervisor/personal-host-runtime.js";

/**
 * One catalog row as the Desktop presents it, plus the facts the access service
 * needs that the renderer never sees.
 */
export interface DeploymentAccessCatalogDeployment extends DesktopDeploymentSummary {
  readonly authorityKey?: string | undefined;
  readonly capabilities?: readonly HostCapability[] | null;
  readonly currentApiVersion?: number | undefined;
  /** Which Opensteer account listed this row; null for a row no account listed. */
  readonly accountOwner: { readonly issuer: string; readonly subject: string } | null;
  readonly accountLivenessExpiresAt: string | null;
  readonly hasAccountConnectRoute: boolean;
  readonly hasVerifiedAccountRoute: boolean;
  /** True when the Account listing says this routed Mac's liveness lapsed. */
  readonly mainComputerAsleep?: boolean;
  /** True when the Account listing says the person signed out on the main computer. */
  readonly mainComputerSignedOut?: boolean;
  /**
   * The login held for a Home that signs people in itself, as it is when asked: a sign-out changes
   * it without changing the catalog. Absent for a Home signed in to any other way.
   */
  readonly hostLogin?: () => string | null;
  /** The attachment key, or null for a row with no live route. */
  readonly key: string | null;
  readonly source: "account" | "manual" | "this-device";
}

export interface CatalogProjection {
  readonly deployments: readonly DeploymentAccessCatalogDeployment[];
  readonly revision: number;
  readonly selectedDeploymentId: string | null;
}

/**
 * The one projection of the connection catalog: one catalog load, one runtime
 * read, and one `describeConnectionAccess` per row. Nothing downstream reads a
 * connection's routing fields again.
 */
export class DesktopAccessProjection {
  readonly #catalog: Pick<DeploymentCatalogStore, "load">;
  readonly #hostLogin: (connection: DeploymentConnection) => string | null;
  readonly #localRuntime: PersonalHostRuntimeSource;
  readonly #supervisedDeploymentId: () => Promise<DeploymentId | null>;

  constructor(options: {
    readonly catalog: Pick<DeploymentCatalogStore, "load">;
    /** The login held for a Home that signs people in itself. */
    readonly hostLogin?: (connection: DeploymentConnection) => string | null;
    readonly localRuntime: PersonalHostRuntimeSource;
    readonly supervisedDeploymentId: () => Promise<DeploymentId | null>;
  }) {
    this.#catalog = options.catalog;
    this.#hostLogin = options.hostLogin ?? (() => null);
    this.#localRuntime = options.localRuntime;
    this.#supervisedDeploymentId = options.supervisedDeploymentId;
  }

  async read(): Promise<CatalogProjection> {
    const [catalog, runtime, supervisedDeploymentId] = await Promise.all([
      this.#catalog.load(),
      this.#localRuntime.current(),
      this.#supervisedDeploymentId(),
    ]);
    const localRuntime = desktopLocalHostRuntime(runtime);
    return {
      deployments: catalog.deployments.map((connection) => {
        const facts = describeConnectionAccess(connection, localRuntime);
        const document = connection.authority.document;
        // Supervision is durable and routing is live: a stopped local Personal
        // stack is still the one this computer keeps, so this stays deployment
        // identity rather than becoming `access === "owner"`.
        const onThisComputer = document.deploymentId === supervisedDeploymentId;
        const fromAccount = connection.source.kind === "account";
        return {
          access: facts.access,
          capabilities: facts.key === null ? null : (connection.capabilities ?? null),
          currentApiVersion: facts.key === null ? undefined : connection.currentApiVersion,
          accountOwner:
            connection.source.kind === "account"
              ? { issuer: connection.source.issuer, subject: connection.source.subject }
              : null,
          accountLivenessExpiresAt: facts.accountLivenessExpiresAt,
          activeOrigin: facts.origin,
          canonicalOrigin: document.canonicalOrigin,
          hasAccountConnectRoute: fromAccount && facts.hasSignedRoute,
          hasVerifiedAccountRoute: fromAccount && facts.hasVerifiedRoute,
          ...(!onThisComputer && usesHostNativeOAuth(connection)
            ? { hostLogin: () => this.#hostLogin(connection) }
            : {}),
          ...(facts.mainComputerAsleep ? { mainComputerAsleep: true } : {}),
          ...(facts.mainComputerSignedOut ? { mainComputerSignedOut: true } : {}),
          id: document.deploymentId,
          key: facts.key,
          authorityKey: JSON.stringify([
            connection.authority.document.deploymentId,
            connection.authority.document.hostInstanceId,
            hostKeyFingerprint(connection.authority.publicKey.spki),
          ]),
          kind: connection.kind,
          lastUsedAt: connection.lastUsedAt,
          name: connection.name,
          onThisComputer,
          routes: connection.endpoints.map(({ kind, origin }) => ({
            kind,
            origin,
            selected: origin === facts.origin,
          })),
          source: onThisComputer ? "this-device" : fromAccount ? "account" : "manual",
        };
      }),
      revision: catalog.revision,
      selectedDeploymentId: catalog.selectedDeploymentId,
    };
  }
}

/**
 * Only a running Host can own a session, so the owner arm is fed by the
 * supervisor's live runtime record and never by the manifest on disk.
 */
export function desktopLocalHostRuntime(
  runtime: PersonalHostRuntimeRecord | null,
): LocalHostRuntime | null {
  return runtime === null
    ? null
    : { authority: runtime.discoveryEnvelope, localOrigin: runtime.localOrigin };
}
