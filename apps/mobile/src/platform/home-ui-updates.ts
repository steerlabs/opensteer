import { z } from "zod";
import type { HostFetch } from "./host-network.js";

/**
 * The attached Home is this app's update server for its own mobile UI.
 *
 * The embedded bundle is the stock UI. A Home whose active mobile build was made for this binary
 * (its runtime version) serves it over the Expo Updates protocol at `/v1/ui/mobile/expo`, and
 * expo-updates launches it from the next launch on. Nothing here runs before first render or
 * reloads the app: a check starts after attachment, downloads in the background, and what is
 * running keeps running when the Home cannot be reached or anything fails.
 *
 * expo-updates launches a downloaded build only while the override it was fetched under — URL
 * and request headers, byte for byte — is still the one set. So the headers are not the
 * person's session credential (a secret, and one an OAuth Home rotates) but the Home's update
 * key for this session (`GET /v1/ui/mobile/expo/credential`), which only reads the mobile UI
 * and ends with the session. Clearing the override is what returns the phone to stock: the
 * embedded update is the only one launchable without it.
 */
export const homeUiUpdatesPath = "/v1/ui/mobile/expo";
const credentialPath = `${homeUiUpdatesPath}/credential`;

/** The part of `expo-updates` this uses, so tests and builds without it can stand in. */
export interface ExpoUpdatesPort {
  readonly isEnabled: boolean;
  readonly isEmbeddedLaunch: boolean;
  readonly isEmergencyLaunch: boolean;
  /** The running update, null when expo-updates fell back to the embedded bundle. */
  readonly updateId: string | null;
  /** This binary's runtime version: a build runs here only when it was made for it. */
  readonly runtimeVersion: string | null;
  setUpdateURLAndRequestHeadersOverride(
    override: { updateUrl: string; requestHeaders: Record<string, string> } | null,
  ): void;
  checkForUpdateAsync(): Promise<{
    readonly isAvailable: boolean;
    readonly isRollBackToEmbedded: boolean;
    readonly reason?: string | undefined;
  }>;
  fetchUpdateAsync(): Promise<unknown>;
}

export interface HomeUiUpdates {
  /** Follow the Home a client was just attached to: point expo-updates at it and check. */
  follow(deploymentId: string, client: object): void;
  /** The Home stopped being this phone's (signed out, removed): the next launch is stock. */
  forget(deploymentId: string): void;
  /** Settles once everything asked of it so far has run. */
  idle(): Promise<void>;
}

interface HomeUiHost {
  readonly origin: string;
  /** The attachment's own transport: its credential, its origin fence, no redirects. */
  readonly fetch: HostFetch;
}

const hosts = new WeakMap<object, HomeUiHost>();

/** Called where a network client is attached; a mock Home registers nothing and is not followed. */
export function registerHomeUiHost(client: object, host: HomeUiHost): void {
  hosts.set(client, host);
}

const CredentialSchema = z.object({
  requestHeaders: z.record(z.string().min(1).max(64), z.string().max(1_024)),
});

export function createHomeUiUpdates(options: {
  readonly updates: ExpoUpdatesPort;
  /** Where a failure is noted; it never reaches the person, who keeps what is running. */
  readonly report?: (error: unknown) => void;
}): HomeUiUpdates {
  const { updates } = options;
  let followed: string | null = null;
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (run: () => Promise<void>) => {
    queue = queue.then(run).catch((error: unknown) => options.report?.(error));
  };
  const runsDownloadedBuild = () =>
    !updates.isEmbeddedLaunch && !updates.isEmergencyLaunch && updates.updateId !== null;

  return {
    follow(deploymentId, client) {
      const host = hosts.get(client);
      if (!updates.isEnabled || !host) return;
      followed = deploymentId;
      const mine = ++generation;
      enqueue(async () => {
        if (mine !== generation) return;
        const response = await host.fetch(new URL(credentialPath, host.origin).href, {
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          await response.body?.cancel();
          // A Home that answers but serves this phone no mobile UI serves it the stock one; a
          // Home that cannot be reached throws above and changes nothing.
          if (mine === generation) updates.setUpdateURLAndRequestHeadersOverride(null);
          return;
        }
        const { requestHeaders } = CredentialSchema.parse(await response.json());
        if (mine !== generation) return;
        updates.setUpdateURLAndRequestHeadersOverride({
          updateUrl: new URL(homeUiUpdatesPath, host.origin).href,
          requestHeaders,
        });
        const check = await updates.checkForUpdateAsync();
        if (mine !== generation) return;
        if (check.isAvailable) {
          await updates.fetchUpdateAsync();
          return;
        }
        const stock =
          check.isRollBackToEmbedded ||
          check.reason?.startsWith("rollback") === true ||
          (check.reason === "noUpdateAvailableOnServer" && !runsDownloadedBuild());
        if (stock) updates.setUpdateURLAndRequestHeadersOverride(null);
      });
    },

    idle: () => queue,

    forget(deploymentId) {
      if (!updates.isEnabled || followed !== deploymentId) return;
      followed = null;
      const mine = ++generation;
      enqueue(async () => {
        if (mine === generation) updates.setUpdateURLAndRequestHeadersOverride(null);
      });
    },
  };
}
