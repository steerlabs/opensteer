import { hiddenTarget, OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import { z } from "zod";
import { confirmedCommandFailure } from "../../commands/command-effect.js";
import {
  isHomeRefusal,
  pluginAccountsChanged,
  pluginComputerStoppedMessage,
  pluginComputerStoppedReason,
  PluginServiceError,
  pluginServerUnreachable,
  type PluginCaller,
  type SandboxCommit,
  type SandboxFiles,
  type SandboxPublication,
} from "../engine-protocol.js";
import type { PluginService } from "../plugin-service.js";

/** The person's own authority over their plugins: the engine's owner, never a client's word. */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };

/** What an install builds from: a folder's or a catalog document's files, or an address to wrap. */
export type SandboxSource =
  | SandboxFiles
  | {
      readonly kind: "mcp" | "openapi" | "graphql";
      readonly url: string;
      readonly name: string;
      /** An MCP server that takes one bearer token, which the company provides. */
      readonly bearer?: true;
      /** The company gives it: where on a private network it may go, if anywhere. */
      readonly privateOrigins?: string[];
    };

export interface SandboxSourceFiles {
  readonly files: SandboxFiles["files"];
  /** Whether they hold the sandbox's own page, `ui/index.html`. */
  readonly page: boolean;
}

export function sandboxSourceFiles(files: SandboxFiles["files"]): SandboxSourceFiles {
  return { files, page: files.some(({ path }) => path === "ui/index.html") };
}

export type SandboxInstall =
  | { readonly status: "installed"; readonly warnings?: readonly string[] }
  | { readonly status: "build-error"; readonly error: Readonly<Record<string, unknown>> }
  /** With `keepsAccounts`: an account linked now would need linking again. Nothing changed. */
  | { readonly status: "needs-sign-in" };

export interface SandboxPartOptions {
  readonly service: Pick<PluginService, "install" | "activate" | "remove">;
  /** Reads a sandbox's source folder inside Agent home; a Home without one has no sandbox. */
  readonly folder?: (directory: string) => Promise<SandboxFiles>;
}

const engineRefusals = new Map<
  string,
  { readonly message?: string; readonly reason?: string; readonly confirmed: boolean }
>([
  // The saved copy and declaration are checked before a scheduling write. A revision conflict
  // rolls back the transaction that would have changed the next firing.
  [
    "ScheduleNotFound",
    {
      message: "That schedule copy is unavailable. Check the plugin's schedules.",
      confirmed: true,
    },
  ],
  [
    "ScheduleConflict",
    {
      message: "The schedule is off, already running, or changed. Check its settings.",
      confirmed: true,
    },
  ],
  // The SDK validates the fields before saving the account or its credentials.
  ["AccountFieldsInvalid", { reason: "plugin-key-invalid", confirmed: true }],
  [pluginServerUnreachable, { reason: "plugin-unreachable", confirmed: false }],
  // Removal checks for live subscriptions and runs in its transaction, before hiding the plugin.
  [
    "AppWebhooksActive",
    {
      message: "Remove this plugin's webhook subscriptions before removing the plugin.",
      reason: "plugin-webhooks-active",
      confirmed: true,
    },
  ],
  [
    "AppWorkflowsActive",
    {
      message: "Stop this plugin's workflow runs before removing the plugin.",
      reason: "plugin-workflows-active",
      confirmed: true,
    },
  ],
  // A version refusal can follow a server stop or migration work. Keep its message and leave the
  // command's outcome uncertain.
  [
    "VersionBuildFailed",
    {
      message:
        "That older version isn't compatible with this plugin's data, so it can't be restored. The current version is still active.",
      reason: "plugin-version-incompatible",
      confirmed: false,
    },
  ],
  [
    "AppVersionChanged",
    {
      message: "Another change to this plugin finished first. Try again.",
      reason: "plugin-version-changed",
      confirmed: false,
    },
  ],
]);

/** Preserve the engine's typed evidence separately from a lost or interrupted reply. */
export function hostError(error: unknown): never {
  if (error instanceof PluginServiceError) {
    if (error.tag === "PluginBindingUnavailable")
      throw raisedBeforeEffect(hiddenTarget("That item is unavailable.", "not_found"));
    if (isHomeRefusal(error.tag))
      throw raisedBeforeEffect(
        new OpensteerError({ code: "forbidden", reason: error.tag, message: error.message }),
      );
    if (error.tag === "PluginVersionChanged")
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "conflict",
          reason: "plugin-version-changed",
          message: error.message,
        }),
      );
    if (error.tag === pluginComputerStoppedReason)
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "conflict",
          reason: "computer-stopped",
          message: pluginComputerStoppedMessage,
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
    const refusal = error.tag === undefined ? undefined : engineRefusals.get(error.tag);
    const failure = new OpensteerError({
      code,
      message:
        refusal?.message ?? (error.message.slice(0, 1_000) || "The plugin engine refused this."),
      reason:
        refusal?.reason ??
        (error.code === "unavailable" ? "plugin-engine-unavailable" : `plugin-${error.code}`),
    });
    if (error.code === "engine" && refusal?.confirmed) throw confirmedCommandFailure(failure);
    throw failure;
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
  async source(directory: string): Promise<SandboxSourceFiles> {
    if (!this.#options.folder)
      throw new OpensteerError({ code: "not_found", message: "Folder not found" });
    return sandboxSourceFiles((await this.#options.folder(directory)).files);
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
    /** Reviewed upstream; without it, code an agent or the person gave. */
    readonly author?: "catalog";
    readonly keepsAccounts?: true;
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
              ...(input.author ? { author: input.author } : {}),
              ...(input.keepsAccounts ? { keepsAccounts: true } : {}),
              key: input.key,
              publication,
            }
          : { ...source, key: input.key, publication },
        owner,
        input.signal,
        input.readmit,
      )
      .catch((error: unknown) =>
        error instanceof PluginServiceError && error.tag === pluginAccountsChanged
          ? { status: "needs-sign-in" as const }
          : hostError(error),
      );
    if (result.status === "needs-sign-in") return result;
    return result.status === "installed"
      ? { status: "installed", ...(result.warnings ? { warnings: result.warnings } : {}) }
      : { status: "build-error", error: result.error };
  }

  /** Makes a recorded sandbox version active; the registry follows in the same transaction. */
  async activate(input: {
    readonly pluginId: string;
    readonly deploymentId: string;
    readonly expectedVersion: number;
    readonly publisher: SandboxPublication["publisher"];
    readonly readmit?: () => Promise<void>;
  }): Promise<void> {
    await this.#options.service
      .activate(
        {
          plugin: input.pluginId,
          version: input.deploymentId,
          expectedVersion: input.expectedVersion,
          publisher: input.publisher,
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
  async remove(
    pluginId: string,
    readmit?: () => Promise<void>,
    /** Its schedules, webhooks and workflow runs end first, instead of keeping it. */
    stopWork?: true,
  ): Promise<void> {
    await this.#options.service
      .remove({ plugin: pluginId, ...(stopWork ? { stopWork } : {}) }, owner, undefined, readmit)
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
