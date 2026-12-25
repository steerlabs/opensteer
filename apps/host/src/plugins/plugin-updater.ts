import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  companyAsSubject,
  companyGives,
  OpensteerError,
  refused,
  type CompanyPlugin,
  type UserId,
} from "@opensteer/core";
import {
  installedUpstream,
  isHomeWorkWaiting,
  ownPluginsRefused,
  pluginName,
  refusedPlugins,
  type CatalogSource,
  type Company,
  type CompanyInForce,
  type CompanyPluginRow,
  type InstalledSource,
  type PluginServerDescriptor,
  type PluginStore,
} from "@opensteer/database";
import type { PluginChange, PluginCommand, PluginUpdateState } from "@opensteer/protocol";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { systemClock, type Clock } from "@opensteer/shared/clock";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { z } from "zod";
import type { CompanyPluginReport } from "../company/company-state.js";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";
import {
  companyPluginAccounts,
  companyCatalogId,
  companyKeyOfCatalogId,
} from "./company-release.js";
import { installFailure, invalidPublication } from "./parts/sandbox-part.js";
import { catalogUnavailable, type CatalogRelease, type PluginCatalog } from "./plugin-catalog.js";
import type { PluginComputer } from "./plugin-computers.js";
import type { PluginPublisher, PublisherContext } from "./plugin-publisher.js";
import type { ServerPart } from "./parts/server-part.js";
import { withoutPaths } from "./without-paths.js";

type Install = Extract<PluginCommand, { type: "plugins.install" }>;
type Update = Extract<PluginCommand, { type: "plugins.update" }>;

/** How often a Home asks the catalog whether anything changed, give or take a quarter. */
const checkEveryMs = 6 * 60 * 60_000;
/** Until a plugin that was busy is looked at again. */
const waitMs = 15 * 60_000;
/** How long what may not run any more waits for the engine to take in why. */
const engineAnswerMs = 5_000;

/**
 * A release this Home does not try again by itself, by plugin, or by catalog ID until it is one; and
 * under `accounts:<plugin>`, what the company gave it to sign in with that it does not take.
 */
const HeldSchema = z.record(
  z.string(),
  z.object({
    digest: z.string(),
    /**
     * `sign-in`: an account would need linking again. `older`: the app in it is an older one than
     * is here, so nothing failed. Otherwise the Host that could not build it.
     */
    because: z.union([
      z.enum(["sign-in", "older"]),
      z.object({ host: z.string(), message: z.string().optional() }),
    ]),
  }),
);

/** An installed plugin as an update reads it. */
type Installed = Pick<CompanyPluginRow, "id" | "activeVersion"> & {
  readonly source: Pick<InstalledSource, "installed">;
};
/** One of the company's as it is set up: the release's version of it that is here. */
interface SetUp extends Pick<InstalledSource, "provided"> {
  readonly id: string;
  readonly name?: string;
  readonly version: number;
}
/** Does one plugin's part of a pass, and answers what kept it from ending, if anything did. */
type Attempt = (id: string, work: () => Promise<boolean>) => Promise<unknown>;
/** One of the company's plugins in its state, with the `id` of the plugin it is here, if it is. */
type GivenPlugin = CompanyPluginReport & { readonly id?: string };
/** What became of a plugin the company gives, beside what its rules already say of it. */
type Outcome =
  | Pick<GivenPlugin, "state" | "id">
  | (Pick<GivenPlugin, "state" | "id"> & {
      readonly problem: string;
      readonly code: Exclude<CompanyPluginReport["code"], "plugin-invalid" | undefined>;
    })
  /** Something is wrong in the company's own plugin: what, is for its IT alone. */
  | (Pick<GivenPlugin, "state" | "id"> & { readonly detail: string });
/** One pass over what the company gives: from what, for whom, and beside what of the person's. */
interface CompanyPass {
  readonly options: CompanyUpdates;
  readonly current: CompanyInForce;
  readonly context: PublisherContext & { readonly company: true };
  readonly fromCatalog: Awaited<ReturnType<PluginStore["fromCatalog"]>>;
}

