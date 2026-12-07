import { OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import { z } from "zod";
import {
  PluginServiceError,
  type PluginCaller,
  type SandboxCommit,
  type SandboxFiles,
  type SandboxPublication,
} from "../engine-protocol.js";
import type { PluginService } from "../plugin-service.js";

/** The person's own authority over their plugins: the engine's owner, never a client's word. */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };

/** What an install builds from: a folder's files, a catalog entry, or an address to wrap. */
export type SandboxSource =
  | SandboxFiles
  | { readonly kind: "catalog"; readonly id: string }
  | { readonly kind: "mcp" | "openapi" | "graphql"; readonly url: string; readonly name: string };

export type SandboxInstall =
  | { readonly status: "installed"; readonly warnings?: readonly string[] }
  | { readonly status: "build-error"; readonly error: Readonly<Record<string, unknown>> };

export interface SandboxPartOptions {
  readonly service: Pick<PluginService, "install" | "activate" | "remove">;
  /** Reads a sandbox's source folder inside Agent home; a Home without one has no sandbox. */
  readonly folder?: (directory: string) => Promise<SandboxFiles>;
}

/**
 * Engine refusals keep their meaning on the wire; an engine that is starting says so. Two expected
 * refusals of a version change are said plainly: a version whose migrations the plugin's data has
 * moved past (the activation's migration check, the only `VersionBuildFailed` that is thrown rather
 * than returned as a build error), and a change that lost to another one (`AppVersionChanged`).
 */
export function hostError(error: unknown): never {
  if (error instanceof PluginServiceError) {
    if (error.tag === "PluginBindingUnavailable")
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    if (error.tag === "PluginAuthorityChanged")
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "forbidden",
          reason: "authority-changed",
          message: error.message,
        }),
      );
    const code =
      error.code === "invalid"
        ? "bad_request"
        : error.code === "forbidden"
          ? "forbidden"
          : error.code === "cancelled" || error.code === "interrupted"
            ? "timeout"
            : "conflict";
    throw new OpensteerError({
      code,
      message:
        error.tag === "AppWebhooksActive"
          ? "Remove this plugin's webhook subscriptions before removing the plugin."
          : error.tag === "AppWorkflowsActive"
            ? "Stop this plugin's workflow runs before removing the plugin."
            : error.tag === "VersionBuildFailed"
              ? "That older version isn't compatible with this plugin's data, so it can't be restored. The current version is still active."
              : error.tag === "AppVersionChanged"
                ? "Another change to this plugin finished first. Try again."
                : error.message.slice(0, 1_000) || "The plugin engine refused this.",
      reason:
        error.tag === "AccountFieldsInvalid"
          ? "plugin-key-invalid"
          : error.tag === "AppWebhooksActive"
            ? "plugin-webhooks-active"
            : error.tag === "AppWorkflowsActive"
              ? "plugin-workflows-active"
              : error.tag === "VersionBuildFailed"
                ? "plugin-version-incompatible"
                : error.tag === "AppVersionChanged"
                  ? "plugin-version-changed"
                  : error.code === "unavailable"
                    ? "plugin-engine-unavailable"
                    : `plugin-${error.code}`,
    });
  }
  throw error;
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
  async source(directory: string): Promise<{ files: SandboxFiles["files"]; page: boolean }> {
    if (!this.#options.folder)
      throw new OpensteerError({ code: "not_found", message: "Folder not found" });
    const { files } = await this.#options.folder(directory);
    return { files, page: files.some(({ path }) => path === "ui/index.html") };
  }

  /**
   * Builds the source and, in the transaction that makes it active, commits `commit` as the
   * plugin's next version, admitting `publisher` once more there. `readmit` runs in the Host just
   * before the engine is asked: what the asker held may have narrowed since the publish was
   * admitted.
   */
  async install(input: {
    readonly source: SandboxSource;
    readonly name?: string;
    readonly key: string;
    readonly commit: SandboxCommit;
    readonly publisher: SandboxPublication["publisher"];
    readonly serverTools?: readonly string[];
    readonly readmit?: () => Promise<void>;
    readonly signal?: AbortSignal;
  }): Promise<SandboxInstall> {
    const publication: SandboxPublication = {
      commit: input.commit,
      publisher: input.publisher,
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
      .catch(hostError);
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
      .catch(hostError);
  }

  /**
   * Removes the engine's app with its storage, and in the same transaction hides the plugin
   * (`appRemoving` in `engine-accounts.ts`): an engine refusal leaves the plugin as it was.
   */
  async remove(pluginId: string, readmit?: () => Promise<void>): Promise<void> {
    await this.#options.service
      .remove({ plugin: pluginId }, owner, undefined, readmit)
      .catch(hostError);
  }
}

/** A build error's own words, kept short enough for a command result. */
export function buildErrorMessage(error: Readonly<Record<string, unknown>>, fallback: string) {
  return z.object({ message: z.string() }).safeParse(error).data?.message ?? fallback;
}

export function invalidPublication(message: string) {
  return raisedBeforeEffect(new OpensteerError({ code: "bad_request", message }));
}

/**
 * What an install that did not build tells the person. The detailed diagnostic can quote source
 * text: it goes in the approved receipt, and the log gets the engine's known stage and a fixed
 * sentence.
 */
export function installFailure(error: Readonly<Record<string, unknown>>): string {
  const stage = z
    .enum(["source", "dependencies", "compile", "declaration", "retain", "migrate"])
    .safeParse(error.stage).data;
  const imported = error.code === "invalid-openapi";
  console.warn("Plugin install failed", {
    stage: imported ? "openapi-import" : (stage ?? "build"),
    message: imported ? "The OpenAPI document did not compile." : "The plugin did not build.",
  });
  return buildErrorMessage(error, "The plugin did not build.").slice(0, 4_000);
}
