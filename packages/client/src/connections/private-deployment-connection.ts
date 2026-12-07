import {
  DesktopConnectPrivateDeploymentInputSchema,
  type DesktopConnectPrivateDeploymentInput,
} from "@opensteer/protocol/desktop";
import { verifyDeploymentAddress } from "./home-address.js";
import {
  deploymentConnectionFromVerifiedEndpoints,
  type DeploymentCatalogStore,
} from "./deployment-catalog.js";

/**
 * Establishes first trust in a Home on its own server without sending a cookie,
 * OAuth token, or caller-provided identity metadata: its signed canonical
 * discovery is pinned and then signed in to with that Host's own native
 * sign-in.
 */
export class PrivateDeploymentConnectionService {
  readonly #catalog: Pick<DeploymentCatalogStore, "upsertAndSelect">;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: {
    readonly catalog: Pick<DeploymentCatalogStore, "upsertAndSelect">;
    readonly fetch?: typeof globalThis.fetch;
    readonly sessions?: unknown;
  }) {
    this.#catalog = options.catalog;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async connect(input: DesktopConnectPrivateDeploymentInput | unknown): Promise<void> {
    const parsed = DesktopConnectPrivateDeploymentInputSchema.parse(input);
    const verified = await verifyDeploymentAddress({ fetch: this.#fetch, origin: parsed.origin });
    await this.#catalog.upsertAndSelect(
      deploymentConnectionFromVerifiedEndpoints({
        accountAccess: null,
        endpoints: [verified],
        kind: verified.kind,
        name: addressDeploymentName(parsed.origin),
        source: { kind: "manual" },
      }),
    );
  }
}

function addressDeploymentName(origin: string): string {
  const hostname = new URL(origin).hostname;
  return hostname.length <= 120 ? hostname : "Home";
}
