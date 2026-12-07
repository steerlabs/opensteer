import { OpensteerError, type UserId } from "@opensteer/core";
import type { PluginStore } from "@opensteer/database";
import { packageFile } from "@opensteer/plugin-engine-app-templates";
import type { PluginChange } from "@opensteer/protocol";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";
import { defaultPluginSources } from "./default-plugin-source.js";
import type { SandboxFiles } from "./engine-protocol.js";
import type { SandboxInstall, SandboxPart } from "./parts/sandbox-part.js";

export interface DefaultPlugin {
  readonly key: string;
  readonly name: string;
  readonly files: SandboxFiles["files"];
}

/** A plugin the Home installs once, from its source in `apps/host/default-plugins/<key>`. */
export function defaultPlugin(key: string, name: string): DefaultPlugin {
  const files = defaultPluginSources[key];
  if (!files) throw new Error(`This Host carries no source for the default plugin "${key}".`);
  return {
    key,
    name,
    files: files.map((file) => {
      if (file.path !== "package.json") return file;
      // Like every app the Host generates, it declares the exact `apps` release this Host links.
      const manifest = JSON.parse(file.content) as {
        readonly name: string;
        readonly dependencies?: Readonly<Record<string, string>>;
      };
      return packageFile(manifest.name, manifest.dependencies);
    }),
  };
}

interface DefaultPluginSeederOptions {
  readonly defaultPlugins: readonly DefaultPlugin[];
  readonly plugins: Pick<
    PluginStore,
    "defaultPluginSettings" | "adoptDefaultPlugin" | "reserve" | "published" | "remove"
  >;
  readonly sandbox: Pick<SandboxPart, "install">;
  readonly changed: (owner: UserId, change: PluginChange) => void;
  readonly onError: (error: unknown) => void;
}

type Outcome = "settled" | "waiting" | "retry";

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
        if (
          Object.hasOwn(recorded, plugin.key) ||
          (await plugins.adoptDefaultPlugin(ownerId, plugin.key))
        )
          continue;
        if (!(await this.#install(ownerId, plugin))) outcome = "waiting";
      }
      this.#settled = outcome === "settled";
      return outcome;
    } catch (error) {
      onError(error);
      return "retry";
    }
  }

  async #install(ownerId: UserId, plugin: DefaultPlugin): Promise<boolean> {
    const { plugins, sandbox, changed, onError } = this.#options;
    const key = {
      ownerId,
      callerKey: "home:default-plugins",
      publishKey: plugin.key,
      command: "plugins.install",
    };
    const reservation = await plugins.reserve({
      ...key,
      name: plugin.name,
      namespace: plugin.key,
      source: { origin: "default" },
    });
    if (reservation.kind === "replay") return true;
    const { pluginId, nextVersion } = reservation;
    let installed: SandboxInstall | undefined;
    try {
      installed = await sandbox.install({
        source: { kind: "files", files: plugin.files },
        name: plugin.name,
        key: JSON.stringify([key.callerKey, key.command, key.publishKey]),
        commit: {
          ...key,
          pluginId,
          nextVersion,
          name: plugin.name,
          defaultPlugin: plugin.key,
        },
        publisher: { subject: { kind: "person" }, homeSource: false },
        signal: this.#closing.signal,
      });
    } catch (error) {
      // The version and ledger may have committed even if the engine lost its reply.
      if (!(await plugins.published(key))) {
        await plugins.remove(ownerId, pluginId, { draft: true });
        if (error instanceof OpensteerError && error.reason === "plugin-engine-unavailable")
          return false;
        throw error;
      }
    }
    if (installed?.status === "build-error") {
      await plugins.remove(ownerId, pluginId, { draft: true });
      onError(
        new Error(`Could not build default plugin "${plugin.key}"`, { cause: installed.error }),
      );
      return false;
    }
    changed(ownerId, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    return true;
  }
}
