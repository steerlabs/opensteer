/**
 * The code part of a new-format plugin: source the plugin host compiles into a build, and the
 * plugin's own database there. The publisher calls it around the version commit it already makes
 * for every part: `build` and `prepare` before, `activate` after, `remove` once the plugin is
 * hidden. Builds and sources are files named by digest; what the Home keeps of a build is its
 * description, recorded before any version names it.
 */
import { randomUUID } from "node:crypto";
import { OpensteerError, raisedBeforeEffect, type UserId } from "@opensteer/core";
import {
  pluginListLimit,
  type PluginHostCode,
  type PluginHostStore,
  type PluginStore,
} from "@opensteer/database";
import {
  description as descriptionSchema,
  type Description,
} from "@opensteer/plugin-host/protocol";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import type { EngineAccountMetadata, PluginCaller, SandboxFiles } from "../engine-protocol.js";
import { invalidPublication } from "../parts/sandbox-part.js";
import type { PluginService } from "../plugin-service.js";
import { PluginAccounts } from "./host-accounts.js";
import type { HostBuildFiles } from "./host-builds.js";
import type { PluginHostClient } from "./host-client.js";
import { checkHostDescription } from "./host-description.js";
import { PluginHostError } from "./host-error.js";
import type { HostGrants } from "./host-grants.js";
import type { HostSettings } from "./host-settings.js";
import { hostCompileInput, hostSourceFiles } from "./host-source.js";

const personal: PluginCaller = { caller: "personal", mode: "automatic" };
type Links = EngineAccountMetadata["links"];
type Engine = Pick<PluginService, "installed" | "unlinkAccount" | "accountList">;

/** A compiled build, stored, with what it declares. */
export interface HostBuilt {
  readonly code: PluginHostCode;
  readonly description: Description;
  readonly warnings: readonly string[];
}

export interface HostPartOptions {
  readonly client: Pick<
    PluginHostClient,
    "compile" | "prepare" | "activate" | "accountEvent" | "remove"
  >;
  /** Whether the host process runs now; a removal swept at start waits for it. */
  readonly running: () => boolean;
  readonly builds: Pick<
    HostBuildFiles,
    "putBuild" | "putSource" | "readSource" | "markPrepared" | "preparedPlugins" | "clearPrepared"
  >;
  readonly store: Pick<PluginHostStore, "recordBuild" | "build">;
  readonly plugins: Pick<PluginStore, "get" | "inventoryPage" | "versions">;
  readonly settings: Pick<HostSettings, "generate">;
  readonly grants: Pick<HostGrants, "issue" | "background" | "endBackground">;
  /** The plugin engine, which keeps every plugin's linked accounts. */
  readonly engine: Engine;
  /**
   * The agent surface's listing of each plugin's tools: taken again after an activation or a link
   * change, forgotten on removal. It runs inside this part's per-plugin queue, so it never waits
   * on an activation or a link change of its own.
   */
  readonly listing: {
    refresh(owner: UserId, pluginId: string): Promise<void>;
    forget(pluginId: string): void;
  };
  /** Follow-up work that failed after its command's effect settled. */
  readonly onError: (error: unknown) => void;
}

/** A host failure as the command that met it reports it. */
export function hostPartError(error: unknown, refusal?: (message: string) => string): never {
  if (!(error instanceof PluginHostError)) throw error;
  switch (error.kind) {
    case "not-started":
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "conflict",
          reason: "plugin-host-unavailable",
          message: `The plugin host is unavailable: ${error.message}`.slice(0, 1_000),
        }),
      );
    case "interrupted":
      throw new OperationOutcomeUnknown(error.message);
    default:
      throw new OpensteerError({
        code: refusal ? "bad_request" : "conflict",
        message: (refusal ? refusal(error.message) : error.message).slice(0, 1_800),
      });
  }
}

/** A plugin's account owner as the plugin sees it. */
const accountOwner = (scope: "app" | "user", ownerId: string) =>
  scope === "user" ? { kind: "user" as const, userId: ownerId } : { kind: "app" as const };

export class HostPart {
  readonly #options: HostPartOptions;
  /** One activation at a time per plugin, each reading the registry when it starts. */
  readonly #queue = new KeyedMutationQueue();
  /** The build each plugin's host was last brought to while this Home runs. */
  readonly #activated = new Map<string, string>();
  /** Plugins a publish of this Home prepared and has not yet committed or abandoned. */
  readonly #unsettled = new Set<string>();

  constructor(options: HostPartOptions) {
    this.#options = options;
  }

  /** Compiles a source and stores its build and the source itself, refusing what it may not run. */
  async build(files: SandboxFiles["files"], signal?: AbortSignal): Promise<HostBuilt> {
    const input = hostCompileInput(files);
    const compiled = await this.#options.client
      .compile(input, signal)
      .catch((error: unknown) => hostPartError(error));
    if (!compiled.ok) throw invalidPublication(compiled.error.slice(0, 1_800));
    checkHostDescription(compiled.description);
    await this.#options.builds.putBuild(compiled.digest, compiled.bundle);
    const sourceDigest = await this.#options.builds.putSource(input);
    return {
      code: {
        build: compiled.digest,
        sourceDigest,
        appsVersion: compiled.description.appsVersion,
        effectVersion: compiled.description.effectVersion,
        contractVersion: compiled.description.contractVersion,
        bytes: compiled.bytes,
      },
      description: compiled.description,
      warnings: compiled.warnings,
    };
  }

