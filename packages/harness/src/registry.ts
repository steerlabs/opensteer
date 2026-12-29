import {
  companyAccountSays,
  OpensteerError,
  type HarnessId,
  type HarnessInstanceId,
  type HarnessInstanceStateKind,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { HarnessInstanceCatalog, McpServer } from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  compareRevisionVersions,
  compareVersions,
  EngineInstallationResolver,
  engineFileIdentity,
  type ResolvedEngineInstall,
  type ResolvedEngineInstallation,
} from "./engine-installation.js";
import { engineQuestion } from "./process-supervisor.js";
import { meetsMinimumVersion } from "./installed-engine.js";
import { profileHarnessProviderStoreScope } from "./types.js";
import type {
  HarnessAdapter,
  HarnessAuthenticationStart,
  HarnessAuthenticationSelection,
  HarnessCapabilities,
  HarnessDriver,
  HarnessDriverReadiness,
  HarnessDriverState,
  HarnessInspectionContext,
  HarnessInspectionResult,
  HarnessInstalledEngine,
  HarnessInstanceDefinition,
  HarnessInstanceState,
  HarnessLog,
  HarnessPreparationContext,
  HarnessProviderState,
  HarnessProviderStoreScope,
  HarnessModelCommandContext,
  HarnessProcessLaunchWrapper,
  HarnessSourceDescriptor,
} from "./types.js";

/** Where and how one call about an account runs; the account itself says the rest. */
export type HarnessDefinitionStart = Omit<HarnessInspectionContext, "config" | "sourceId">;

interface RegisteredDriver {
  readonly driver: HarnessDriver;
  readonly environmentVariables: readonly string[];
  readonly installed?: HarnessInstalledEngine;
  /** One driver per executable the person's CLI was found at. */
  readonly installedDrivers: Map<string, HarnessDriver>;
  readonly readiness: HarnessDriverReadiness;
  /** Which of the person's copies runs, as of the copies' last change on disk. */
  choice?: InstalledChoice;
}

/** How long anybody waits for an account whose own address may take longer (`answerTimeoutMs`). */
const patienceMs = 5_000;
/** How long an answer that came after that is kept for whoever asks next. */
const lateAnswerMs = 60_000;

/** An account that may take its time, and what it said. */
interface PatientInspection {
  readonly abort: AbortController;
  /** The definition it is asked under. */
  readonly key: string;
  /** Goes on when whoever asked has stopped waiting. */
  pending?: Promise<HarnessInspectionResult>;
  last?: HarnessInspectionResult;
  /** Its answer came late, and is for whoever asks next until then. */
  lateUntil?: number;
}

interface InstalledChoice {
  /** The copies and what each file is on disk, so a change is noticed. */
  readonly key: string | undefined;
  /** The person's copy that runs, unless Opensteer's own copy does. */
  readonly executable: string | undefined;
  /** Every copy here is too old, so the copy Opensteer ships runs. */
  readonly shipped: boolean;
  /** The newest version found here, when Opensteer's own copy runs instead. */
  readonly newestFound?: string;
  /** A new executable choice always gets a fresh capability probe. */
  accessModes?: readonly ThreadAccessMode[];
  retryAccessModesAt?: number;
}

interface RegistryEntry {
  definition: HarnessInstanceDefinition;
  state: HarnessInstanceState;
  adapterPromise?: Promise<HarnessAdapter>;
  preparationKey?: string;
}

interface PreparationEntry {
  readonly controller: AbortController;
  readonly instanceIds: Set<HarnessInstanceId>;
  readonly key: string;
  readonly repairChecks?: Set<HarnessInstanceId>;
  fastCheck?: Promise<boolean | "refresh">;
  promise: Promise<void>;
  error?: unknown;
  status: "pending" | "ready" | "failed";
}

export class HarnessRegistry {
  readonly #drivers = new Map<HarnessId, RegisteredDriver>();
  readonly #instances = new Map<HarnessInstanceId, RegistryEntry>();
  readonly #preparations = new Map<string, PreparationEntry>();
  readonly #retiringPreparations = new Set<Promise<void>>();
  readonly #preparationListeners = new Set<(instanceId: HarnessInstanceId) => void>();
  readonly #patient = new Map<HarnessInstanceId, PatientInspection>();
  readonly #installationResolver: EngineInstallationResolver;
  readonly #log: HarnessLog | undefined;
  #closed = false;
  /**
   * Every instance mutation and adapter creation runs on this one chain, so a
   * reconciliation can never interleave with itself or with a run that is
   * materializing an adapter for the entry it is about to replace.
   */
  #mutations: Promise<unknown> = Promise.resolve();

  constructor(
    options: {
      readonly installationResolver?: EngineInstallationResolver;
      readonly log?: HarnessLog;
    } = {},
  ) {
    this.#installationResolver = options.installationResolver ?? new EngineInstallationResolver();
    this.#log = options.log;
  }