interface CatalogPlugin {
  readonly id: string;
  readonly version: number;
  readonly upstream: InstalledSource | null;
}
export interface CatalogStanding {
  readonly update: PluginUpdateState;
  readonly iconRef: string | null;
}

/** What the updater needs to give a Home its company's plugins. */
export interface CompanyUpdates {
  readonly company: Pick<Company, "current" | "policy">;
  /** Ends what a plugin has open now: its pages, and the calls and questions it is in. */
  readonly ended: (owner: UserId, pluginId: string) => Promise<void>;
  /** Resolves once the engine knows what is in force now. */
  readonly engineChanged: () => Promise<void>;
  /** Whether an address of its rules is outright one of this computer, where nothing it gave goes. */
  readonly leadsHere: (url: string) => boolean;
  /** Tells apart what a plugin was last set up with, without keeping a secret or its plain hash. */
  readonly digest: (value: string) => string;
  /** Makes the accounts the company gives a plugin exactly these (`PluginService`). */
  readonly provideAccounts: (
    pluginId: string,
    accounts: Record<string, Record<string, string>>,
  ) => Promise<{ readonly problem?: string | undefined }>;
  readonly report: (applied: CompanyInForce, plugins: readonly GivenPlugin[]) => void;
}

export interface PluginUpdaterOptions {
  readonly catalog: Pick<PluginCatalog, "company" | "defaults" | "newest" | "refresh" | "release">;
  readonly plugins: Pick<
    PluginStore,
    | "database"
    | "defaultPluginSettings"
    | "followCompany"
    | "fromCatalog"
    | "get"
    | "ofCompany"
    | "rename"
    | "setProvided"
  >;
  readonly publisher: Pick<PluginPublisher, "install" | "remove" | "update">;
  /** The second source of plugins; without a company in force it is never asked a thing. */
  readonly company?: CompanyUpdates;
  /** Has each connected computer look again at the versions it has not taken. */
  readonly server: Pick<ServerPart, "online" | "reconcile" | "reconcileAll">;
  readonly computers: (owner: UserId, platforms: readonly string[]) => Promise<PluginComputer[]>;
  /** Whether work of this plugin is open: it keeps the version it runs. */
  readonly working: (pluginId: string) => Promise<boolean>;
  /** Runs one change of a plugin at a time, the person's and the agents' included. */
  readonly serialize: <T>(pluginId: string, work: () => Promise<T>) => Promise<T>;
  readonly changed: (owner: UserId, change: PluginChange) => void;
  /** Where it remembers what it holds back, private to this Home. */
  readonly directory: string;
  readonly releaseVersion: string;
  readonly clock?: Clock;
  readonly onError: (error: unknown) => void;
}

