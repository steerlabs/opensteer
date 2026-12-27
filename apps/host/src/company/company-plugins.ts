import { randomUUID } from "node:crypto";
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
  isHomeWorkWaiting,
  ownPluginsRefused,
  pluginName,
  refusedPlugins,
  type Company,
  type CompanyInForce,
  type CompanyPluginRow,
  type InstalledSource,
  type PluginStore,
} from "@opensteer/database";
import type { PluginChange, PluginCommand } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  companyCatalogId,
  companyKeyOfCatalogId,
  companyPluginAccounts,
} from "../plugins/company-release.js";
import { invalidPublication } from "../plugins/parts/sandbox-part.js";
import type { ServerPart } from "../plugins/parts/server-part.js";
import {
  catalogUnavailable,
  type CatalogRelease,
  type PluginCatalog,
} from "../plugins/plugin-catalog.js";
import type { PluginPublisher, PublisherContext } from "../plugins/plugin-publisher.js";
import {
  isEngineUnavailable,
  judged,
  type Attempt,
  type PluginUpdater,
  type PluginUpdaterOptions,
} from "../plugins/plugin-updater.js";
import { withoutPaths } from "../plugins/without-paths.js";
import type { CompanyPluginReport } from "./company-state.js";

type Install = Extract<PluginCommand, { type: "plugins.install" }>;
type Update = Extract<PluginCommand, { type: "plugins.update" }>;

/** How long what may not run any more waits for the engine to take in why. */
const engineAnswerMs = 5_000;

/** What the company says of one pass over the plugins here. */
export interface CompanyTurn {
  /** Whether the person's own are installed and updated. */
  readonly own: boolean;
  /** Nothing is brought here now, so the catalog is not asked either. */
  readonly stopped: boolean;
  /** The plugins of the catalog that the company gives, by the catalog's IDs. */
  readonly given: ReadonlySet<string>;
  /** Brings what it gives, and takes back the rest of its own. */
  readonly bring: (attempt: Attempt) => Promise<void>;
}

/** One of the company's as it is set up: the release's version of it that is here. */
interface SetUp extends Pick<InstalledSource, "provided"> {
  readonly id: string;
  readonly name?: string;
  readonly version: number;
}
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
interface Pass {
  readonly current: CompanyInForce;
  readonly context: PublisherContext & { readonly company: true };
  readonly fromCatalog: Awaited<ReturnType<PluginStore["fromCatalog"]>>;
}

export interface CompanyPluginsOptions extends Pick<
  PluginUpdaterOptions,
  "computers" | "onError" | "serialize" | "working"
