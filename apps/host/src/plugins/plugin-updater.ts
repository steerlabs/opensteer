import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { OpensteerError, refused, type UserId } from "@opensteer/core";
import {
  installedUpstream,
  isHomeWorkWaiting,
  type CatalogSource,
  type InstalledSource,
  type PluginServerDescriptor,
  type PluginStore,
} from "@opensteer/database";
import type { PluginCommand, PluginUpdateState } from "@opensteer/protocol";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { systemClock, type Clock } from "@opensteer/shared/clock";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { z } from "zod";
import type { CompanyPlugins } from "../company/company-plugins.js";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";
import { installFailure, invalidPublication } from "./parts/sandbox-part.js";
import { catalogUnavailable, type CatalogRelease, type PluginCatalog } from "./plugin-catalog.js";
import type { PluginComputer } from "./plugin-computers.js";
import type { PluginPublisher, PublisherContext } from "./plugin-publisher.js";
import type { ServerPart } from "./parts/server-part.js";

type Update = Extract<PluginCommand, { type: "plugins.update" }>;

/** How often a Home asks the catalog whether anything changed, give or take a quarter. */
const checkEveryMs = 6 * 60 * 60_000;
/** Until a plugin that was busy is looked at again. */
const waitMs = 15 * 60_000;

/** A release this Home does not try again by itself, by plugin, or by catalog ID until it is one. */
const HeldSchema = z.record(
  z.string(),
  z.object({
    digest: z.string(),
    /**
     * `sign-in`: an account would need linking again. `older`: the app in it is an older one than
     * is here, so nothing failed. Otherwise the Host that could not build it, and why.
     */
    because: z.union([
      z.enum(["sign-in", "older"]),
      z.object({ host: z.string(), message: z.string().optional() }),
    ]),
    /** What it was given to sign in with and does not take (`CompanyPlugins`). */
    account: z.string().optional(),
  }),
);
type Hold = z.infer<typeof HeldSchema>[string];

/** Does one plugin's part of a pass, which answers whether nothing of it has to wait. */
export type Attempt = (id: string, work: () => Promise<boolean>) => Promise<void>;

interface CatalogPlugin {
  readonly id: string;
  readonly version: number;
  readonly upstream: InstalledSource | null;
}
export interface CatalogStanding {
  readonly update: PluginUpdateState;
  readonly iconRef: string | null;
}

export interface PluginUpdaterOptions {
  readonly catalog: Pick<PluginCatalog, "defaults" | "newest" | "newestOf" | "refresh">;
  readonly plugins: Pick<PluginStore, "defaultPluginSettings" | "fromCatalog" | "get">;
  readonly publisher: Pick<PluginPublisher, "install" | "update">;
  /** Brings what a company gives in each pass, and says what that leaves to this one. */
  readonly company?: Pick<CompanyPlugins, "begin">;
  /** Has each connected computer look again at the versions it has not taken. */
  readonly server: Pick<ServerPart, "online" | "reconcile">;
  readonly computers: (owner: UserId, platforms: readonly string[]) => Promise<PluginComputer[]>;
  /** Whether work of this plugin is open: it keeps the version it runs. */
  readonly working: (pluginId: string) => Promise<boolean>;
  /** Runs one change of a plugin at a time, the person's and the agents' included. */
  readonly serialize: <T>(pluginId: string, work: () => Promise<T>) => Promise<T>;
  readonly changed: (owner: UserId, pluginId: string) => void;
  /** Where it remembers what it holds back, private to this Home. */
  readonly directory: string;
  readonly releaseVersion: string;
  readonly clock?: Clock;
  /** Stop checking the catalog as soon as the Home begins to close. */
  readonly stopping?: AbortSignal;
  readonly onError: (error: unknown) => void;
}

/**
 * Installs the plugins every Home gets and keeps each plugin from the catalog at its newest
 * release, one at a time, through the publisher. A version somebody made or went back to stays
 * until the person takes the update, and one that needs an account linked again keeps working at
 * the version it has. With nothing new it asks the catalog one question and starts nothing.
 */