  /**
   * `installed` is the person's own install of this engine. Its scope says
   * whether every account or only the person's own sign-in needs that install.
   */
  registerDriver(
    driver: HarnessDriver,
    readiness: HarnessDriverReadiness = { status: "runtime-check" },
    installed?: HarnessInstalledEngine,
  ): void {
    if (this.#drivers.has(driver.kind)) {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness driver ${driver.kind} is already registered`,
      });
    }
    this.#drivers.set(driver.kind, {
      driver,
      environmentVariables: normalizeEnvironmentVariables(driver.environmentVariables ?? []),
      ...(installed ? { installed } : {}),
      installedDrivers: new Map(),
      readiness: normalizeReadiness(readiness),
    });
  }

  /**
   * The driver an account runs on, or why it cannot run on this computer. The
   * person's CLI is looked up on every use, so one installed after the Runner
   * started is found, and there is no shipped engine to fall back to: an
   * account using the person's own sign-in runs their CLI or nothing.
   */
  #runningDriver(
    registered: RegisteredDriver,
    stateKind: HarnessProviderState["kind"],
  ): HarnessDriver | { readonly unavailable: string } {
    if (
      !registered.installed ||
      ((registered.installed.scope ?? "ambient") === "ambient" && stateKind !== "ambient")
    )
      return registered.driver;
    const choice = registered.choice;
    if (choice?.shipped) return registered.driver;
    const executable = choice?.executable ?? registered.installed.locate();
    if (!executable) return { unavailable: registered.installed.missing };
    let driver = registered.installedDrivers.get(executable);
    if (!driver) {
      driver = registered.installed.create(executable);
      registered.installedDrivers.set(executable, driver);
    }
    return driver;
  }

  /**
   * Reads which copy of the person's CLI runs: the newest one at or above the
   * engine's minimum, else, for an engine Opensteer also ships, Opensteer's
   * own copy, else the first on PATH, whose own check then says what to
   * update. Recheck unsuccessful choices even if a launcher hasn't changed. Every
   * caller of `#runningDriver` awaits this first.
   */
  async #chooseInstalled(registered: RegisteredDriver, signal?: AbortSignal): Promise<void> {
    const installed = registered.installed;
    const facts = installed?.update;
    if (!installed?.copies || !installed.version || !facts) return;
    signal?.throwIfAborted();
    const paths = installed.copies();
    const key = (
      await Promise.all(
        paths.map(async (path) => (await engineFileIdentity(path).catch(() => undefined)) ?? path),
      )
    ).join("\n");
    if (registered.choice?.key === key) return;
    const read = (
      await Promise.all(
        paths.map(async (path) => ({
          path,
          version: await installed.version!(path, signal).catch((error) => {
            if (signal?.aborted) throw error;
            return undefined;
          }),
        })),
      )
    ).flatMap(({ path, version }) => (version ? [{ path, version }] : []));
    signal?.throwIfAborted();
    const compare = facts.comparison === "revision" ? compareRevisionVersions : compareVersions;
    const newest = (copies: typeof read) =>
      copies.reduce<(typeof read)[number] | undefined>(
        (best, copy) => (!best || compare(copy.version, best.version) > 0 ? copy : best),
        undefined,
      );
    const supported = newest(
      read.filter(({ version }) => meetsMinimumVersion(version, facts.minimumVersion)),
    );
    const shipped =
      !supported &&
      read.length > 0 &&
      (installed.scope ?? "ambient") === "ambient" &&
      installed.shippedVersion !== undefined;
    registered.choice = {
      executable: supported?.path ?? (shipped ? undefined : paths[0]),
      key: supported || !paths.length ? key : undefined,
      shipped,
      ...(shipped ? { newestFound: newest(read)!.version } : {}),
    };
  }

  /**
   * The one line an engine shows when Opensteer's own copy runs the person's
   * sign-in because every copy of theirs is too old.
   */
  async installationNotice(kind: HarnessId, signal?: AbortSignal): Promise<string | undefined> {
    const registered = this.#drivers.get(kind);
    if (!registered?.installed) return undefined;
    await this.#chooseInstalled(registered, signal);
    const { choice, installed } = registered;
    if (!choice?.shipped || !installed.update || !installed.shippedVersion) return undefined;
    return `Using Opensteer’s own ${installed.update.executableName} ${installed.shippedVersion}: the one on this computer (${choice.newestFound}) is too old.`;
  }

  #availability(registered: RegisteredDriver): {
    readonly readiness: HarnessDriverReadiness;
    readonly sources: readonly HarnessSourceDescriptor[];
  } {
    if (registered.readiness.status === "unavailable") {
      return { readiness: registered.readiness, sources: [] };
    }
    const installed = registered.installed;
    if (!installed || installed.locate()) {
      return { readiness: registered.readiness, sources: registered.driver.sources };
    }
    const sources =
      installed.scope === "all"
        ? []
        : registered.driver.sources.flatMap((source) => {
            const stateKinds = source.stateKinds.filter((stateKind) => stateKind !== "ambient");
            return stateKinds.length > 0 ? [{ ...source, stateKinds }] : [];
          });
    return {
      readiness:
        sources.length > 0
          ? registered.readiness
          : normalizeReadiness({ reason: installed.missing, status: "unavailable" }),
      sources,
    };
  }

  environmentVariables(kind: HarnessId): readonly string[] {
    return this.#drivers.get(kind)?.environmentVariables ?? [];
  }

  /**
   * True only when this driver's own command sandbox deterministically blocks
   * Unix domain sockets outside `full-access`.
   */
  machineAccessRequiresFullAccess(kind: HarnessId): boolean {
    return this.#drivers.get(kind)?.driver.machineAccessRequiresFullAccess === true;
  }

  subscribePreparations(listener: (instanceId: HarnessInstanceId) => void): () => void {
    this.#assertOpen();
    this.#preparationListeners.add(listener);
    return () => {
      this.#preparationListeners.delete(listener);
    };
  }

  /**
   * The store scope the Runner must resolve for this driver. An unregistered or
   * unavailable driver answers `profile`, the scope that can never let two
   * profiles reach each other's provider conversations.
   */
  providerStoreScope(kind: HarnessId): HarnessProviderStoreScope {
    return this.#drivers.get(kind)?.driver.providerStoreScope ?? profileHarnessProviderStoreScope;
  }

  /**
   * The launch wrapper that puts one command where this driver's model
   * commands run. A driver that cannot replay its command sandbox, and a driver
   * that is not registered, leave the launch as it is.
   */
  async modelCommandLaunch(
    kind: HarnessId,
    context: HarnessModelCommandContext,
  ): Promise<HarnessProcessLaunchWrapper> {
    const registered = this.#drivers.get(kind);
    if (registered) await this.#chooseInstalled(registered);
    const driver = registered && this.#runningDriver(registered, context.providerState.kind);
    if (driver && "unavailable" in driver) {
      throw new OpensteerError({ code: "not_found", message: driver.unavailable });
    }
    return driver?.modelCommandLaunch ? driver.modelCommandLaunch(context) : (launch) => launch;
  }

  /**
   * The capabilities every adapter of this driver runs with. Reading them from
   * the driver keeps inspection free of throwaway adapters.
   */
  driverCapabilities(kind: HarnessId): HarnessCapabilities | undefined {
    const registered = this.#drivers.get(kind);
    if (!registered || this.#availability(registered).readiness.status === "unavailable")
      return undefined;
    // For drivers that always use a local CLI, the selected copy owns the
    // negotiated capabilities. Never apply an ambient probe to a shipped copy.
    if (registered.installed?.scope === "all") {
      const executable = registered.choice?.executable ?? registered.installed.locate();
      if (executable)
        return (
          registered.installedDrivers.get(executable)?.capabilities ??
          registered.driver.capabilities
        );
    }
    return registered.driver.capabilities;
  }

  /**
   * The sources every account of this driver may name. They are a property of
   * the driver, so the Runner advertises them from the driver's own declaration
   * rather than from any profile that happens to exist. An engine that runs
   * the person's own install offers their sign-in only while that install is
   * on this computer.
   */
  driverSources(kind: HarnessId): readonly HarnessSourceDescriptor[] | undefined {
    const registered = this.#drivers.get(kind);
    if (!registered) return undefined;
    const { readiness, sources } = this.#availability(registered);
    return readiness.status === "unavailable" ? undefined : sources;
  }

  /**
   * The Thread access modes every Run of this driver can be held to. Like its
   * sources they are a static declaration, so the Runner advertises them from
   * the driver rather than from any profile.
   */
  driverAccessModes(kind: HarnessId): readonly ThreadAccessMode[] | undefined {
    const registered = this.#drivers.get(kind);
    if (!registered || this.#availability(registered).readiness.status === "unavailable")
      return undefined;
    return registered.driver.accessModes;
  }

  async restoreDriverSources(): Promise<void> {
    await Promise.all([...this.#drivers.values()].map(({ driver }) => driver.restoreSources?.()));
  }

  async advertisedAccessModes(
    kind: HarnessId,
    environment: () => Promise<Readonly<Record<string, string>>>,
    signal: AbortSignal,
  ): Promise<readonly ThreadAccessMode[]> {
    const baseline = this.driverAccessModes(kind);
    const registered = this.#drivers.get(kind);
    if (!baseline || !registered?.driver.probeAccessModes) return baseline ?? [];
    await this.#chooseInstalled(registered, signal);
    const choice = registered.choice;
    if (choice?.accessModes) return choice.accessModes;
    if (choice?.retryAccessModesAt && Date.now() < choice.retryAccessModesAt) return baseline;
    try {
      const driver = this.#runningDriver(registered, "ambient");
      if ("unavailable" in driver || !driver.probeAccessModes) return baseline;
      const modes = await driver.probeAccessModes(await environment(), signal);
      if (choice) choice.accessModes = modes;
      return modes;
    } catch {
      signal.throwIfAborted();
      // A slow CLI must not hold up every other engine on repeated reconnects.
      if (choice) choice.retryAccessModesAt = Date.now() + 60_000;
      return baseline;
    }
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    // The tail deliberately swallows outcomes: one caller's failure must not
    // cancel or reject the next mutation waiting behind it.
    const result = this.#mutations.then(operation);
    this.#mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  listDrivers(): readonly HarnessDriverState[] {
    return [...this.#drivers.entries()].map(([kind, entry]) => ({
      kind,
      readiness: this.#availability(entry).readiness,
    }));
  }

  downloadedVersion(kind: HarnessId) {
    return this.#drivers.get(kind)?.driver.downloadedVersion;
  }

  installationAffects(kind: HarnessId, stateKind: HarnessProviderState["kind"]): boolean {
    const installed = this.#drivers.get(kind)?.installed;
    return (
      installed?.scope === "all" ||
      (installed !== undefined &&
        (installed.scope ?? "ambient") === "ambient" &&
        stateKind === "ambient")
    );
  }

  /**
   * Fast local-only version check for an installed engine without querying package
   * managers or remote registries. Uses the stat-keyed version cache so unchanged
   * binaries answer in <1ms without spawning any subprocesses.
   */
  async driverLocalVersion(kind: HarnessId, signal?: AbortSignal): Promise<string | undefined> {
    const registered = this.#drivers.get(kind);
    const installed = registered?.installed;
    if (!registered || !installed?.update) return undefined;
    await this.#chooseInstalled(registered, signal);
    const executable = registered.choice?.executable ?? installed.locate();
    if (!executable) return undefined;
    return this.#installationResolver.readVersion(executable, installed.update, signal);
  }

  /** The CLI that answered discovery, including a shipped fallback when the
   * user's terminal command is below the supported minimum. */
  async catalogRuntime(definition: HarnessInstanceDefinition, signal: AbortSignal) {
    const registered = this.#drivers.get(definition.driverKind);
    const installed = registered?.installed;
    if (!installed) return undefined;
    if (
      installed.shippedVersion &&
      (registered.choice?.shipped ||
        ((installed.scope ?? "ambient") === "ambient" && definition.stateKind !== "ambient"))
    ) {
      return { version: installed.shippedVersion, bundled: true };
    }
    const version = await this.driverLocalVersion(definition.driverKind, signal);
    return version ? { version, bundled: false } : undefined;
  }

  async driverInstallation(
    kind: HarnessId,
    signal?: AbortSignal,
    mode: "cached" | "refresh" | "verify" = "cached",
  ): Promise<ResolvedEngineInstallation | undefined> {
    const registered = this.#drivers.get(kind);
    const installed = registered?.installed;
    if (!registered || !installed?.update) return undefined;
    const fresh = mode !== "cached";
    if (fresh) {
      // Launchers can change their backing package without changing the launcher itself.
      for (const path of installed.copies?.() ?? []) this.#installationResolver.invalidate(path);
      delete registered.choice;
    }
    const notice = await this.installationNotice(kind, signal);
    // The copy an update reaches: the one that runs, or, while Opensteer's own
    // runs instead, the one the person's terminal runs.
    const executable = registered.choice?.executable ?? installed.locate();
    if (!executable) return undefined;
    const resolved = await this.#installationResolver.resolve(
      executable,
      installed.update,
      installed.scope ?? "ambient",
      signal,
      fresh,
    );
    if (
      mode === "verify" &&
      !meetsMinimumVersion(resolved.descriptor.version, installed.update.minimumVersion)
    ) {
      throw new Error(
        `${installed.update.executableName} reports ${resolved.descriptor.version}. Opensteer requires ${installed.update.minimumVersion} or later.`,
      );
    }
    if (!notice) return resolved;
    const detail = [notice, resolved.descriptor.detail].filter(Boolean).join(" ");
    return { ...resolved, descriptor: { ...resolved.descriptor, detail } };
  }

  /** A bundled engine may still run after the person's CLI disappeared from PATH. */
  driverInstallationMissing(kind: HarnessId): boolean {
    const installed = this.#drivers.get(kind)?.installed;
    return installed !== undefined && !installed.locate();
  }

  /** Resolves how to install an uninstalled engine in place, or undefined when already present. */
  driverInstall(kind: HarnessId): ResolvedEngineInstall | undefined {
    if (!this.driverInstallationMissing(kind)) return undefined;
    return this.#drivers.get(kind)?.installed?.install?.();
  }

  /** Retires every cached object that could still point at the replaced bytes. */
  invalidateDriver(kind: HarnessId): Promise<readonly HarnessInstanceId[]> {
    return this.#serialize(async () => {
      const registered = this.#drivers.get(kind);
      if (!registered?.installed) return [];
      const affected: HarnessInstanceId[] = [];
      for (const [instanceId, entry] of this.#instances) {
        if (
          entry.definition.driverKind !== kind ||
          !this.installationAffects(kind, entry.definition.stateKind)
        )
          continue;
        affected.push(instanceId);
        await this.#cancelPreparations(instanceId);
        if (entry.adapterPromise) await closeRegistryEntry(entry);
        delete entry.adapterPromise;
        delete entry.preparationKey;
      }
      registered.installedDrivers.clear();
      delete registered.choice;
      this.#installationResolver.invalidate(registered.installed.locate());
      return affected;
    });
  }

  canRunDriver(kind: HarnessId): boolean {
    const driver = this.#drivers.get(kind);
    return driver !== undefined && this.#availability(driver).readiness.status !== "unavailable";
  }

  async inspectDefinition(
    definition: HarnessInstanceDefinition,
    environment: Readonly<Record<string, string>>,
    providerState: HarnessProviderState,
    workingDirectory: string,
    signal: AbortSignal,
  ): Promise<HarnessInspectionResult> {
    this.#assertOpen();
    const registered = this.#drivers.get(definition.driverKind);
    const readiness = registered && this.#availability(registered).readiness;
    if (!registered || readiness?.status === "unavailable") {
      return {
        detail:
          readiness?.status === "unavailable"
            ? readiness.reason
            : `Harness driver ${definition.driverKind} is not installed`,
        status: "unavailable",
      };
    }
    const parsed = registered.driver.configSchema.safeParse(definition.config);
    if (!parsed.success) {
      return {
        detail: parsed.error.issues
          .map((issue) => issue.message)
          .join("; ")
          .slice(0, 500),
        status: "unavailable",
      };
    }
    await this.#chooseInstalled(registered);
    const driver = this.#runningDriver(registered, definition.stateKind);
    if ("unavailable" in driver) return { detail: driver.unavailable, status: "unavailable" };
    if (!driver.inspect) {
      return {
        detail: `Harness driver ${definition.driverKind} does not expose a model catalog`,
        status: "unavailable",
      };
    }
    const context = {
      config: parsed.data,
      environment,
      providerState,
      signal,
      sourceId: definition.sourceId,
      workingDirectory,
    };
    const question = { ...context, environment: { ...environment, ...engineQuestion } };
    const preparing = { detail: `Preparing ${definition.name}…`, status: "preparing" } as const;
    const preparation = await this.#prepareDefinition(definition, driver, context);
    if (preparation?.status === "pending") return preparing;
    // A completed repair schedules another inspection for each affected account.
    // Surface a persistent failure there instead of starting a reinstall loop.
    const checkingRepair = preparation?.repairChecks?.has(definition.id);
    const inspect = driver.inspect.bind(driver);
    const { answerTimeoutMs } = parsed.data as { readonly answerTimeoutMs?: number };
    let result = await (answerTimeoutMs === undefined
      ? inspect(question)
      : this.#inspectPatiently(definition, (own) => inspect({ ...question, signal: own })));
    if (checkingRepair) preparation?.repairChecks?.delete(definition.id);
    if (
      preparation &&
      !checkingRepair &&
      result.status === "unavailable" &&
      result.retryPreparation
    ) {
      const repair = await this.#prepareDefinition(definition, driver, context, preparation);
      if (repair?.status === "pending") return preparing;
      if (repair?.status === "ready") result = await driver.inspect(question);
    }
    // Sign-in may belong to the person's CLI or cloud identity. Only a
    // managed setup method promises an authentication action from this driver.
    if ((result.setupMethods?.length ?? 0) > 0 && !driver.authenticate) {
      throw new OpensteerError({
        code: "harness_error",
        message: `Harness driver ${definition.driverKind} advertised setup methods without implementing authentication`,
      });
    }
    if (result.status === "ready" && result.models.length === 0) {
      return {
        detail: `Harness ${definition.name} did not report any available models`,
        status: "unavailable",
      };
    }
    return result;
  }

  /**
   * Asks an account for as long as its address may take, but nobody waits for that: until it
   * answers it counts for what it said last, or as getting ready. Whoever stopped waiting is told
   * (`subscribePreparations`), and asks again for the answer.
   */
  async #inspectPatiently(
    definition: HarnessInstanceDefinition,
    inspect: (signal: AbortSignal) => Promise<HarnessInspectionResult>,
  ): Promise<HarnessInspectionResult> {
    const key = runtimeDefinitionFingerprint(definition);
    let account = this.#patient.get(definition.id);
    if (account?.key !== key) {
      this.#forgetPatient(definition.id);
      account = { abort: new AbortController(), key };
      this.#patient.set(definition.id, account);
    }
    const asked = account;
    const settle = () => {
      delete asked.pending;
      delete asked.lateUntil;
    };
    if (asked.lateUntil !== undefined && asked.lateUntil < Date.now()) settle();
    const pending = (asked.pending ??= inspect(asked.abort.signal));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), patienceMs);
    });
    try {
      const answer = await Promise.race([pending, late]);
      if (answer) {
        asked.last = answer;
        if (asked.pending === pending) settle();
        return answer;
      }
    } catch (error) {
      if (asked.pending === pending) settle();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (asked.lateUntil === undefined) {
      asked.lateUntil = Infinity;
      const answered = () => {
        if (this.#patient.get(definition.id) !== asked) return;
        asked.lateUntil = Date.now() + lateAnswerMs;
        this.#notifyPreparationSettled(definition.id);
      };
      void pending.then(answered, answered);
    }
    return asked.last ?? { detail: companyAccountSays.slow(definition.name), status: "preparing" };
  }

  /** What an account said does not outlive its sign-in or its settings. */
  #forgetPatient(instanceId: HarnessInstanceId): void {
    this.#patient.get(instanceId)?.abort.abort(new Error("The account changed"));
    this.#patient.delete(instanceId);
  }

  async authenticateDefinition(
    definition: HarnessInstanceDefinition,
    environment: Readonly<Record<string, string>>,
    providerState: HarnessProviderState,
    workingDirectory: string,
    signal: AbortSignal,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart> {
    const { context, driver } = await this.#preparedDriver(definition, {
      environment,
      providerState,
      signal,
      workingDirectory,
    });
    if (!driver.authenticate) {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness driver ${definition.driverKind} does not support managed sign-in`,
      });
    }
    return driver.authenticate(context, selection);
  }

  /** The accounts of this engine that load the person's own MCP servers, where it reports them. */
  mcpServerStateKinds(kind: HarnessId): readonly HarnessInstanceStateKind[] {
    return this.#drivers.get(kind)?.driver.mcpServers?.stateKinds ?? [];
  }

  /** The person's own MCP servers one account loads, as its engine finds them now. */
  async listMcpServers(
    definition: HarnessInstanceDefinition,
    start: HarnessDefinitionStart,
    off: readonly string[],
    late?: (whole: Promise<readonly McpServer[]>) => void,
  ): Promise<readonly McpServer[]> {
    const { context, servers } = await this.#mcpServers(definition, start);
    return servers.list(context, off, late);
  }

  async signInToMcpServer(
    definition: HarnessInstanceDefinition,
    start: HarnessDefinitionStart,
    name: string,
  ): Promise<HarnessAuthenticationStart> {
    const { context, servers } = await this.#mcpServers(definition, start);
    return servers.signIn(context, name);
  }

  async #mcpServers(definition: HarnessInstanceDefinition, start: HarnessDefinitionStart) {
    const { context, driver } = await this.#preparedDriver(definition, start);
    if (!driver.mcpServers?.stateKinds.includes(definition.stateKind)) {
      throw new OpensteerError({
        code: "conflict",
        message: `${definition.name} does not report its MCP servers`,
      });
    }
    return { context, servers: driver.mcpServers };
  }

  /** The driver one account runs on now, ready to use, with the context every call to it takes. */
  async #preparedDriver(definition: HarnessInstanceDefinition, start: HarnessDefinitionStart) {
    this.#assertOpen();
    const registered = this.#drivers.get(definition.driverKind);
    const readiness = registered && this.#availability(registered).readiness;
    if (!registered || readiness?.status === "unavailable") {
      throw new OpensteerError({
        code: "harness_error",
        message:
          readiness?.status === "unavailable"
            ? readiness.reason
            : `Harness driver ${definition.driverKind} is not installed`,
      });
    }
    await this.#chooseInstalled(registered);
    const driver = this.#runningDriver(registered, definition.stateKind);
    if ("unavailable" in driver) {
      throw new OpensteerError({ code: "not_found", message: driver.unavailable });
    }
    const context: HarnessInspectionContext = {
      ...start,
      config: driver.configSchema.parse(definition.config),
      sourceId: definition.sourceId,
    };
    const preparation = await this.#prepareDefinition(definition, driver, context);
    if (preparation?.status === "pending") {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness ${definition.name} is still preparing`,
        retryable: true,
      });
    }
    return { context, driver };
  }

  async logoutDefinition(
    definition: HarnessInstanceDefinition,
    environment: Readonly<Record<string, string>>,
    providerState: HarnessProviderState,
    workingDirectory: string,
    signal: AbortSignal,
    connectionSlot?: string,
  ): Promise<void> {
    await this.closeInstance(definition.id);
    const registered = this.#drivers.get(definition.driverKind);
    const readiness = registered && this.#availability(registered).readiness;
    if (!registered || readiness?.status === "unavailable") {
      throw new OpensteerError({
        code: "harness_error",
        message:
          readiness?.status === "unavailable"
            ? readiness.reason
            : `Harness driver ${definition.driverKind} is not installed`,
      });
    }
    await this.#chooseInstalled(registered);
    const driver = this.#runningDriver(registered, definition.stateKind);
    if ("unavailable" in driver) {
      throw new OpensteerError({ code: "not_found", message: driver.unavailable });
    }
    if (!driver.logout) {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness driver ${definition.driverKind} does not support sign out`,
      });
    }
    await driver.logout(
      {
        config: driver.configSchema.parse(definition.config),
        environment,
        providerState,
        signal,
        sourceId: definition.sourceId,
        workingDirectory,
      },
      connectionSlot ? { connectionSlot } : {},
    );
  }

  /**
   * Releases the provider-owned half of one profile. Provider cleanup is
   * best-effort on purpose: a missing driver or a configuration this Runner can
   * no longer parse must never block the caller from deleting the Runner-owned
   * state directory, the Host record, and any stored credential.
   */
  async removeDefinition(
    definition: HarnessInstanceDefinition,
    environment: Readonly<Record<string, string>>,
    providerState: HarnessProviderState,
    workingDirectory: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.closeInstance(definition.id);
    const registered = this.#drivers.get(definition.driverKind);
    if (!registered || this.#availability(registered).readiness.status === "unavailable") return;
    await this.#chooseInstalled(registered);
    const driver = this.#runningDriver(registered, definition.stateKind);
    if ("unavailable" in driver) return;
    const removeProfile = driver.removeProfile;
    if (!removeProfile) return;
    const parsed = driver.configSchema.safeParse(definition.config);
    if (!parsed.success) return;
    await removeProfile.call(driver, {
      config: parsed.data,
      environment,
      providerState,
      signal,
      sourceId: definition.sourceId,
      workingDirectory,
    });
  }

  closeInstance(instanceId: HarnessInstanceId): Promise<void> {
    return this.#serialize(() => this.#closeInstance(instanceId));
  }

  async #closeInstance(instanceId: HarnessInstanceId): Promise<void> {
    const entry = this.#instances.get(instanceId);
    this.#instances.delete(instanceId);
    this.#forgetPatient(instanceId);
    await this.#cancelPreparations(instanceId);
    if (entry) await closeRegistryEntry(entry);
  }

  configureInstance(definition: HarnessInstanceDefinition): HarnessInstanceState {
    if (this.#instances.has(definition.id)) {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness instance ${definition.id} is already configured`,
      });
    }
    const state = this.#definitionState(definition);
    const entry = { definition: state.definition, state };
    this.#instances.set(definition.id, entry);
    return this.#currentState(entry);
  }

  /** What the definition itself allows, independent of what is installed right now. */
  #definitionState(definition: HarnessInstanceDefinition): HarnessInstanceState {
    const registered = this.#drivers.get(definition.driverKind);
    if (!registered) {
      return {
        definition,
        reason: `Driver ${definition.driverKind} is not installed`,
        status: "unavailable",
      };
    }
    if (registered.readiness.status === "unavailable") {
      return { definition, reason: registered.readiness.reason, status: "unavailable" };
    }
    const parsed = registered.driver.configSchema.safeParse(definition.config);
    return parsed.success
      ? { definition: { ...definition, config: parsed.data }, status: "available" }
      : {
          definition,
          reason: parsed.error.issues.map((issue) => issue.message).join("; "),
          status: "unavailable",
        };
  }

  /**
   * An instance's state as of now. A person's CLI can be removed or restored at
   * any moment, so installation is read on every use instead of being stored
   * with the instance, where it would outlive the install it described.
   */
  #currentState(entry: RegistryEntry): HarnessInstanceState {
    if (entry.state.status === "unavailable") return entry.state;
    const registered = this.#drivers.get(entry.definition.driverKind);
    const readiness = registered && this.#availability(registered).readiness;
    return readiness?.status === "unavailable"
      ? { definition: entry.state.definition, reason: readiness.reason, status: "unavailable" }
      : entry.state;
  }

  /**
   * Reconciles one desired instance without disturbing unrelated instances.
   * Presentation-only changes retain the live adapter; every runtime-relevant
   * change closes the old adapter before installing the replacement.
   */
  upsertInstance(definition: HarnessInstanceDefinition): Promise<HarnessInstanceState> {
    return this.#serialize(() => this.#upsertInstance(definition));
  }

  async #upsertInstance(definition: HarnessInstanceDefinition): Promise<HarnessInstanceState> {
    const existing = this.#instances.get(definition.id);
    if (!existing) return this.configureInstance(definition);
    const registered = this.#drivers.get(definition.driverKind);
    const parsed = registered?.driver.configSchema.safeParse(definition.config);
    const candidate = parsed?.success ? { ...definition, config: parsed.data } : definition;

    if (candidate.runtimeRevision < existing.definition.runtimeRevision) {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness instance ${candidate.id} received stale runtime revision ${candidate.runtimeRevision}`,
      });
    }
    if (candidate.runtimeRevision === existing.definition.runtimeRevision) {
      if (
        runtimeDefinitionFingerprint(existing.definition) !==
        runtimeDefinitionFingerprint(candidate)
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: `Harness instance ${candidate.id} changed runtime definition without advancing its revision`,
        });
      }
      const nextDefinition = { ...existing.state.definition, name: candidate.name };
      existing.definition = nextDefinition;
      existing.state =
        existing.state.status === "available"
          ? { definition: nextDefinition, status: "available" }
          : { definition: nextDefinition, reason: existing.state.reason, status: "unavailable" };
      return this.#currentState(existing);
    }

    // The doomed entry leaves the lookup table before its adapter is awaited,
    // so nothing can reach it and re-create an adapter on a superseded
    // definition while the close is in flight.
    this.#instances.delete(candidate.id);
    await this.#cancelPreparations(candidate.id);
    await closeRegistryEntry(existing);
    return this.configureInstance(candidate);
  }

  /** Removes exactly one instance and releases only resources it owns. */
  removeInstance(instanceId: HarnessInstanceId): Promise<boolean> {
    return this.#serialize(() => this.#removeInstance(instanceId));
  }

  async #removeInstance(instanceId: HarnessInstanceId): Promise<boolean> {
    const existing = this.#instances.get(instanceId);
    if (!existing) return false;
    this.#instances.delete(instanceId);
    this.#forgetPatient(instanceId);
    await this.#cancelPreparations(instanceId);
    await closeRegistryEntry(existing);
    return true;
  }

  /**
   * Applies a complete desired instance set. Removed and replaced entries close
   * before additions are made, so one id never maps to two live adapters at
   * once, and a definition this Runner cannot accept becomes instance state
   * rather than an exception: one broken profile must not poison the registry.
   */
  reconcileInstances(
    definitions: readonly HarnessInstanceDefinition[],
  ): Promise<readonly HarnessInstanceState[]> {
    return this.#serialize(async () => {
      const desiredIds = new Set(definitions.map(({ id }) => id));
      for (const instanceId of this.#instances.keys()) {
        if (!desiredIds.has(instanceId)) await this.#removeInstance(instanceId);
      }
      for (const definition of definitions) {
        try {
          await this.#upsertInstance(definition);
        } catch (error) {
          await this.#rejectDefinition(definition, error);
        }
      }
      return this.listInstances();
    });
  }

  /**
   * Records a desired definition this Runner refused. The old adapter is
   * released because the Host no longer describes what it was running.
   */
  async #rejectDefinition(definition: HarnessInstanceDefinition, error: unknown): Promise<void> {
    await this.#removeInstance(definition.id);
    const reason = (
      error instanceof Error ? error.message : `Harness instance ${definition.id} was refused`
    ).slice(0, 500);
    this.#instances.set(definition.id, {
      definition,
      state: { definition, reason, status: "unavailable" },
    });
  }

  listInstances(): readonly HarnessInstanceState[] {
    return [...this.#instances.values()].map((entry) => this.#currentState(entry));
  }

  state(instanceId: HarnessInstanceId): HarnessInstanceState | undefined {
    const entry = this.#instances.get(instanceId);
    return entry && this.#currentState(entry);
  }

  adapter(instanceId: HarnessInstanceId): Promise<HarnessAdapter> {
    return this.#serialize(() => this.#adapter(instanceId));
  }

  /**
   * Tells the account's adapter, if one exists, that no engine process it
   * started before now may serve a new session. It never creates an adapter.
   */
  recycle(instanceId: HarnessInstanceId): void {
    this.#forgetPatient(instanceId);
    void this.#instances
      .get(instanceId)
      ?.adapterPromise?.then((adapter) => adapter.recycle?.())
      .catch(() => undefined);
  }

  async #adapter(instanceId: HarnessInstanceId, chosen = false): Promise<HarnessAdapter> {
    const entry = this.#instances.get(instanceId);
    // Which copy runs is read before anything else, so the checks below and
    // the adapter they admit stay one synchronous step.
    const owner = entry && this.#drivers.get(entry.definition.driverKind);
    if (!chosen && owner && !entry.adapterPromise) {
      await this.#chooseInstalled(owner);
      return this.#adapter(instanceId, true);
    }
    if (!entry) {
      throw new OpensteerError({
        code: "not_found",
        message: `Harness instance ${instanceId} is not configured`,
      });
    }
    const state = this.#currentState(entry);
    if (state.status === "unavailable") {
      throw new OpensteerError({ code: "harness_error", message: state.reason });
    }
    if (entry.adapterPromise) return entry.adapterPromise;
    const registered = this.#drivers.get(entry.definition.driverKind);
    const readiness = registered && this.#availability(registered).readiness;
    if (!registered || readiness?.status === "unavailable") {
      throw new OpensteerError({
        code: "harness_error",
        message:
          readiness?.status === "unavailable"
            ? readiness.reason
            : `Harness driver ${entry.definition.driverKind} is unavailable`,
      });
    }
    const driver = this.#runningDriver(registered, entry.definition.stateKind);
    if ("unavailable" in driver) {
      throw new OpensteerError({ code: "harness_error", message: driver.unavailable });
    }
    if (driver.prepare) {
      const preparation = entry.preparationKey
        ? this.#preparations.get(entry.preparationKey)
        : undefined;
      if (!preparation || preparation.status === "pending") {
        throw new OpensteerError({
          code: "conflict",
          message: `Harness ${entry.definition.name} is still preparing`,
          retryable: true,
        });
      }
      if (preparation.status === "failed") {
        throw new OpensteerError({
          cause: preparation.error,
          code: "harness_error",
          message:
            preparation.error instanceof Error
              ? preparation.error.message
              : `Harness ${entry.definition.name} preparation failed`,
        });
      }
    }
    const promise = driver.create({
      config: entry.state.definition.config,
      instanceId,
      ...(this.#log ? { log: this.#log } : {}),
      sourceId: entry.state.definition.sourceId,
    });
    entry.adapterPromise = promise;
    try {
      return await promise;
    } catch (error) {
      delete entry.adapterPromise;
      throw new OpensteerError({
        cause: error,
        code: "harness_error",
        message: error instanceof Error ? error.message : "Harness instance failed to start",
      });
    }
  }

  async #prepareDefinition(
    definition: HarnessInstanceDefinition,
    driver: HarnessDriver,
    context: HarnessPreparationContext,
    invalid?: PreparationEntry,
  ): Promise<PreparationEntry | undefined> {
    const entry = await this.#serialize(() =>
      this.#prepareDefinitionLocked(definition, driver, context, invalid),
    );
    if (entry?.fastCheck) {
      await entry.fastCheck;
      this.#assertOpen();
      this.#assertConfiguredDefinitionMatches(definition, context.config);
      if (this.#preparations.get(entry.key) !== entry || !entry.instanceIds.has(definition.id)) {
        throw new OpensteerError({
          code: "conflict",
          message: `Harness instance ${definition.id} preparation was superseded`,
          retryable: true,
        });
      }
    }
    if (entry?.status === "failed") {
      if (this.#preparations.get(entry.key) === entry) this.#preparations.delete(entry.key);
      throw entry.error;
    }
    return entry;
  }

  async #prepareDefinitionLocked(
    definition: HarnessInstanceDefinition,
    driver: HarnessDriver,
    context: HarnessPreparationContext,
    invalid?: PreparationEntry,
  ): Promise<PreparationEntry | undefined> {
    const prepare = driver.prepare;
    if (!prepare) return undefined;
    this.#assertOpen();
    const { config, environment, providerState, workingDirectory } = context;
    this.#assertConfiguredDefinitionMatches(definition, config);
    // The registry owns preparation even if the inspecting client disconnects.
    const controller = new AbortController();
    const preparationContext = { ...context, signal: controller.signal };
    const sharedKey = driver.preparationKey?.(preparationContext);
    if (sharedKey !== undefined && sharedKey.length === 0) {
      throw new TypeError(
        `Harness driver ${definition.driverKind} returned an empty preparation key`,
      );
    }
    const key =
      sharedKey === undefined
        ? preparationFingerprint(definition, config, environment, providerState, workingDirectory)
        : `${definition.driverKind}\0${sharedKey}`;
    const configured = this.#instances.get(definition.id);
    // An account must leave its old preparation even when another account
    // has already started the one it is joining.
    if (configured?.preparationKey !== key) await this.#cancelPreparations(definition.id, key);
    this.#assertOpen();
    this.#assertConfiguredDefinitionMatches(definition, config);
    if (configured && this.#instances.get(definition.id) !== configured) {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness instance ${definition.id} changed while preparation was retiring`,
        retryable: true,
      });
    }
    if (configured) configured.preparationKey = key;
    const existing = this.#preparations.get(key);
    if (existing && existing !== invalid) {
      existing.instanceIds.add(definition.id);
      return existing;
    }
    // Only retire the entry inspection actually observed. Concurrent refreshes
    // join its replacement, and every account sharing it gets the repair event.
    if (existing) {
      existing.controller.abort(new Error("Prepared installation needs repair"));
      this.#trackRetiringPreparation(existing.promise);
    }

    const entry: PreparationEntry = {
      controller,
      instanceIds: existing?.instanceIds ?? new Set([definition.id]),
      ...(existing ? { repairChecks: new Set(existing.instanceIds) } : {}),
      key,
      promise: Promise.resolve(),
      status: "pending",
    };
    const startFullPreparation = (): Promise<void> =>
      Promise.resolve()
        .then(() =>
          prepare.call(
            driver,
            existing ? { ...preparationContext, repair: true } : preparationContext,
          ),
        )
        .then(
          () => {
            if (this.#closed || this.#preparations.get(key) !== entry) return;
            entry.status = "ready";
            for (const instanceId of entry.instanceIds) this.#notifyPreparationSettled(instanceId);
          },
          (error: unknown) => {
            if (this.#closed || this.#preparations.get(key) !== entry) return;
            if (entry.status === "ready") return; // A background refresh failed.
            entry.error = error;
            entry.status = "failed";
            for (const instanceId of entry.instanceIds) this.#notifyPreparationSettled(instanceId);
          },
        );
    // Insert the tracked entry before running either tryPrepareFast() or prepare()
    // so close() / cancellation / superseding always abort its signal and await it.
    this.#preparations.set(key, entry);
    // Inspection already rejected the cached installation. Its fast check may
    // only check the launcher, so it cannot establish that a repair succeeded.
    if (driver.tryPrepareFast && !existing) {
      const fastCheck = Promise.resolve()
        .then(async () => {
          if (this.#closed || controller.signal.aborted || this.#preparations.get(key) !== entry) {
            return false;
          }
          const fastReady = await driver.tryPrepareFast!(preparationContext);
          if (
            !fastReady ||
            this.#closed ||
            controller.signal.aborted ||
            this.#preparations.get(key) !== entry
          ) {
            return false;
          }
          entry.status = "ready";
          return fastReady;
        })
        .catch(() => false);
      entry.fastCheck = fastCheck;
      entry.promise = fastCheck.then((fastReady) => {
        if (
          fastReady === true ||
          this.#closed ||
          controller.signal.aborted ||
          this.#preparations.get(key) !== entry
        ) {
          return;
        }
        return startFullPreparation();
      });
    } else {
      entry.promise = startFullPreparation();
    }
    return entry;
  }

  async #cancelPreparations(instanceId: HarnessInstanceId, replacementKey?: string): Promise<void> {
    const preparations = [...this.#preparations.values()].filter(
      (preparation) =>
        preparation.key !== replacementKey && preparation.instanceIds.has(instanceId),
    );
    const retired: PreparationEntry[] = [];
    for (const preparation of preparations) {
      preparation.instanceIds.delete(instanceId);
      if (preparation.instanceIds.size === 0) {
        retired.push(preparation);
        this.#trackRetiringPreparation(preparation.promise);
        this.#preparations.delete(preparation.key);
        preparation.controller.abort(
          new Error(
            replacementKey === undefined
              ? "Harness instance preparation was canceled"
              : "Harness preparation inputs changed",
          ),
        );
      }
    }
    await Promise.allSettled(retired.map(({ promise }) => promise));
    // A replacement will notify waiters itself when it settles.
    if (replacementKey === undefined && preparations.length > 0)
      this.#notifyPreparationSettled(instanceId);
  }

  #trackRetiringPreparation(promise: Promise<void>): void {
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    );
    this.#retiringPreparations.add(tracked);
    void tracked.finally(() => {
      this.#retiringPreparations.delete(tracked);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#preparationListeners.clear();
    for (const instanceId of this.#patient.keys()) this.#forgetPatient(instanceId);
    const preparations = [...this.#preparations.values()];
    this.#preparations.clear();
    for (const preparation of preparations) {
      preparation.controller.abort(new Error("Harness registry is closing"));
    }
    await Promise.allSettled([
      ...preparations.map(({ promise }) => promise),
      ...this.#retiringPreparations,
    ]);
    const adapters = [...this.#instances.values()].flatMap((entry) =>
      entry.adapterPromise ? [entry.adapterPromise] : [],
    );
    await Promise.allSettled(adapters.map(async (adapter) => (await adapter).close()));
  }

  #assertConfiguredDefinitionMatches(definition: HarnessInstanceDefinition, config: unknown): void {
    const configured = this.#instances.get(definition.id);
    if (
      configured &&
      (configured.definition.runtimeRevision !== definition.runtimeRevision ||
        runtimeDefinitionFingerprint(configured.definition) !==
          runtimeDefinitionFingerprint({ ...definition, config }))
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: `Harness instance ${definition.id} inspection does not match its configured runtime definition`,
        retryable: true,
      });
    }
  }

  #notifyPreparationSettled(instanceId: HarnessInstanceId): void {
    for (const listener of this.#preparationListeners) {
      try {
        listener(instanceId);
      } catch {
        // A broken observer cannot prevent other runtime connections from
        // learning that preparation settled.
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new OpensteerError({
        code: "conflict",
        message: "Harness registry is closed",
      });
    }
  }
}

