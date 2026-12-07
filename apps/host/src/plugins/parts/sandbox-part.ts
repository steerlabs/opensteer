import { OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import { z } from "zod";
import type {
  PluginCaller,
  PluginInput,
  SandboxCommit,
  SandboxPublication,
} from "../engine-protocol.js";
import type { PluginService } from "../plugin-service.js";

/** The person's own authority over their plugins: the engine's owner, never a client's word. */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };

type FilesSource = Extract<PluginInput<"install">, { readonly kind: "files" }>;
/** What an install builds from: a folder's files, a catalog entry, or an address to wrap. */
export type SandboxSource =
  | { readonly kind: "files"; readonly files: FilesSource["files"] }
  | { readonly kind: "catalog"; readonly id: string }
  | { readonly kind: "mcp" | "openapi" | "graphql"; readonly url: string; readonly name: string };

export type SandboxInstall =
  | { readonly status: "installed"; readonly warnings?: readonly string[] }
  | { readonly status: "build-error"; readonly error: Readonly<Record<string, unknown>> };

export interface SandboxPartOptions {
  readonly service: Pick<PluginService, "install" | "activate" | "remove">;
  /** Reads a sandbox's source folder inside Agent home; a Home without one has no sandbox. */
  readonly folder?: (directory: string) => Promise<FilesSource>;
  /** Says an engine refusal in the Home's words. */
  readonly mapError: (error: unknown) => never;
}

/**
 * The sandbox part of a plugin: TypeScript the plugin engine builds and runs in workerd on the
 * Home. The engine owns its build, storage, accounts and background work; this is only how a
 * publish, an activation and a removal reach it. Its version is committed to the Home's registry
 * inside the engine's own transaction (`appDeployed` in `engine-accounts.ts`).
 */
export class SandboxPart {
  readonly #options: SandboxPartOptions;
  constructor(options: SandboxPartOptions) {
    this.#options = options;
  }

  /** The folder's files, and whether they hold the sandbox's own page (`ui/index.html`). */
  async source(directory: string): Promise<{ files: FilesSource["files"]; page: boolean }> {
    if (!this.#options.folder)
      throw new OpensteerError({ code: "not_found", message: "Folder not found" });
    const { files } = await this.#options.folder(directory);
    return { files, page: files.some(({ path }) => path === "ui/index.html") };
  }

  /**
   * Builds the source and, in the transaction that makes it active, commits `commit` as the
   * plugin's next version. `readmit` runs in the Host just before that commit: what the asker
   * held may have narrowed while the build ran.
   */
  async install(input: {
    readonly source: SandboxSource;
    readonly name?: string;
    readonly key: string;
    readonly commit: SandboxCommit;
    readonly serverTools?: readonly string[];
    readonly readmit?: () => Promise<void>;
    readonly signal?: AbortSignal;
  }): Promise<SandboxInstall> {
    const publication: SandboxPublication = {
      commit: input.commit,
      ...(input.serverTools?.length ? { serverTools: [...input.serverTools] } : {}),
    };
    const { source } = input;
    const result = await this.#options.service
      .install(
        source.kind === "files"
          ? {
              kind: "files",
              files: source.files,
              ...(input.name ? { name: input.name } : {}),
              key: input.key,
              publication,
            }
          : source.kind === "catalog"
            ? { kind: "catalog", id: source.id, key: input.key, publication }
            : { ...source, key: input.key, publication },
        owner,
        input.signal,
        input.readmit,
      )
      .catch(this.#options.mapError);
    return result.status === "installed"
      ? { status: "installed", ...(result.warnings ? { warnings: result.warnings } : {}) }
      : { status: "build-error", error: result.error };
  }

  /** Makes a recorded sandbox version active; the registry follows in the same transaction. */
  async activate(input: {
    readonly pluginId: string;
    readonly deploymentId: string;
    readonly expectedVersion: number;
    readonly readmit?: () => Promise<void>;
  }): Promise<void> {
    await this.#options.service
      .activate(
        {
          plugin: input.pluginId,
          version: input.deploymentId,
          expectedVersion: input.expectedVersion,
        },
        owner,
        undefined,
        input.readmit,
      )
      .catch(this.#options.mapError);
  }

  /**
   * Removes the engine's app with its storage, and in the same transaction hides the plugin
   * (`appRemoving` in `engine-accounts.ts`): an engine refusal leaves the plugin as it was.
   */
  async remove(pluginId: string, readmit?: () => Promise<void>): Promise<void> {
    await this.#options.service
      .remove({ plugin: pluginId }, owner, undefined, readmit)
      .catch(this.#options.mapError);
  }
}

/** A build error's own words, kept short enough for a command result. */
export function buildErrorMessage(error: Readonly<Record<string, unknown>>, fallback: string) {
  return z.object({ message: z.string() }).safeParse(error).data?.message ?? fallback;
}

export function invalidPublication(message: string) {
  return raisedBeforeEffect(new OpensteerError({ code: "bad_request", message }));
}