> {
  readonly company: Pick<Company, "current" | "policy">;
  /** Installs, updates and holds back what this brings, in whose passes it does. */
  readonly updater: Pick<
    PluginUpdater,
    "bring" | "broken" | "check" | "held" | "hold" | "holds" | "install" | "wake"
  >;
  readonly catalog: Pick<PluginCatalog, "company" | "release">;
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
  readonly server: Pick<ServerPart, "reconcileAll">;
  readonly changed: (owner: UserId, change: PluginChange) => void;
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

/**
 * Keeps the company's plugins on this Home as the rules in force say, in the updater's passes and
 * through its one installer: what they require is installed, each is brought to the release they
 * give and set up in place, and what they give no more goes, or is the person's again. What they do
 * not allow ends at once, whatever is being installed. Without a company it reads nothing.
 */
export class CompanyPlugins {
  readonly #options: CompanyPluginsOptions;
  /** What the plugins here follow; undefined while the engine must be told once more. */
  #followed: CompanyInForce | null | undefined = null;
  /** Why each plugin the company keeps from running is, as it was last told. */
  #refused: ReadonlyMap<string, string> = new Map();
  #following: Promise<unknown> = Promise.resolve();

  constructor(options: CompanyPluginsOptions) {
    this.#options = options;
  }

  /** The company changed: what may not run any more stops now, whatever is being installed. */
  changed(): void {
    void this.#follow();
    // The rules may name what the catalog has only now.
    this.#options.updater.check();
  }

  /** Something the company gives may be here now, or here no more. Nothing without a company. */
  wake(): void {
    if (this.#options.company.current) this.#options.updater.wake();
  }

  /**
   * What the person or an agent installs, if it is the company's; undefined for any other. One of
   * the company's own that does not build is for its IT to see.
   */
  async install(context: PublisherContext, command: Install) {
    const { catalog, publisher } = this.#options;
    const id = command.source.kind === "catalog" ? command.source.catalogId : "";
    if (companyKeyOfCatalogId(id) === null) return undefined;
    const release = await catalog.release(id);
    const result = await publisher.install(context, command, release);
    if (result.status === "build-error")
      return { status: result.status, message: await this.#unbuilt(id, release, result.error) };
    // The next pass says that it is here, and whose it is.
    this.wake();
    return result;
  }

  /**
   * The person's or an agent's own update of one the company gives, which is only ever brought to
   * what the company gives; undefined for any other.
   */
  async update(
    context: PublisherContext,
    command: Update,
  ): Promise<{ version: number } | undefined> {
    const { catalog, company, plugins, publisher, updater } = this.#options;
    const { current } = company;
    if (!current) return undefined;
    const row = (await plugins.ofCompany(context.owner)).find(({ id }) => id === command.pluginId);
    const entry = row && current.rules?.plugins.get(row.key);
    if (!entry) return undefined;
    const release = (await catalog.company())(row.key, entry);
    if (typeof release !== "object") throw catalogUnavailable();
    const { installed } = row.source;
    if (release.digest === installed.digest && installed.version === row.activeVersion)
      return { version: installed.version };
    const result = await publisher.update({ ...context, company: true }, command, release, false);
    if (!("version" in result))
      throw result.status === "build-error"
        ? invalidPublication(await this.#unbuilt(row.id, release, result.error))
        : refused("conflict", "The update needs an account linked again.");
    await updater.hold(row.id, undefined);
    return result;
  }

  /** What whoever asked reads of one that does not build. */
  async #unbuilt(
    id: string,
    release: CatalogRelease,
    error: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    if (!judged(error)) return "The plugin did not build.";
    await this.#options.updater.broken(id, release, error);
    this.wake();
    return problemForIT(release.name);
  }

  /**
   * What the company in force leaves of a pass, once the engine knows of it; null until then, for
   * nothing is brought here before.
   */
  async begin({ owner, signal }: PublisherContext): Promise<CompanyTurn | null> {
    const { company } = this.#options;
    await this.#follow();
    const { current } = company;
    if (this.#followed !== current) return null;
    // Its folder may be right again in a minute, or the person joins, and either wakes this. Until
    // then nothing is installed: which of the plugins every Home gets are the company's here may not
    // be known, and a Home that answers nobody only gives back.
    const stopped = current !== null && (current.suspended || current.closed);
    const given = [...((!stopped && current?.rules?.plugins.values()) || [])];
    return {
      // The person's own are left as they are where only the company's may be here.
      own: !stopped && ownPluginsRefused(company) === null,
      stopped,
      given: new Set(given.flatMap(({ from }) => (from.kind === "catalog" ? [from.id] : []))),
      bring: async (attempt) => {
        if (!current) return;
        await this.#bring(
          current,
          { owner, ...(signal ? { signal } : {}), company: true },
          attempt,
        );
      },
    };
  }

  /**
   * What a change of the company means for the plugins that are here, once: whose each is now, and
   * the end of what is open of those that may run nothing. Whoever starts anything of a plugin
   * refuses these already (`companyPluginStanding`), and what the person chose is not touched, so
   * all of it is as it was when the rules allow it again. Nothing at all without a company.
   */
  #follow(): Promise<unknown> {
    const { company, plugins, server, changed, ended, engineChanged, onError } = this.#options;
    const follow = async () => {
      const { current } = company;
      if (current === this.#followed) return;
      const owner = (await plugins.defaultPluginSettings())?.ownerId;
      if (!owner) return;
      // It knows before any plugin changes hands: one that is being built by then is refused there.
      // What may not run ends also while it does not answer, and the next pass tells it again.
      const knows = await withTimeout(engineChanged(), engineAnswerMs, {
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
      const ending = differ.filter((id) => refused.has(id)).map((id) => ended(owner, id));
      await Promise.all(ending.map((work) => work.catch(onError)));
      if (!differ.length) return;
      await server.reconcileAll().catch(onError);
      changed(owner, { pluginIds: differ, viewPluginIds: differ });
    };
    return (this.#following = this.#following.then(follow).catch((error: unknown) => {
      // Nothing changes in a Home that is being copied for a move. Its end wakes the updater.
      if (!isHomeWorkWaiting(error)) onError(error);
    }));
  }

  /**
   * One pass over what the company gives: what it gives no more goes, what it requires is installed,
   * and each is brought to its release and set up. Each one alone, so that a plugin that cannot be
   * is only its own problem. Newer rules end the pass: the next one has already been asked for.
   * While the company is suspended all of it stays exactly as it is, and only stops.
   */
  async #bring(current: CompanyInForce, context: Pass["context"], attempt: Attempt): Promise<void> {
    const { catalog, company, plugins, report } = this.#options;
    const given = current.rules?.plugins ?? new Map<string, CompanyPlugin>();
    const here = new Map<string, CompanyPluginRow>();
    let left = false;
    for (const row of await plugins.ofCompany(context.owner)) {
      const entry = given.get(row.key);
      if (current.suspended || (entry && companyGives(entry, row.source))) {
        here.set(row.key, row);
        continue;
      }
      let gone = false;
      await attempt(row.key, async () => {
        const known = await this.#turn(current, row.id, () =>
          this.#takeBack(current, context, row),
        );
        gone = known !== undefined;
        return known ?? true;
      });
      left ||= !gone;
    }
    const releaseOf = await catalog.company();
    const fromCatalog = given.size ? await plugins.fromCatalog(context.owner) : [];
    const said: GivenPlugin[] = [];
    for (const [key, entry] of given) {
      // One plugin a turn: its files may have to be hashed.
      await nextTurn();
      if (company.current !== current || context.signal?.aborted) return;
      const row = here.get(key);
      const release = releaseOf(key, entry);
      const name = entry.name ?? row?.name ?? (typeof release === "object" ? release.name : key);
      let outcome: Outcome = { state: row ? "installed" : "waiting" };
      await attempt(key, async () => {
        try {
          const [done, reached] = await this.#give(
            { current, context, fromCatalog },
            key,
            entry,
            release,
            row,
          );
          outcome = reached;
          return done;
        } catch (error) {
          if (!row) outcome = failedOutcome(error, entry);
          throw error;
        }
      });
      said.push({
        key,
        name,
        required: entry.required,
        ...(row ? { id: row.id } : {}),
        ...told(name, outcome),
      });
    }
    // With nothing given any more, the empty report says that nothing is left here either.
    if (given.size > 0 || !left) report(current, said);
  }

  /**
   * One change of a plugin that is here, once it is its turn. It may have waited behind other work
   * on that plugin, and newer rules may say the opposite: then nothing is done, and their own pass
   * decides.
   */
  #turn<T>(
    current: CompanyInForce,
    pluginId: string,
    change: () => Promise<T>,
  ): Promise<T | undefined> {
    const { company, serialize } = this.#options;
    return serialize(pluginId, async () => (company.current === current ? change() : undefined));
  }

  /** One plugin of the company's; the first answer is false while it waits for open work to end. */
  async #give(
    pass: Pass,
    key: string,
    entry: CompanyPlugin,
    release: CatalogRelease | "unknown" | "unlisted",
    row: CompanyPluginRow | undefined,
  ): Promise<readonly [boolean, Outcome]> {
    const { computers, plugins, updater } = this.#options;
    const { context } = pass;
    if (pass.current.suspended)
      return [true, { state: row || entry.required ? "waiting" : "offered" }];
    // The connection refuses it too, also behind a name. Here its IT hears why, and nothing changes.
    const { from, privateOrigins } = entry;
    const here = [...(from.kind === "mcp" ? [from.url] : []), ...privateOrigins].find(
      this.#options.leadsHere,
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
      if (!here && !entry.required && !(await updater.held(catalogId, release)))
        return [true, { state: "offered" }];
      const installed = here?.source.installed;
      if (
        here &&
        (installed?.version !== here.activeVersion || installed.digest !== release.digest) &&
        !(await updater.held(here.id, release))
      ) {
        const version = await this.#turn(pass.current, here.id, () =>
          this.#replace(context, here.id, release),
        );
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
      if ((on ? !here || plugin : !here) && !(await updater.held(catalogId, release)))
        for (const computer of without) {
          const deviceId = computer?.deviceId;
          const added = await updater.install(context, catalogId, release, newKey(), deviceId);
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
      const held = (await updater.holds())[here?.id ?? catalogId];
      if (held?.digest === release.digest && typeof held.because === "object")
        problem = {
          state: plugin ? "installed" : "error",
          detail: withoutPaths(held.because.message ?? "The plugin did not build."),
        };
    }
    if (!plugin) return [done, problem ?? { state: "waiting" }];
    const unset = await this.#setUp(pass, entry, plugin);
    return [done, { id: plugin.id, ...(problem ?? unset ?? { state: "installed" }) }];
  }

  /**
   * One plugin that is here to the release the company gives, also over a changed one. Answers its
   * new version, true if it stays at the one it has, or false while work of it is open.
   */
  async #replace(
    context: PublisherContext,
    pluginId: string,
    release: CatalogRelease,
  ): Promise<boolean | number> {
    const { plugins, updater, working } = this.#options;
    const plugin = await plugins.get(context.owner, pluginId);
    // On no computer now: it is brought up to date once one has it again.
    if (!plugin || (release.platforms && !plugin.installations.length)) return true;
    if (await working(pluginId)) return false;
    return (await updater.bring(context, pluginId, release, newKey())) ?? true;
  }

  /**
   * The company's name for a plugin, its accounts and its private origins, in place: no version of
   * it changes, and with nothing new the engine is not asked.
   */
  async #setUp(
    { current, context: { owner } }: Pass,
    entry: CompanyPlugin,
    { id, name, version, provided }: SetUp,
  ): Promise<Outcome | undefined> {
    const { company, digest, engineChanged, plugins, provideAccounts, updater } = this.#options;
    if (entry.name && name !== pluginName(entry.name))
      await plugins.rename(owner, id, entry.name, undefined, true);
    const { accounts, missing } = companyPluginAccounts(entry, current.secrets);
    const wanted =
      Object.keys(entry.accounts).length || entry.privateOrigins.length
        ? digest(JSON.stringify([version, accounts, entry.privateOrigins]))
        : null;
    if ((provided ?? null) !== wanted) {
      // From now on it holds something of the company's, whatever becomes of this try.
      if (!provided) await plugins.setProvided(owner, id, "pending");
      // Its first look at its server may already need to get there.
      if (entry.privateOrigins.length) await engineChanged();
      const { problem } = await provideAccounts(id, accounts);
      await updater.hold(
        accountsOf(id),
        problem && wanted ? { digest: wanted, because: "sign-in", account: problem } : undefined,
      );
      await plugins.setProvided(owner, id, wanted);
    }
    if (missing.length)
      return trouble(
        "waiting",
        "plugin-secret-missing",
        `${companyAsSubject(company.policy)} hasn't sent the ${missing.length > 1 ? "secrets" : "secret"} it signs in with: ${missing.join(", ")}.`,
      );
    const held = wanted && (await updater.holds())[accountsOf(id)];
    return held && held.digest === wanted && held.account !== undefined
      ? { state: "error", detail: `It asks for no account “${held.account}” with these fields.` }
      : undefined;
  }

  /**
   * What the company gives no more: gone with all it has, or, without the company's, theirs again.
   * Answers false while the engine does not know yet whose it is.
   */
  async #takeBack(
    current: CompanyInForce,
    context: Pass["context"],
    { id, key, source }: CompanyPluginRow,
  ) {
    const { company, plugins, provideAccounts, publisher, updater } = this.#options;
    const theirs = source.origin === "catalog" && source.company?.own;
    if (theirs) {
      if (!source.provided) return true;
      await provideAccounts(id, {});
      await plugins.setProvided(context.owner, id, null);
    } else
      await publisher.remove(
        {
          ...context,
          // The removal may wait too, for the engine.
          readmit: async () => {
            if (company.current !== current)
              throw refused(
                "conflict",
                "The company's rules changed before the plugin was removed.",
              );
          },
        },
        { type: "plugins.remove", pluginId: id, idempotencyKey: newKey() },
      );
    for (const hold of [id, accountsOf(id), companyCatalogId(key)])
      await updater.hold(hold, undefined);
    if (!theirs) return true;
    // It may run again once the engine has taken that in.
    this.#followed = undefined;
    await this.#follow();
    return this.#followed !== undefined;
  }
}

/** Under which name the updater's holds keep what a plugin was given and does not sign in with. */
const accountsOf = (pluginId: string) => `accounts:${pluginId}`;
/** For a command of the company's: a key is kept for good, and what is given may go and come back. */
const newKey = () => `company:${randomUUID()}`;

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

/** What the state says of a plugin that is not here yet and could not be; it is tried again by itself. */
function failedOutcome(error: unknown, { from }: CompanyPlugin): Outcome {
  if (!(error instanceof OpensteerError) || isHomeWorkWaiting(error)) return { state: "waiting" };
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

/** A computer with one of these systems, as a sentence names it. */
function computerWith(platforms: readonly string[]): string {
  if (platforms.join() === "macos") return "a Mac";
  const names: Record<string, string> = { macos: "macOS", windows: "Windows", linux: "Linux" };
  return `a computer with ${platforms.map((platform) => names[platform] ?? platform).join(" or ")}`;
}