export class PluginUpdater {
  readonly #options: PluginUpdaterOptions;
  readonly #clock: Clock;
  readonly #drain: DeadlineDrain;
  readonly #closing = new AbortController();
  readonly #file: string;
  /** One file holds what every plugin waits for, and two can change at once. */
  readonly #holding = new MutationQueue();
  #kept: Promise<z.infer<typeof HeldSchema>> | undefined;
  #nextCheck = 0;

  constructor(options: PluginUpdaterOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#file = join(options.directory, "held.json");
    this.#drain = new DeadlineDrain({
      clock: this.#clock,
      drain: () => this.#pass(),
      onError: options.onError,
    });
  }

  /** Something a plugin waited for may have happened: a computer joined, or work may start. */
  wake(): void {
    this.#drain.wake();
  }

  /** This Host may start work now: also asks the catalog what is new. */
  check(): void {
    this.#nextCheck = 0;
    this.#drain.wake();
  }

  async idle(): Promise<void> {
    await this.#drain.settled();
  }

  close(): Promise<void> {
    this.#closing.abort();
    return this.#drain.close();
  }

  /** Looks up how a plugin from the catalog stands with its newest release, and its icon there. */
  async standing() {
    const [newest, held] = await Promise.all([this.#options.catalog.newestOf(), this.holds()]);
    return ({ id, version, upstream }: CatalogPlugin): CatalogStanding | undefined => {
      const release = upstream && newest(upstream);
      if (!release) return undefined;
      const { installed } = upstream;
      const hold = held[id]?.digest === release.digest ? held[id].because : undefined;
      const update: PluginUpdateState =
        version < installed.version ||
        (version !== installed.version && release.digest !== installed.digest)
          ? "available"
          : hold === "sign-in"
            ? "sign-in"
            : typeof hold === "object"
              ? "failed"
              : "current";
      return { update, iconRef: release.iconRef };
    };
  }

  /** The person's or an agent's own update: over an edited version, or one held for a sign-in. */
  async update(context: PublisherContext, command: Update): Promise<{ version: number }> {
    const { pluginId } = command;
    const plugin = (await this.#options.plugins.fromCatalog(context.owner)).find(
      ({ id }) => id === pluginId,
    );
    if (!plugin) throw invalidPublication("The catalog does not update this plugin.");
    const { catalog } = this.#options;
    // The site's word on what is newest, or for a plugin this Host carries itself, the Host's.
    const read = await catalog.refresh().catch((error: unknown) => catalogUnavailable(error));
    const release = (await catalog.newest())(plugin.source.id);
    if (!release) throw read ?? invalidPublication("The catalog no longer lists this plugin.");
    const { installed } = plugin.source;
    if (release.digest === installed.digest && installed.version === plugin.activeVersion)
      return { version: installed.version };
    const result = await this.#options.publisher.update(context, command, release, false);
    if (!("version" in result))
      throw result.status === "build-error"
        ? invalidPublication(installFailure(result.error))
        : refused("conflict", "The update needs an account linked again.");
    await this.hold(pluginId, undefined);
    return result;
  }

  async #pass() {
    const { catalog, plugins, server, onError } = this.#options;
    const settings = await plugins.defaultPluginSettings();
    // A Home nobody owns yet: its first owner wakes this.
    if (!settings) return null;
    const { ownerId } = settings;
    let failed = false;
    let waiting = false;
    const attempt: Attempt = async (id, work) => {
      if (this.#closing.signal.aborted || this.#options.stopping?.aborted) return;
      try {
        if (!(await work())) waiting = true;
      } catch (error) {
        // Work held by a lease or a move is woken by the main computer.
        if (isHomeWorkWaiting(error)) return;
        failed = true;
        if (!isEngineUnavailable(error))
          onError(new Error(`Could not bring the plugin "${id}" up to date`, { cause: error }));
      }
    };
    const context = { owner: ownerId, signal: this.#closing.signal };
    const company = await this.#options.company?.begin(context);
    // The engine does not know yet what is in force here, and nothing is brought before it does.
    if (company === null) return retryWithBackoff;
    const own = company?.own ?? true;
    // The Home and a computer that joined have these without the catalog, so first.
    for (const release of own ? catalog.defaults() : [])
      if (settings.defaultPlugins[release.id] !== null && !company?.given.has(release.id))
        await attempt(release.id, () => this.#installDefault(context, release));
    // What the company gives waits for the catalog only with one of ours among it, maybe new there.
    if (!company?.given.size) await company?.bring(attempt);
    if (company?.stopped) return failed ? retryWithBackoff : null;
    let looked = false;
    if (this.#clock.now() >= this.#nextCheck)
      try {
        await catalog.refresh();
        looked = true;
        this.#nextCheck = this.#clock.now() + Math.round(checkEveryMs * (0.75 + Math.random() / 2));
      } catch (error) {
        if (this.#options.stopping?.aborted) return null;
        onError(error);
        failed = true;
      }
    if (this.#options.stopping?.aborted) return null;
    if (company?.given.size) await company.bring(attempt);
    const newest = await catalog.newest();
    const installed = own ? await plugins.fromCatalog(ownerId) : [];
    const releases = new Map(installed.map(({ source }) => [source.id, newest(source.id)]));
    for (const { id, activeVersion, source } of installed) {
      const release = source.company ? undefined : releases.get(source.id);
      if (release && behind(activeVersion, source, release) && !(await this.held(id, release)))
        await attempt(id, () =>
          this.#options.serialize(id, () => this.#updatePlugin(context, id, release)),
        );
    }
    // A Mac that refused a version, or could not take it, is asked again as often as the catalog.
    if (looked)
      for (const { runnerId } of await this.#options.computers(ownerId, ["macos"]))
        if (server.online(runnerId)) void server.reconcile(runnerId).catch(onError);
    if (failed) return retryWithBackoff;
    return new Date(waiting ? this.#clock.now() + waitMs : this.#nextCheck);
  }

  /** Once for the Home, or once for each computer it runs on. */
  async #installDefault(context: PublisherContext, release: CatalogRelease): Promise<boolean> {
    if (await this.held(release.id, release)) return true;
    const install = (deviceId?: PluginComputer["deviceId"]) =>
      this.install(
        context,
        release.id,
        release,
        `default:${release.id}:${deviceId ?? "home"}`,
        deviceId,
      );
    const had = async () =>
      (await this.#options.plugins.defaultPluginSettings())?.defaultPlugins[release.id];
    if (!release.platforms) {
      if ((await had()) !== undefined) return true;
      // The person may have it from before every Home got it.
      const installed = await this.#options.plugins.fromCatalog(context.owner);
      if (!installed.some(({ source }) => source.id === release.id)) await install();
      return true;
    }
    let firstFailure: { readonly error: unknown } | undefined;
    for (const computer of await this.#options.computers(context.owner, release.platforms))
      // Null once it was removed, maybe while the computer before this one got it.
      if (!computer.had.includes(release.id) && (await had()) !== null)
        try {
          await install(computer.deviceId);
        } catch (error) {
          firstFailure ??= { error };
        }
    if (firstFailure) throw firstFailure.error;
    return true;
  }

  /** Installs a release on the Home, or on one computer, and holds back one that does not build. */
  async install(
    context: PublisherContext,
    catalogId: string,
    release: CatalogRelease,
    idempotencyKey: string,
    deviceId?: PluginComputer["deviceId"],
  ) {
    const result = await this.#options.publisher.install(
      context,
      {
        type: "plugins.install",
        source: { kind: "catalog", catalogId },
        idempotencyKey,
        ...(deviceId ? { deviceId } : {}),
      },
      release,
    );
    if (result.status === "build-error") await this.broken(catalogId, release, result.error);
    else await this.hold(catalogId, undefined);
    return result;
  }

  /** Brings one plugin nobody changed to its newest release; false when it must wait. */
  async #updatePlugin(
    context: PublisherContext,
    pluginId: string,
    release: CatalogRelease,
  ): Promise<boolean> {
    const plugin = await this.#options.plugins.get(context.owner, pluginId);
    const source = plugin && installedUpstream(plugin);
    // Somebody changed it since the list was read, or it is the company's now.
    if (!source || source.origin !== "catalog" || source.company) return true;
    if (!behind(plugin.activeVersion, source, release)) return true;
    // On no computer now: it is brought up to date once one has it again.
    if (release.platforms && !plugin.installations.length) return true;
    if (await this.#options.working(pluginId)) return false;
    // A bad version is withdrawn by a higher build, so a lower one is an old app nobody asked for.
    if (release.platforms && appBuild(await release.document()) < appBuild(plugin.version)) {
      await this.hold(pluginId, { digest: release.digest, because: "older" });
      return true;
    }
    // Two copies of one plugin make the same step, each under a key of its own.
    const idempotencyKey = `update:${pluginId}:${source.installed.version}:${release.digest}`;
    await this.bring(context, pluginId, release, idempotencyKey);
    return true;
  }

  /** Updates one plugin and answers its new version, or holds back what keeps it at the one it has. */
  async bring(
    context: PublisherContext,
    pluginId: string,
    release: CatalogRelease,
    idempotencyKey: string,
  ): Promise<number | undefined> {
    const result = await this.#options.publisher.update(
      context,
      { type: "plugins.update", pluginId, idempotencyKey },
      release,
      true,
    );
    if ("version" in result) {
      await this.hold(pluginId, undefined);
      return result.version;
    }
    if (result.status === "build-error") await this.broken(pluginId, release, result.error);
    else await this.hold(pluginId, { digest: release.digest, because: "sign-in" });
    this.#options.changed(context.owner, pluginId);
    return undefined;
  }

  /** A document that does not build is not tried again; one that could not be now is. */
  async broken(id: string, release: CatalogRelease, error: Readonly<Record<string, unknown>>) {
    const message = installFailure(error);
    const from = release.company ? "company" : "catalog";
    const failure = new Error(`The ${from}'s "${release.id}" does not build: ${message}`);
    if (!judged(error)) throw failure;
    this.#options.onError(failure);
    await this.hold(id, {
      digest: release.digest,
      because: { host: this.#options.releaseVersion, message },
    });
  }

  async held(id: string, { digest }: CatalogRelease): Promise<boolean> {
    const held = (await this.holds())[id];
    return (
      held?.digest === digest &&
      (typeof held.because === "string" || held.because.host === this.#options.releaseVersion)
    );
  }

  /** What is held back, by plugin or catalog ID. */
  holds() {
    this.#kept ??= readFile(this.#file, "utf8").then(
      (text) => HeldSchema.parse(JSON.parse(text)),
      () => ({}),
    );
    return this.#kept;
  }

  hold(pluginId: string, hold: Hold | undefined): Promise<void> {
    return this.#holding.run(async () => {
      const { [pluginId]: earlier, ...held } = await this.holds();
      if (!earlier && !hold) return;
      const next = hold ? { ...held, [pluginId]: hold } : held;
      this.#kept = Promise.resolve(next);
      await securePrivateDirectory(this.#options.directory);
      await replacePrivateFileAtomically(this.#file, JSON.stringify(next));
    });
  }
}

/** Whether the catalog has another document than the one the Home installed, and nobody changed it. */
const behind = (
  activeVersion: number | null,
  { installed }: CatalogSource,
  { digest }: CatalogRelease,
) => activeVersion === installed.version && digest !== installed.digest;

/** The build of the Mac app a version or a document names; 0 for one without an app. */
function appBuild(from: object | null | undefined): number {
  const server = from && "server" in from ? (from.server as PluginServerDescriptor | null) : null;
  return server?.kind === "app" ? server.launch.build : 0;
}

export const isEngineUnavailable = (error: unknown) =>
  error instanceof OpensteerError && error.reason === "plugin-engine-unavailable";

/** Whether the engine judged the source itself, rather than failing to fetch a package or save. */
export function judged(error: Readonly<Record<string, unknown>>): boolean {
  if (error.stage === "retain") return false;
  return error.stage !== "dependencies" || error.location !== undefined;
}