/**
 * Whether work for an AI account that is not ready should wait for it. An
 * account finishes preparing on its own and a failed inspection is asked
 * again; one that is signed out or unavailable waits on a person.
 */
export function isRetryableHarnessCatalogStatus(
  status: Exclude<HarnessInstanceCatalog["status"], "ready">,
): boolean {
  switch (status) {
    case "preparing":
    case "error":
      return true;
    case "authentication-required":
    case "unavailable":
      return false;
  }
}

async function closeRegistryEntry(entry: RegistryEntry): Promise<void> {
  const adapter = await entry.adapterPromise?.catch(() => undefined);
  delete entry.adapterPromise;
  await adapter?.close();
}

function runtimeDefinitionFingerprint(definition: HarnessInstanceDefinition): string {
  const { name: _name, runtimeRevision: _runtimeRevision, ...runtimeDefinition } = definition;
  return canonicalJson(runtimeDefinition);
}

function preparationFingerprint(
  definition: HarnessInstanceDefinition,
  config: unknown,
  environment: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
  workingDirectory: string,
): string {
  const { name: _name, ...runtimeDefinition } = definition;
  return canonicalJson({
    definition: { ...runtimeDefinition, config },
    environment,
    providerState,
    workingDirectory,
  });
}

function normalizeReadiness(readiness: HarnessDriverReadiness): HarnessDriverReadiness {
  if (readiness.status === "unavailable") {
    const reason = readiness.reason.trim();
    if (!reason) throw new TypeError("Unavailable harness drivers require a reason");
    return { reason: reason.slice(0, 500), status: "unavailable" };
  }
  const note = readiness.note?.trim();
  return note
    ? { note: note.slice(0, 500), status: readiness.status }
    : { status: readiness.status };
}

function normalizeEnvironmentVariables(names: readonly string[]): readonly string[] {
  const normalized = [...new Set(names)];
  const invalid = normalized.find((name) => !/^[A-Z_][A-Z0-9_]*$/u.test(name));
  if (invalid) throw new TypeError(`Harness environment variable name ${invalid} is invalid`);
  return Object.freeze(normalized);
}
