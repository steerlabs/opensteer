import { createHash } from "node:crypto";
import { OpensteerError, type UserId } from "@opensteer/core";
import { isHomeWorkWaiting, type DefaultPluginRecord, type PluginStore } from "@opensteer/database";
import { packageFile } from "@opensteer/plugin-engine-app-templates";
import type { PluginCatalogEntryView } from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";
import { defaultPluginSources } from "./default-plugin-source.js";
import type { SandboxFiles } from "./engine-protocol.js";
import type { PluginPublisher } from "./plugin-publisher.js";

export interface DefaultPlugin {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  /** What the catalog lists it by while the person does not have it. */
  readonly catalogId: string;
  readonly files: SandboxFiles["files"];
  /** The SHA-256 of its files: a Home that installed another source has a newer one to install. */
  readonly digest: string;
}

/** A plugin the Home installs and keeps current, from its source in `apps/host/default-plugins/<key>`. */
export function defaultPlugin(key: string, name: string, description: string): DefaultPlugin {
  const source = defaultPluginSources[key];
  if (!source) throw new Error(`This Host carries no source for the default plugin "${key}".`);
  return shippedPlugin(
    { key, name, description },
    source.map((file) => {
      if (file.path !== "package.json") return file;
      // Like every app the Host generates, it declares the exact `apps` release this Host links.
      const manifest = JSON.parse(file.content) as {
        readonly name: string;
        readonly dependencies?: Readonly<Record<string, string>>;
      };
      return packageFile(manifest.name, manifest.dependencies);
    }),
  );
}

export function shippedPlugin(
  plugin: Pick<DefaultPlugin, "key" | "name" | "description">,
  files: SandboxFiles["files"],
): DefaultPlugin {
  return {
    ...plugin,
    catalogId: `default:${plugin.key}`,
    files,
    digest: createHash("sha256").update(canonicalJson(files)).digest("hex"),
  };
}

/** The defaults the person does not have, which they or an agent install again from the catalog. */
export async function defaultCatalog(
  defaults: readonly DefaultPlugin[],
  plugins: Pick<PluginStore, "installedDefaults">,
  owner: UserId,
  search?: string,
): Promise<DefaultPlugin[]> {
  if (defaults.length === 0) return [];
  const installed = await plugins.installedDefaults(owner);
  const term = search?.trim().toLocaleLowerCase();
  return defaults.filter(
    ({ key, name, description }) =>
      !installed.has(key) &&
      (!term || `${name}\n${description}`.toLocaleLowerCase().includes(term)),
  );
}

export function defaultCatalogEntry(plugin: DefaultPlugin): PluginCatalogEntryView {
  return {
    id: plugin.catalogId,
    name: plugin.name,
    description: plugin.description,
    icon: null,
    iconRef: null,
    auth: [],
    installed: false,
  };
}

interface DefaultPluginSeederOptions {
  readonly defaultPlugins: readonly DefaultPlugin[];
  readonly plugins: Pick<PluginStore, "defaultPluginSettings" | "get">;
  readonly publisher: Pick<PluginPublisher, "publish">;
  readonly onError: (error: unknown) => void;
}

type Outcome = "settled" | "waiting" | "retry";

/**
 * Installs each default the Home ships and updates one nobody changed, through the publisher.
 * Personal settings record what the Home installed: a removed default stays removed, and a
 * version the person or an agent published stays theirs.
 */
export class DefaultPluginSeeder {
  readonly #options: DefaultPluginSeederOptions;
  readonly #drain: DeadlineDrain;
  readonly #closing = new AbortController();
  #settled: boolean;

  constructor(options: DefaultPluginSeederOptions) {
    this.#options = options;
    this.#settled = options.defaultPlugins.length === 0;
    this.#drain = new DeadlineDrain({
      drain: async () => ((await this.reconcile()) === "retry" ? retryWithBackoff : null),
      onError: options.onError,
    });
  }

  get settled(): boolean {
    return this.#settled;
  }

  wake(): void {
    if (!this.#settled) this.#drain.wake();
  }

  async idle(): Promise<void> {
    await this.#drain.settled();
  }

  close(): Promise<void> {
    this.#closing.abort();
    return this.#drain.close();
  }

  async reconcile(): Promise<Outcome> {
    if (this.#settled) return "settled";
    const { defaultPlugins, plugins, onError } = this.#options;
    try {
      const settings = await plugins.defaultPluginSettings();
      if (!settings) return "waiting";
      const { ownerId, defaultPlugins: recorded } = settings;
      let outcome: Outcome = "settled";
      for (const plugin of defaultPlugins) {
        const entry = recorded[plugin.key];
        if (entry?.digest === plugin.digest) continue;
        // Removed, or the person or an agent published a version of their own since.
        if (entry && (await plugins.get(ownerId, entry.pluginId))?.activeVersion !== entry.version)
          continue;
        if (!(await this.#publish(ownerId, plugin, entry))) outcome = "waiting";
      }
      this.#settled = outcome === "settled";
      return outcome;
    } catch (error) {
      onError(error);
      return "retry";
    }
  }

  /** False when the engine can't build it now, which waits for the next wake. */
  async #publish(owner: UserId, plugin: DefaultPlugin, entry?: DefaultPluginRecord) {
    try {
      await this.#options.publisher.publish(
        { owner, signal: this.#closing.signal },
        {
          type: "plugins.publish",
          ...(entry ? { pluginId: entry.pluginId } : {}),
          name: plugin.name,
          parts: {},
          // One publish for each step from the version the Home installed to the source it ships.
          idempotencyKey: `default:${plugin.key}:${entry?.version ?? 0}:${plugin.digest}`,
        },
        { files: plugin.files, defaultPlugin: { key: plugin.key, digest: plugin.digest } },
      );
      return true;
    } catch (error) {
      // Work held by a lease or a move is woken by the main computer.
      if (isHomeWorkWaiting(error)) return false;
      if (!(error instanceof OpensteerError)) throw error;
      if (error.reason === "plugin-engine-unavailable") return false;
      // A source this Host ships that does not build.
      if (error.code !== "bad_request") throw error;
      this.#options.onError(
        new Error(`Could not build default plugin "${plugin.key}"`, { cause: error }),
      );
      return false;
    }
  }
}
