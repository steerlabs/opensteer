import { z } from "zod";
import type { HostFetch } from "./host-network.js";

/**
 * The attached Home is this app's update server for its own mobile UI.
 *
 * The embedded bundle is the stock UI. A Home whose active mobile build was made for this binary
 * (its runtime version) serves it over the Expo Updates protocol at `/v1/ui/mobile/expo`, and
 * expo-updates launches it from the next launch on. Nothing here reloads the app or runs before
 * first render, except the person's own choice of the standard interface.
 *
 * The way back to the standard interface never depends on the JavaScript of the build being
 * replaced. expo-updates checks the Home natively at every launch (`checkAutomatically:
 * "ON_LOAD"`, without waiting for it) and keeps the manifest filters of each answer; a Home that
 * serves the standard interface, or no longer knows this phone's key, answers with a filter no
 * build passes, so from the following launch no downloaded build is launchable. expo-updates then
 * launches the embedded bundle, and that (stock) JavaScript clears the override (`start`).
 *
 * expo-updates launches a downloaded build only while the override it was fetched under — URL
 * and request headers, byte for byte — is still the one set. So the headers are not the
 * person's session credential (a secret, and one an OAuth Home rotates) but the Home's update
 * key for this session (`GET /v1/ui/mobile/expo/credential`), which only reads the mobile UI
 * and ends with the session. The override is set only while the Home serves this phone a build:
 * without it the embedded update is the one that launches.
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
  reloadAsync(): Promise<void>;
}

export interface HomeUiUpdates {
  /**
   * The person chose the standard interface here and the Home confirmed it: clear what would
   * launch the custom build again and open the standard one now.
   */
  useStandard(): Promise<void>;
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
  /** The build this phone should run; null is the standard interface. */
  buildId: z.string().min(1).max(64).nullable(),
});

export function createHomeUiUpdates(options: {
  readonly updates: ExpoUpdatesPort;
  readonly platform: "ios" | "android";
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
  const runningBuild = () =>
    updates.isEmbeddedLaunch || updates.isEmergencyLaunch
      ? null
      : (updates.updateId?.toLowerCase() ?? null);
  const standard = () => updates.setUpdateURLAndRequestHeadersOverride(null);

  // expo-updates found nothing it may launch under the Home's URL (the Home told it "standard",
  // or the build crashed) and fell back to the embedded bundle: this one. Without the override
  // the embedded update launches normally again; following the Home sets it again if it serves
  // a build.
  if (updates.isEnabled && updates.isEmergencyLaunch) standard();

  return {
    follow(deploymentId, client) {
      const host = hosts.get(client);
      if (!updates.isEnabled || !host) return;
      followed = deploymentId;
      const mine = ++generation;
      enqueue(async () => {
        if (mine !== generation) return;
        const response = await host.fetch(new URL(credentialPath, host.origin).href, {
          headers: {
            accept: "application/json",
            "expo-platform": options.platform,
            "expo-runtime-version": updates.runtimeVersion ?? "",
          },
        });
        if (!response.ok) {
          await response.body?.cancel();
          // A Home that answers but serves this phone no mobile UI serves it the stock one; a
          // Home that cannot be reached throws above and changes nothing.
          if (mine === generation) standard();
          return;
        }
        const { requestHeaders, buildId } = CredentialSchema.parse(await response.json());
        if (mine !== generation) return;
        if (buildId === null) {
          standard();
          return;
        }
        updates.setUpdateURLAndRequestHeadersOverride({
          updateUrl: new URL(homeUiUpdatesPath, host.origin).href,
          requestHeaders,
        });
        if (runningBuild() === buildId.replace(/^uib_/u, "").toLowerCase()) return;
        const check = await updates.checkForUpdateAsync();
        if (mine !== generation) return;
        if (check.isAvailable) await updates.fetchUpdateAsync();
        // The Home changed its mind since: its answer's filters already keep the build out.
        else if (check.isRollBackToEmbedded || check.reason?.startsWith("rollback") === true)
          standard();
      });
    },

    async useStandard() {
      if (!updates.isEnabled) return;
      // A follow still in flight must not set the override again.
      ++generation;
      standard();
      // Without the override no downloaded build is launchable, so the reload opens the
      // embedded one. Should it fail, the next launch does.
      if (runningBuild() !== null) await updates.reloadAsync();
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