  /**
   * Describes `build` and runs its new migrations on the plugin's database, then records the
   * build. Migrations only move forward: the host refuses a build that changes a migration the
   * database ran or adds one numbered below it, and a build without the database's newest ones
   * runs beside their schema.
   */
  prepare(owner: UserId, pluginId: string, build: string, signal?: AbortSignal) {
    return this.#queue.run(pluginId, async () => {
      // Data for a plugin no committed version names is noted first: if this Home stops before
      // a version commits, the host's next start deletes it.
      const named = (await this.#options.plugins.versions(owner, pluginId, true)).some(
        (version) => version.host,
      );
      if (!named) {
        this.#unsettled.add(pluginId);
        await this.#options.builds.markPrepared(pluginId);
      }
      const { invocation, release } = this.#options.grants.issue({
        ownerId: owner,
        plugin: pluginId,
        build,
        caller: null,
        purpose: "hook",
        slots: [],
        links: [],
      });
      let prepared;
      try {
        prepared = await this.#options.client
          .prepare(pluginId, build, invocation.id, signal)
          .catch((error: unknown) =>
            hostPartError(
              error,
              (message) => `This version cannot run on the plugin's data. ${message}`,
            ),
          );
      } finally {
        release();
      }
      checkHostDescription(prepared.description);
      await this.#options.store.recordBuild(build, prepared.description);
      return prepared;
    });
  }

  /**
   * Brings the plugin's host to the version the registry has active: its generated settings, its
   * background invocation, the build its alarms run, its tools listed, and each linked account
   * offered to the new build's link hooks. Idempotent, so a publish or activation whose reply was
   * lost repeats it, as does the host's next start.
   */
  activate(
    owner: UserId,
    pluginId: string,
    options: { readonly unlessCurrent?: boolean } = {},
  ): Promise<void> {
    return this.#queue.run(pluginId, async () => {
      const active = await this.#active(owner, pluginId);
      if (!active) return;
      await this.#settled(pluginId);
      const { code, description, accountsOnly } = active;
      if (options.unlessCurrent && this.#activated.get(pluginId) === code.build) return;
      await this.#options.settings.generate(pluginId, description);
      // The engine hides the slots a new declaration dropped but keeps their links; unlink them.
      if (accountsOnly) await PluginAccounts.reconcile(this.#options.engine, pluginId);
      const links = await this.#links(pluginId, description);
      const { invocation } = this.#options.grants.background({
        ownerId: owner,
        plugin: pluginId,
        build: code.build,
        slots: description.accounts,
        links,
      });
      await this.#options.client
        .activate(pluginId, code.build, invocation.id)
        .catch((error: unknown) => hostPartError(error));
      this.#activated.set(pluginId, code.build);
      if (description.hooks?.onLink)
        for (const link of links.filter(({ current }) => current))
          await this.#event(owner, pluginId, code.build, description, links, "deploy", link);
      await this.#options.listing.refresh(owner, pluginId).catch(this.#options.onError);
    });
  }

  /**
   * Activates every host plugin this Home has not yet brought to its active build: after the
   * Home starts, the host holds no live background invocation, and an activation a crash cut
   * short left the host on the build before.
   */
  async reconcile(owner: UserId): Promise<void> {
    const { items } = await this.#options.plugins.inventoryPage(owner, { limit: pluginListLimit });
    for (const item of items.filter(({ host }) => host))
      await this.activate(owner, item.id, { unlessCurrent: true }).catch(this.#options.onError);
    for (const pluginId of await this.#options.builds.preparedPlugins())
      await this.#abandoned(owner, pluginId).catch(this.#options.onError);
  }

  /**
   * Deletes the data a publish prepared for a plugin whose version never committed, once no
   * publish of this Home still holds it. Data a committed version names stays.
   */
  #abandoned(owner: UserId, pluginId: string): Promise<void> {
    return this.#queue.run(pluginId, async () => {
      if (this.#unsettled.has(pluginId)) return;
      const named = (await this.#options.plugins.versions(owner, pluginId, true)).some(
        (version) => version.host,
      );
      if (!named)
        await this.#options.client.remove(pluginId).catch((error: unknown) => hostPartError(error));
      await this.#options.builds.clearPrepared(pluginId);
    });
  }

  async #settled(pluginId: string) {
    this.#unsettled.delete(pluginId);
    await this.#options.builds.clearPrepared(pluginId);
  }

  /**
   * After a link changes: the background invocation is reissued with the plugin's links now,
   * the tools are listed again, and each account just linked to `requirement` is offered to the
   * build's link hooks. A hook's failure is reported, never undoes the link.
   */
  accountsChanged(
    owner: UserId,
    pluginId: string,
    linked?: { readonly requirement: string; readonly scope: "app" | "user" },
  ): Promise<void> {
    return this.#queue.run(pluginId, async () => {
      const active = await this.#active(owner, pluginId);
      if (!active) return;
      const { code, description } = active;
      const links = await this.#links(pluginId, description);
      if (this.#activated.get(pluginId) === code.build)
        this.#options.grants.background({
          ownerId: owner,
          plugin: pluginId,
          build: code.build,
          slots: description.accounts,
          links,
        });
      if (linked && description.hooks?.onLink)
        for (const link of links)
          if (
            link.current &&
            link.requirement === linked.requirement &&
            link.scope === linked.scope
          )
            await this.#event(owner, pluginId, code.build, description, links, "link", link);
      await this.#options.listing.refresh(owner, pluginId).catch(this.#options.onError);
    });
  }

  /** Before an account is unlinked: the build's unlink hooks run while its token still works. */
  unlinking(
    owner: UserId,
    pluginId: string,
    link: {
      readonly requirement: string;
      readonly scope: "app" | "user";
      readonly account: string;
    },
  ): Promise<void> {
    return this.#queue.run(pluginId, async () => {
      const active = await this.#active(owner, pluginId);
      if (!active?.description.hooks?.onUnlink) return;
      const { code, description } = active;
      const links = await this.#links(pluginId, description);
      const current = links.find(
        (entry) =>
          entry.current &&
          entry.account === link.account &&
          entry.requirement === link.requirement &&
          entry.scope === link.scope,
      );
      if (current)
        await this.#event(owner, pluginId, code.build, description, links, "unlink", current);
    });
  }

  /** The source a host version was built from, as files; undefined for a version without one. */
  async source(owner: UserId, pluginId: string, version?: number) {
    const record = await this.#options.plugins.get(owner, pluginId, version);
    const code = record?.version?.host;
    if (!code) return undefined;
    const source = await this.#options.builds.readSource(code.sourceDigest);
    if (!source)
      throw new OpensteerError({
        code: "not_found",
        message: "This version's source is no longer stored. Export another version.",
      });
    return hostSourceFiles(source);
  }

  /**
   * Deletes everything the host keeps for the plugin: its database, files and alarm. With
   * `start: false` it does nothing while the host is stopped and answers false, so a removal
   * swept at the Home's start does not start the host; it finishes when the host next runs.
   */
  async remove(pluginId: string, options: { readonly start: boolean }): Promise<boolean> {
    if (!options.start && !this.#options.running()) {
      this.#unsettled.delete(pluginId);
      return false;
    }
    return this.#queue.run(pluginId, async () => {
      this.#options.grants.endBackground(pluginId);
      this.#activated.delete(pluginId);
      this.#options.listing.forget(pluginId);
      try {
        await this.#options.client.remove(pluginId).catch((error: unknown) => hostPartError(error));
        await this.#options.builds.clearPrepared(pluginId);
      } finally {
        // A removal that failed leaves the note for the host's next start to finish.
        this.#unsettled.delete(pluginId);
      }
      return true;
    });
  }

  async #active(owner: UserId, pluginId: string) {
    const record = await this.#options.plugins.get(owner, pluginId);
    const code = record?.version?.host;
    if (!code) return undefined;
    const stored = await this.#options.store.build(code.build);
    if (!stored) throw new Error("The plugin's active build has no recorded description");
    return {
      code,
      description: descriptionSchema.parse(stored),
      accountsOnly: record.version?.sandbox?.accountsOnly === true,
    };
  }

  async #links(pluginId: string, description: Description): Promise<Links> {
    if (!description.accounts.length) return [];
    const [installed] = await this.#options.engine.installed({ plugins: [pluginId] }, personal);
    return installed?.plugin.id === pluginId ? installed.links : [];
  }

  /** Delivers one account event to the build's hooks, under an invocation of its own. */
  async #event(
    owner: UserId,
    pluginId: string,
    build: string,
    description: Description,
    links: Links,
    cause: "link" | "deploy" | "unlink",
    link: Links[number],
  ) {
    const { invocation, release } = this.#options.grants.issue({
      ownerId: owner,
      plugin: pluginId,
      build,
      caller: null,
      purpose: "hook",
      slots: description.accounts,
      links,
    });
    try {
      const { accounts } = await this.#options.engine.accountList(
        { plugin: pluginId, requirement: link.requirement, scope: link.scope },
        personal,
      );
      const answer = await this.#options.client.accountEvent(
        pluginId,
        {
          build,
          event: {
            id: randomUUID(),
            kind: cause === "unlink" ? "unlinking" : "linked",
            cause,
            account: {
              name: link.requirement,
              owner: accountOwner(link.scope, owner),
              accountId: link.account,
              label: accounts.find(({ account }) => account === link.account)?.label ?? "",
              externalId: null,
            },
            invocation: invocation.id,
          },
        },
        invocation.id,
      );
      if (!answer.ok)
        this.#options.onError(
          new Error(`The plugin's account hook failed: ${answer.error.message}`.slice(0, 1_000)),
        );
    } catch (error) {
      this.#options.onError(error);
    } finally {
      release();
    }
  }
}
