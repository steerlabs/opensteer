import type { PrivateFilesystem } from "@opensteer/client/connections";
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
 *
 * A build is one Home's. Selecting another Home clears the override before it is dialed
 * (`select`), and a launch running another Home's build reopens as the standard interface before
 * any client of that Home is attached (`admit`).
 *
 * The owner file and the override change only in one short queue that never waits on the
 * network, so forgetting a Home is never held behind a check or download still out.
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
  /**
   * This Home was just chosen on the phone, before it is dialed (and whether or not it can be):
   * another Home's override and owner are cleared. Never rejects.
   */
  select(deploymentId: string): Promise<void>;
  /**
   * Whether a client of this Home may be attached in this launch. A launch running another
   * Home's build may not: it reloads into the standard interface instead, and answers false
   * whether or not the reload happens.
   */
  admit(deploymentId: string): Promise<boolean>;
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

/**
 * Which Home's URL the override names, kept across launches: expo-updates keeps the override but
 * cannot say whose it is, and a Home can be signed out of or removed before this launch follows
 * it.
 */
export interface HomeUiOverrideOwner {
  read(): Promise<string | null>;
  write(deploymentId: string | null): Promise<void>;
}

const OverrideOwnerFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  deploymentId: z.string().min(1).max(128).nullable(),
});

/** The owner on record in a private file; one that cannot be read names no Home. */
export function homeUiOverrideOwnerFile(options: {
  readonly filePath: string;
  readonly privateFiles: PrivateFilesystem;
}): HomeUiOverrideOwner {
  return {
    async read() {
      try {
        const stored = await options.privateFiles.readFile(options.filePath, 1_024);
        if (stored === null) return null;
        const parsed = OverrideOwnerFileSchema.safeParse(
          JSON.parse(new TextDecoder().decode(stored)) as unknown,
        );
        return parsed.success ? parsed.data.deploymentId : null;
      } catch {
        return null;
      }
    },
    async write(deploymentId) {
      await options.privateFiles.writeFileAtomic(
        options.filePath,
        JSON.stringify({ schemaVersion: 1, deploymentId }),
      );
    },
  };
}

/** Answers that say this Home serves this phone no mobile UI, rather than "not now". */
const refusals = new Set([401, 403, 404]);