/**
 * Installs the plugins every Home gets and keeps each plugin from the catalog at its newest
 * release, one at a time, through the publisher. A company's rules are its second source: what they
 * give is installed, updated and set up the same way, and removed when they give it no more. A
 * version somebody made or went back to stays until the person takes the update, and one that needs
 * an account linked again keeps working at the version it has. With nothing new it asks the catalog
 * one question and starts nothing.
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
  /** What of the company the plugins here follow, and why each it keeps from running is. */
  #followed: CompanyInForce | null = null;
  #refused: ReadonlyMap<string, string> = new Map();
  #following: Promise<void> = Promise.resolve();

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

  /** The company changed: what may not run any more stops now, whatever is being installed. */
  companyChanged(): void {
    void this.#follow();
    // The rules may name what the catalog has only now.
    this.check();
  }

  /**
   * What a change of the company means for the plugins that are here, once: whose each is now, and
   * the end of what is open of those that may run nothing. Whoever starts anything of a plugin
   * refuses these already (`companyPluginStanding`), and what the person chose is not touched, so
   * all of it is as it was when the rules allow it again. Nothing at all without a company.
   */
  #follow(): Promise<void> {
    const { company, plugins, server, changed, onError } = this.#options;
    const follow = async () => {
      const current = company?.company.current ?? null;
      if (!company || current === this.#followed) return;
      const owner = (await plugins.defaultPluginSettings())?.ownerId;
      if (!owner) return;
      // It knows before any plugin changes hands: one that is being built by then is refused there.
      // What may not run ends also while it does not answer, and the next pass tells it again.
      const knows = await withTimeout(company.engineChanged(), engineAnswerMs, {
        timeoutError: () => new Error("The plugin engine did not take in the company's change"),
      }).then(
        () => true,
        (error: unknown) => (onError(error), false),
      );
      if (knows) await plugins.followCompany(owner);
      const before = this.#refused;
      const refused = await refusedPlugins(plugins.database, owner);
      const differ = [...new Set([...before.keys(), ...refused.keys()])].filter(
        (id) => refused.get(id) !== before.get(id),
      );
      if (knows) this.#followed = current;
      this.#refused = refused;
      const ended = differ.filter((id) => refused.has(id)).map((id) => company.ended(owner, id));
      await Promise.all(ended.map((work) => work.catch(onError)));
      if (!differ.length) return;
      await server.reconcileAll().catch(onError);
      changed(owner, { pluginIds: differ, viewPluginIds: differ });
    };
    return (this.#following = this.#following.then(follow).catch(onError));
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
    const company = this.#options.company?.company.current;
    const [newest, held, given] = await Promise.all([
      this.#options.catalog.newest(),
      this.#holds(),
      company?.rules ? this.#options.catalog.company() : undefined,
    ]);
    return ({ id, version, upstream }: CatalogPlugin): CatalogStanding | undefined => {
      const key = upstream?.origin === "company" ? upstream.id : upstream?.company?.key;
      const entry = key ? company?.rules?.plugins.get(key) : undefined;
      const listed = key && entry && given?.(key, entry);
      const release =
        typeof listed === "object"
          ? listed
          : upstream?.origin === "catalog"
            ? newest(upstream.id)
            : undefined;
      if (!upstream || !release) return undefined;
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

  /** What the person or an agent installs. */
  async install(context: PublisherContext, command: Install) {
    const { catalog, publisher } = this.#options;
    const { source } = command;
    const id = source.kind === "catalog" ? source.catalogId : "";
    const release = companyKeyOfCatalogId(id) === null ? undefined : await catalog.release(id);
    const result = await publisher.install(context, command, release);
    if (result.status !== "build-error") {
      // The next pass says that it is here, and whose it is.
      if (release?.company) this.wake();
      return result;
    }
    return { status: result.status, message: await this.#unbuilt(id, release, result.error) };
  }

  /** What whoever asked reads of one that does not build. The company's own is for its IT to see. */
  async #unbuilt(
    id: string,
    release: CatalogRelease | undefined,
    error: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    if (!release?.company) return installFailure(error);
    if (!judged(error)) return "The plugin did not build.";
    await this.#broken(id, release, error);
    this.wake();
    return problemForIT(release.name);
  }

  /** The person's or an agent's own update: over an edited version, or one held for a sign-in. */
  async update(context: PublisherContext, command: Update): Promise<{ version: number }> {
    const { pluginId } = command;
    const given = await this.#updateGiven(context, command);
    if (given) return given;
    const plugin = (await this.#options.plugins.fromCatalog(context.owner)).find(
      ({ id }) => id === pluginId,
    );
    if (!plugin) throw invalidPublication("The catalog does not update this plugin.");
    const { catalog } = this.#options;
    // The site's word on what is newest, or for a plugin this Host carries itself, the Host's.
    const read = await catalog.refresh().catch((error: unknown) => catalogUnavailable(error));
    const release = (await catalog.newest())(plugin.source.id);
    if (!release) throw read ?? invalidPublication("The catalog no longer lists this plugin.");
    return this.#take(context, command, plugin, release);
  }

  /** A plugin of the company's, which is only ever brought to what the company gives. */
  async #updateGiven(context: PublisherContext, command: Update) {
    const current = this.#options.company?.company.current;
    if (!current) return undefined;
    const row = (await this.#options.plugins.ofCompany(context.owner)).find(
      ({ id }) => id === command.pluginId,
    );
    const entry = row && current.rules?.plugins.get(row.key);
    if (!entry) return undefined;
    const release = (await this.#options.catalog.company())(row.key, entry);
    if (typeof release !== "object") throw catalogUnavailable();
    const company = { ...context, company: true } as const;
    return this.#take(company, command, row, release);
  }

  async #take(
    context: PublisherContext,
    command: Update,
    { id: pluginId, activeVersion, source: { installed } }: Installed,
    release: CatalogRelease,
  ): Promise<{ version: number }> {
    if (release.digest === installed.digest && installed.version === activeVersion)
      return { version: installed.version };
    const result = await this.#options.publisher.update(context, command, release, false);
    if (!("version" in result))
      throw result.status === "build-error"
        ? invalidPublication(await this.#unbuilt(pluginId, release, result.error))
        : refused("conflict", "The update needs an account linked again.");
    await this.#hold(pluginId, undefined);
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
      if (this.#closing.signal.aborted) return undefined;
      try {
        if (!(await work())) waiting = true;
        return undefined;
      } catch (error) {
        // Work held by a lease or a move is woken by the main computer.
        if (isHomeWorkWaiting(error)) return undefined;
        failed = true;
        if (!isEngineUnavailable(error))
          onError(new Error(`Could not bring the plugin "${id}" up to date`, { cause: error }));
        return error;
      }
    };
    const company = this.#options.company;
    await this.#follow();
    const current = company?.company.current;
    if (this.#followed !== (current ?? null)) return retryWithBackoff;
    // Its folder may be right again in a minute, or the person joins, and either wakes this. Until
    // then nothing is installed: which of the plugins every Home gets are the company's here may not
    // be known, and a Home that answers nobody only gives back.
    const stopped =
      current !== undefined && current !== null && (current.suspended || current.closed);
    // The person's own are left as they are where only the company's may be here.
    const own = !stopped && (!company || ownPluginsRefused(company.company) === null);
    const given = new Set(
      [...(current?.rules?.plugins.values() ?? [])].flatMap(({ from }) =>
        from.kind === "catalog" ? [from.id] : [],
      ),
    );
    // The Home and a computer that joined have these without the catalog, so first.
    for (const release of own ? catalog.defaults() : [])
      if (settings.defaultPlugins[release.id] !== null && !given.has(release.id))
        await attempt(release.id, () => this.#installDefault(ownerId, release));
    const fromCompany = async () => {
      if (company && current) await this.#followCompany(company, current, ownerId, attempt);
    };
    // The company's own need nothing of the catalog. They wait for it only with one of ours among
    // them, which may be new there.
    if (!given.size) await fromCompany();
    let looked = false;
    if (!stopped && this.#clock.now() >= this.#nextCheck)
      try {
        await catalog.refresh();
        looked = true;
        this.#nextCheck = this.#clock.now() + Math.round(checkEveryMs * (0.75 + Math.random() / 2));
      } catch (error) {
        onError(error);
        failed = true;
      }
    if (given.size) await fromCompany();
    if (stopped) return failed ? retryWithBackoff : null;
    const newest = await catalog.newest();
    const installed = own ? await plugins.fromCatalog(ownerId) : [];
    const releases = new Map(installed.map(({ source }) => [source.id, newest(source.id)]));
    const context = { owner: ownerId, signal: this.#closing.signal };
    for (const { id, activeVersion, source } of installed) {
      const release = source.company ? undefined : releases.get(source.id);
      if (release && behind(activeVersion, source, release) && !(await this.#held(id, release)))
        await attempt(
          id,
          async () =>
            (await this.#options.serialize(id, () => this.#bring(context, id, release))) !== false,
        );
    }
    // A Mac that refused a version, or could not take it, is asked again as often as the catalog.
    if (looked)
      for (const { runnerId } of await this.#options.computers(ownerId, ["macos"]))
        if (server.online(runnerId)) void server.reconcile(runnerId).catch(onError);
    if (failed) return retryWithBackoff;
    return new Date(waiting ? this.#clock.now() + waitMs : this.#nextCheck);
  }

  /**
   * One pass over what the company gives: what it gives no more goes, what it requires is installed,
   * and each is brought to its release and set up. Each one alone, so that a plugin that cannot be
   * is only its own problem. Newer rules end the pass: the next one has already been asked for.
   * While the company is suspended all of it stays exactly as it is, and only stops.
   */
  async #followCompany(
    options: CompanyUpdates,
    current: CompanyInForce,
    owner: UserId,
    attempt: Attempt,
  ): Promise<void> {
    const { catalog, plugins, serialize } = this.#options;
    const given = current.rules?.plugins ?? new Map<string, CompanyPlugin>();
    const here = new Map<string, CompanyPluginRow>();
    for (const row of await plugins.ofCompany(owner)) {
      const entry = given.get(row.key);
      if (current.suspended || (entry && companyGives(entry, row.source))) here.set(row.key, row);
      else
        await attempt(row.key, () => serialize(row.id, () => this.#takeBack(options, owner, row)));
    }
    const releaseOf = await catalog.company();
    const pass: CompanyPass = {
      options,
      current,
      context: { owner, signal: this.#closing.signal, company: true },
      fromCatalog: given.size ? await plugins.fromCatalog(owner) : [],
    };
    const report: GivenPlugin[] = [];
    for (const [key, entry] of given) {
      // One plugin a turn: its files may have to be hashed.
      await nextTurn();
      if (options.company.current !== current || this.#closing.signal.aborted) return;
      const row = here.get(key);
      const release = releaseOf(key, entry);
      const name = entry.name ?? row?.name ?? (typeof release === "object" ? release.name : key);
      let outcome: Outcome | undefined;
      const error = await attempt(key, async () => {
        const [done, reached] = await this.#give(pass, key, entry, release, row);
        outcome = reached;
        return done;
      });
      report.push({
        key,
        name,
        required: entry.required,
        ...(row ? { id: row.id } : {}),
        ...told(name, outcome ?? failedOutcome(error, entry, row !== undefined)),
      });
    }
    options.report(current, report);
  }

  /** One plugin of the company's; the first answer is false while it waits for open work to end. */
  async #give(
    pass: CompanyPass,
    key: string,
    entry: CompanyPlugin,
    release: CatalogRelease | "unknown" | "unlisted",
    row: CompanyPluginRow | undefined,
  ): Promise<readonly [boolean, Outcome]> {
    const { computers, plugins, serialize } = this.#options;
    const { context } = pass;
    if (pass.current.suspended)
      return [true, { state: row || entry.required ? "waiting" : "offered" }];
    // The connection refuses it too, also behind a name. Here its IT hears why, and nothing changes.
    const { from, privateOrigins } = entry;
    const here = [...(from.kind === "mcp" ? [from.url] : []), ...privateOrigins].find(
      pass.options.leadsHere,
    );
    if (here !== undefined)
      return [
        true,
        {
          state: row ? "installed" : "error",
          detail: `A company's plugin never goes to the person's own computer, and this one names ${here.slice(0, 300)}.`,
        },
      ];
    const listed = from.kind === "catalog" ? from.id : undefined;
    let plugin: SetUp | undefined = row && {
      ...row,
      version: row.source.installed.version,
      provided: row.source.provided,
    };
    let done = true;
    let problem: Outcome | undefined;
    if (from.kind === "later")
      problem = trouble(
        row ? "installed" : "error",
        "opensteer-outdated",
        `${entry.name ?? row?.name ?? key} needs a newer Opensteer on this computer.`,
      );
    else if (release === "unlisted")
      problem = trouble(
        row ? "installed" : "error",
        "plugin-not-in-catalog",
        `Opensteer's catalog has no plugin called “${listed}”.`,
      );
    else if (release === "unknown") {
      // A list nobody could read says nothing against what is here.
      if (!row) problem = unreachable("plugin-catalog-unavailable");
    } else {
      // One the person changed becomes the company's with the company's version of it.
      const here =
        row ?? pass.fromCatalog.find(({ source }) => source.id === listed && !source.company);
      const catalogId = companyCatalogId(key);
      // One that is only offered says so too once the person tried it and it did not build.
      if (!here && !entry.required && !(await this.#held(catalogId, release)))
        return [true, { state: "offered" }];
      const installed = here?.source.installed;
      if (
        here &&
        (installed?.version !== here.activeVersion || installed.digest !== release.digest) &&
        !(await this.#held(here.id, release))
      ) {
        const version = await serialize(here.id, () => this.#bring(context, here.id, release));
        done = version !== false;
        if (typeof version === "number") plugin = { id: here.id, ...plugin, version };
      }
      // On the Home, or on every computer it runs on, also one that joined since.
      const { platforms } = release;
      const on = entry.required && platforms ? await computers(context.owner, platforms) : null;
      const placed =
        (on && plugin && (await plugins.get(context.owner, plugin.id))?.installations) || [];
      const without = on
        ? on.filter(({ deviceId }) => !placed.some((at) => at.deviceId === deviceId))
        : [undefined];
      if ((on ? !here || plugin : !here) && !(await this.#held(catalogId, release)))
        for (const computer of without) {
          const deviceId = computer?.deviceId;
          const added = await this.#install(context, catalogId, release, newKey(), deviceId);
          if (added.status === "installed")
            plugin ??= {
              id: added.pluginId,
              name: pluginName(release.name),
              version: added.version,
            };
        }
      if (on && !on.length && !placed.length)
        problem = trouble(
          "waiting",
          "plugin-needs-computer",
          `It runs on ${computerWith(platforms!)}, and none is connected to this Opensteer yet.`,
        );
      const held = (await this.#holds())[here?.id ?? catalogId];
      if (held?.digest === release.digest && typeof held.because === "object")
        problem = {
          state: plugin ? "installed" : "error",
          detail: held.because.message ?? "The plugin did not build.",
        };
    }
    if (!plugin) return [done, problem ?? { state: "waiting" }];
    const unset = await this.#setUp(pass, entry, plugin);
    return [done, { id: plugin.id, ...(problem ?? unset ?? { state: "installed" }) }];
  }

  /**
   * The company's name for a plugin, its accounts and its private origins, in place: no version of
   * it changes, and with nothing new the engine is not asked.
   */
  async #setUp(
    { options, current, context: { owner } }: CompanyPass,
    entry: CompanyPlugin,
    { id, name, version, provided }: SetUp,
  ): Promise<Outcome | undefined> {
    const { plugins } = this.#options;
    if (entry.name && name !== pluginName(entry.name))
      await plugins.rename(owner, id, entry.name, undefined, true);
    const { accounts, missing } = companyPluginAccounts(entry, current.secrets);
    const wanted =
      Object.keys(entry.accounts).length || entry.privateOrigins.length
        ? options.digest(JSON.stringify([version, accounts, entry.privateOrigins]))
        : null;
    const hold = `accounts:${id}`;
    if ((provided ?? null) !== wanted) {
      // From now on it holds something of the company's, whatever becomes of this try.
      if (!provided) await plugins.setProvided(owner, id, "pending");
      // Its first look at its server may already need to get there.
      if (entry.privateOrigins.length) await options.engineChanged();
      const { problem } = await options.provideAccounts(id, accounts);
      await this.#hold(
        hold,
        problem && wanted
          ? { digest: wanted, because: { host: this.#options.releaseVersion, message: problem } }
          : undefined,
      );
      await plugins.setProvided(owner, id, wanted);
    }
    if (missing.length)
      return trouble(
        "waiting",
        "plugin-secret-missing",
        `${companyAsSubject(options.company.policy)} hasn't sent the ${missing.length > 1 ? "secrets" : "secret"} it signs in with: ${missing.join(", ")}.`,
      );
    const held = wanted && (await this.#holds())[hold];
    return held && held.digest === wanted && typeof held.because === "object"
      ? {
          state: "error",
          detail: `It asks for no account “${held.because.message}” with these fields.`,
        }
      : undefined;
  }

  /** What the company gives no more: gone with all it has, or, without the company's, theirs again. */
  async #takeBack(
    options: CompanyUpdates,
    owner: UserId,
    { id, key, source }: CompanyPluginRow,
  ): Promise<boolean> {
    if (source.origin === "catalog" && source.company?.own) {
      if (!source.provided) return true;
      await options.provideAccounts(id, {});
      await this.#options.plugins.setProvided(owner, id, null);
      // Now it is theirs, and may run again.
      this.#followed = null;
      await this.#follow();
    } else
      await this.#options.publisher.remove(
        { owner, signal: this.#closing.signal, company: true },
        { type: "plugins.remove", pluginId: id, idempotencyKey: newKey() },
      );
    for (const hold of [id, `accounts:${id}`, companyCatalogId(key)])
      await this.#hold(hold, undefined);
    // It waits until the engine knows whose it is.
    return this.#followed !== null;
  }

  /** Installs a release on the Home, or on one computer. */
  async #install(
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
    if (result.status === "build-error") await this.#broken(catalogId, release, result.error);
    else await this.#hold(catalogId, undefined);
    return result;
  }

  /** Once for the Home, or once for each computer it runs on. */
  async #installDefault(owner: UserId, release: CatalogRelease): Promise<boolean> {
    if (await this.#held(release.id, release)) return true;
    const context = { owner, signal: this.#closing.signal };
    const install = (deviceId?: PluginComputer["deviceId"]) =>
      this.#install(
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
      const installed = await this.#options.plugins.fromCatalog(owner);
      if (!installed.some(({ source }) => source.id === release.id)) await install();
      return true;
    }
    for (const computer of await this.#options.computers(owner, release.platforms))
      // Null once it was removed, maybe while the computer before this one got it.
      if (!computer.had.includes(release.id) && (await had()) !== null)
        await install(computer.deviceId);
    return true;
  }

  /**
   * One plugin to a release it has not, once its open work has ended. Answers its new version, true
   * if it stays at the one it has, or false when it must wait.
   */
  async #bring(
    context: PublisherContext,
    pluginId: string,
    release: CatalogRelease,
  ): Promise<boolean | number> {
    const { owner } = context;
    const { plugins, publisher } = this.#options;
    const plugin = await plugins.get(owner, pluginId);
    const source = plugin && installedUpstream(plugin);
    if (!source) return true;
    // Somebody changed it since the list was read, or it is the company's now, which brings its
    // own over a changed one.
    if (
      !release.company &&
      (source.origin === "company" ||
        source.company ||
        !behind(plugin.activeVersion, source, release))
    )
      return true;
    // On no computer now: it is brought up to date once one has it again.
    if (release.platforms && !plugin.installations.length) return true;
    if (await this.#options.working(pluginId)) return false;
    // A bad version is withdrawn by a higher build, so a lower one is an old app nobody asked for.
    if (
      release.platforms &&
      !release.company &&
      appBuild(await release.document()) < appBuild(plugin.version)
    ) {
      await this.#hold(pluginId, { digest: release.digest, because: "older" });
      return true;
    }
    const result = await publisher.update(
      context,
      {
        type: "plugins.update",
        pluginId,
        // Two copies of one plugin make the same step, each under a key of its own.
        idempotencyKey: release.company
          ? newKey()
          : `update:${pluginId}:${source.installed.version}:${release.digest}`,
      },
      release,
      true,
    );
    if ("version" in result) {
      await this.#hold(pluginId, undefined);
      return result.version;
    }
    if (result.status === "build-error") await this.#broken(pluginId, release, result.error);
    else await this.#hold(pluginId, { digest: release.digest, because: "sign-in" });
    this.#options.changed(owner, { pluginIds: [pluginId] });
    return true;
  }

  /** A document that does not build is not tried again; one that could not be now is. */
  async #broken(id: string, release: CatalogRelease, error: Readonly<Record<string, unknown>>) {
    const message = installFailure(error);
    const failure = new Error(
      `The ${release.company ? "company" : "catalog"}'s "${release.id}" does not build: ${message}`,
    );
    if (!judged(error)) throw failure;
    this.#options.onError(failure);
    const { releaseVersion: host } = this.#options;
    await this.#hold(id, {
      digest: release.digest,
      // Only what the company gives says why it does not build, to whoever can put it right.
      because: release.company ? { host, message: withoutPaths(message) } : { host },
    });
  }

  async #held(id: string, { digest }: { readonly digest: string }): Promise<boolean> {
    const held = (await this.#holds())[id];
    return (
      held?.digest === digest &&
      (typeof held.because === "string" || held.because.host === this.#options.releaseVersion)
    );
  }

  #holds() {
    this.#kept ??= readFile(this.#file, "utf8").then(
      (text) => HeldSchema.parse(JSON.parse(text)),
      () => ({}),
    );
    return this.#kept;
  }

  #hold(pluginId: string, hold: z.infer<typeof HeldSchema>[string] | undefined) {
    return this.#holding.run(async () => {
      const { [pluginId]: earlier, ...held } = await this.#holds();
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

const trouble = (
  state: GivenPlugin["state"],
  code: Exclude<GivenPlugin["code"], "plugin-invalid" | undefined>,
  problem: string,
): Outcome => ({ state, code, problem });
const unreachable = (code: "plugin-catalog-unavailable" | "plugin-unreachable") =>
  trouble(
    "waiting",
    code,
    `Opensteer can't reach its ${code === "plugin-unreachable" ? "server" : "plugin catalog"} right now. It tries again by itself.`,
  );

/** What the state says of a plugin whose turn did not end; it is tried again by itself. */
function failedOutcome(error: unknown, { from }: CompanyPlugin, here: boolean): Outcome {
  if (here) return { state: "installed" };
  if (!(error instanceof OpensteerError)) return { state: "waiting" };
  const { reason } = error;
  if (reason === "plugin-catalog-unavailable" || reason === "plugin-unreachable")
    return unreachable(reason);
  // An MCP server that could not be added says why.
  return from.kind !== "mcp" || isEngineUnavailable(error)
    ? { state: "waiting" }
    : { state: "waiting", detail: withoutPaths(error.message) };
}

/** What the person reads of a mistake in the company's own plugin; its IT hears which. */
const problemForIT = (name: string) => `${name} has a problem. Your company's IT can see it.`;
const told = (name: string, outcome: Outcome) =>
  "detail" in outcome
    ? { ...outcome, code: "plugin-invalid" as const, problem: problemForIT(name) }
    : outcome;

/** For a command of the company's: a key is kept for good, and what is given may go and come back. */
const newKey = () => `company:${randomUUID()}`;

/** A computer with one of these systems, as a sentence names it. */
function computerWith(platforms: readonly string[]): string {
  if (platforms.join() === "macos") return "a Mac";
  const names: Record<string, string> = { macos: "macOS", windows: "Windows", linux: "Linux" };
  return `a computer with ${platforms.map((platform) => names[platform] ?? platform).join(" or ")}`;
}

/** The build of the Mac app a version or a document names; 0 for one without an app. */
function appBuild(from: object | null | undefined): number {
  const server = from && "server" in from ? (from.server as PluginServerDescriptor | null) : null;
  return server?.kind === "app" ? server.launch.build : 0;
}

const isEngineUnavailable = (error: unknown) =>
  error instanceof OpensteerError && error.reason === "plugin-engine-unavailable";

/** Whether the engine judged the source itself, rather than failing to fetch a package or save. */
function judged(error: Readonly<Record<string, unknown>>): boolean {
  if (error.stage === "retain") return false;
  return error.stage !== "dependencies" || error.location !== undefined;
}