export function createHomeUiUpdates(options: {
  readonly updates: ExpoUpdatesPort;
  readonly platform: "ios" | "android";
  readonly owner: HomeUiOverrideOwner;
  /** Where a failure is noted; it never reaches the person, who keeps what is running. */
  readonly report?: (error: unknown) => void;
}): HomeUiUpdates {
  const { updates } = options;
  const report = (error: unknown) => options.report?.(error);
  let followed: string | null = null;
  let generation = 0;
  const runningBuild = () =>
    updates.isEmbeddedLaunch || updates.isEmergencyLaunch
      ? null
      : (updates.updateId?.toLowerCase() ?? null);
  // The Home whose build this launch runs: the owner on record when it began, read before
  // anything here writes it.
  const launchOwner: Promise<string | null> =
    updates.isEnabled && runningBuild() !== null
      ? options.owner.read().catch(() => null)
      : Promise.resolve(null);
  // Owner-file and override changes, one at a time; nothing in here waits on the network.
  let mutations: Promise<unknown> = launchOwner;
  const mutate = <T>(run: () => Promise<T>): Promise<T> => {
    const next = mutations.then(run);
    mutations = next.catch(() => undefined);
    return next;
  };
  // Everything started and not yet settled, for `idle`.
  const running = new Set<Promise<void>>();
  const track = (work: Promise<void>) => {
    const settled = work.catch(report).finally(() => running.delete(settled));
    running.add(settled);
  };
  // Cleared before its owner is forgotten, and its owner recorded before it is set: whatever a
  // launch ends between, the owner on record never misses an override that is set.
  const standard = async () => {
    updates.setUpdateURLAndRequestHeadersOverride(null);
    await options.owner.write(null);
  };
  /** Applies a follow's finding only while that follow is still the current one. */
  const ifCurrent = (mine: number, run: () => Promise<void>) =>
    mutate(async () => {
      if (mine === generation) await run();
    });
  let reloading: Promise<void> | null = null;

  // expo-updates found nothing it may launch under the Home's URL (the Home told it "standard",
  // or the build crashed) and fell back to the embedded bundle: this one. Without the override
  // the embedded update launches normally again; following the Home sets it again if it serves
  // a build.
  if (updates.isEnabled && updates.isEmergencyLaunch) track(mutate(standard));

  return {
    async select(deploymentId) {
      if (!updates.isEnabled) return;
      // A follow of the Home left behind must not set its override again.
      if (followed !== null && followed !== deploymentId) {
        followed = null;
        ++generation;
      }
      await mutate(async () => {
        const recorded = await options.owner.read();
        if (recorded !== null && recorded !== deploymentId) await standard();
      }).catch(report);
    },

    async admit(deploymentId) {
      if (!updates.isEnabled || runningBuild() === null) return true;
      if ((await launchOwner) === deploymentId) return true;
      // Whatever the owner file says, no override may survive to relaunch this build.
      reloading ??= mutate(standard)
        .then(() => updates.reloadAsync())
        .finally(() => (reloading = null));
      await reloading.catch(report);
      return false;
    },

    follow(deploymentId, client) {
      const host = hosts.get(client);
      if (!updates.isEnabled || !host) return;
      followed = deploymentId;
      const mine = ++generation;
      track(
        (async () => {
          // A follow overtaken in the same turn (the phone switched again) never asks.
          await Promise.resolve();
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
            // A Home that refuses this phone its mobile UI serves it the stock one. One that is
            // restarting or busy (5xx, 429), like one that cannot be reached (which throws
            // above), changes nothing: the native check at the next launch hears from it again.
            if (refusals.has(response.status)) await ifCurrent(mine, standard);
            return;
          }
          const { requestHeaders, buildId } = CredentialSchema.parse(await response.json());
          if (buildId === null) {
            await ifCurrent(mine, standard);
            return;
          }
          let pointed = false;
          await ifCurrent(mine, async () => {
            await options.owner.write(deploymentId);
            updates.setUpdateURLAndRequestHeadersOverride({
              updateUrl: new URL(homeUiUpdatesPath, host.origin).href,
              requestHeaders,
            });
            pointed = true;
          });
          if (!pointed || runningBuild() === buildId.replace(/^uib_/u, "").toLowerCase()) return;
          const check = await updates.checkForUpdateAsync();
          if (mine !== generation) return;
          // A build downloaded after this Home was forgotten was fetched under an override that
          // is gone, so it never launches.
          if (check.isAvailable) await updates.fetchUpdateAsync();
          // The Home serves the standard interface again since it issued the key. A check keeps
          // no manifest filters (only the native check at launch and a fetch do), so the
          // override is cleared here.
          else if (check.isRollBackToEmbedded || check.reason?.startsWith("rollback") === true)
            await ifCurrent(mine, standard);
        })(),
      );
    },

    async useStandard() {
      if (!updates.isEnabled) return;
      // A follow still in flight must not set the override again.
      ++generation;
      await mutate(standard);
      // Without the override no downloaded build is launchable, so the reload opens the
      // embedded one. It can fail or wait behind the launch's own check; the next launch opens
      // the standard interface either way, and the caller says so.
      if (runningBuild() !== null) await updates.reloadAsync();
    },

    async idle() {
      while (running.size > 0) await Promise.all(running);
      await mutations;
    },

    forget(deploymentId) {
      if (!updates.isEnabled) return;
      // The Home followed now, or one whose override an earlier launch set.
      const wasFollowed = followed === deploymentId;
      if (wasFollowed) {
        followed = null;
        ++generation;
      }
      track(
        mutate(async () => {
          if (wasFollowed || (await options.owner.read()) === deploymentId) await standard();
        }),
      );
    },
  };
}
