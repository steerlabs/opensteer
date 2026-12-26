import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import { DeploymentCatalogSchema } from "@opensteer/client/connections";
import { ProtectedAuthStateSchema } from "@opensteer/client/auth";
import {
  readPrivateFileText,
  replacePrivateFileAtomically,
} from "@opensteer/shared/atomicPrivateFile";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { lstat, rename, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  desktopDeploymentPaths,
  desktopDeploymentCatalogPath,
  desktopNativeAuthSecretsPath,
} from "../app/application-paths.js";
import {
  ProtectedJsonFile,
  type DesktopSecretCryptography,
} from "../secrets/protected-json-file.js";
import type { DesktopPrivateFilesystem } from "../secrets/desktop-private-files.js";

const JournalSchema = z.strictObject({
  version: z.literal(1),
  deploymentId: DeploymentIdSchema,
  resetId: z.uuid(),
  next: z.number().int().min(0).max(5),
  complete: z.boolean(),
});
type Journal = z.infer<typeof JournalSchema>;
export interface PersonalOldDataState {
  readonly kind: "old-data";
  readonly deploymentId: DeploymentId;
  readonly entries: readonly { readonly source: string; readonly destination: string }[];
}

/**
 * Sets this computer's own Opensteer aside: its folders and records move beside where they were,
 * and the records it shares with other places (the catalog of places and the saved sign-ins) are
 * written back without it. It never starts anything afterwards: once it is set aside this
 * computer has no Opensteer of its own, and only the person's choice makes another.
 *
 * Only the supervisor may call execute, after its existing shutdown has completed.
 */
export class PersonalDataReset {
  readonly #root: string;
  readonly #cryptography: DesktopSecretCryptography;
  readonly #privateFiles: DesktopPrivateFilesystem;
  readonly #queue = new MutationQueue();
  readonly #afterRename: ((index: number) => Promise<void>) | undefined;
  constructor(options: {
    dataDirectory: string;
    cryptography: DesktopSecretCryptography;
    /**
     * The writer every launch reads these records back through. The records written back here
     * go through it too, so they carry the protection that reader requires (on Windows, an
     * explicit access list that inherits nothing), never a plain file's.
     */
    privateFiles: DesktopPrivateFilesystem;
    afterRename?: (index: number) => Promise<void>;
  }) {
    this.#root = path.resolve(options.dataDirectory);
    this.#cryptography = options.cryptography;
    this.#privateFiles = options.privateFiles;
    this.#afterRename = options.afterRename;
  }

  async plan(deploymentId: DeploymentId): Promise<PersonalOldDataState> {
    const pending = await this.#read();
    const journal = pending ?? {
      version: 1 as const,
      deploymentId,
      resetId: randomUUID(),
      next: 0,
      complete: false,
    };
    if (journal.deploymentId !== deploymentId)
      throw new Error("Another Personal reset is pending.");
    return this.#plan(journal);
  }

  async pending(): Promise<PersonalOldDataState | null> {
    const journal = await this.#read();
    return journal ? this.#plan(journal) : null;
  }

  execute(plan: PersonalOldDataState): Promise<void> {
    return this.#queue.run(async () => {
      await this.#verifyParents();
      const existing = await this.#read();
      const resetId = plan.entries[0]?.destination.split(".set-aside-")[1];
      const journal =
        existing ??
        JournalSchema.parse({
          version: 1,
          deploymentId: plan.deploymentId,
          resetId,
          next: 0,
          complete: false,
        });
      if (JSON.stringify(this.#plan(journal)) !== JSON.stringify(plan))
        throw new Error("Personal reset plan changed.");
      // The durable intent precedes every rename; source/destination presence closes the crash window.
      await this.#write(journal);
      for (let index = journal.next; index < plan.entries.length; index++) {
        const entry = plan.entries[index]!;
        const source = await exists(entry.source);
        const destination = await exists(entry.destination);
        if (source && destination) throw new Error("Personal reset destination already exists.");
        if (source) {
          await rename(entry.source, entry.destination);
          await syncDirectory(path.dirname(entry.source));
          await this.#afterRename?.(index);
        }
        journal.next = index + 1;
        await this.#write(journal);
      }
      await this.#restoreOtherConnections(plan);
      // Finished: the record of it goes. It says nothing to any later launch.
      await rm(this.#journalPath(), { force: true });
      await syncDirectory(this.#root);
    });
  }

  #plan(journal: Journal): PersonalOldDataState {
    const paths = desktopDeploymentPaths(this.#root, journal.deploymentId);
    return {
      kind: "old-data",
      deploymentId: journal.deploymentId,
      entries: [
        paths.rootDirectory,
        paths.browserProfilesDirectory,
        desktopDeploymentCatalogPath(this.#root),
        desktopNativeAuthSecretsPath(this.#root),
        path.join(this.#root, "personal-deployment.v1.json"),
      ].map((source) => ({
        source,
        destination: `${source}.set-aside-${journal.resetId}`,
      })),
    };
  }

  async #restoreOtherConnections(plan: PersonalOldDataState): Promise<void> {
    const catalog = plan.entries[2]!;
    const content = await this.#text(catalog.destination);
    const decoded: unknown = content === undefined ? undefined : JSON.parse(content);
    if (
      typeof decoded === "object" &&
      decoded !== null &&
      "schemaVersion" in decoded &&
      decoded.schemaVersion === DeploymentCatalogSchema.shape.schemaVersion.value
    ) {
      const state = DeploymentCatalogSchema.parse(decoded);
      const deployments = state.deployments.filter(
        ({ authority }) => authority.document.deploymentId !== plan.deploymentId,
      );
      const selectedDeploymentId = deployments.some(
        ({ authority }) => authority.document.deploymentId === state.selectedDeploymentId,
      )
        ? state.selectedDeploymentId
        : (deployments[0]?.authority.document.deploymentId ?? null);
      await this.#privateFiles.writeFileAtomic(
        catalog.source,
        JSON.stringify(
          DeploymentCatalogSchema.parse({
            ...state,
            deployments,
            selectedDeploymentId,
            revision: state.revision + 1,
            updatedAt: new Date().toISOString(),
          }),
        ),
      );
    }
    const auth = plan.entries[3]!;
    const protectedFile = (filePath: string, privateFiles?: DesktopPrivateFilesystem) =>
      new ProtectedJsonFile({
        content: "critical",
        cryptography: this.#cryptography,
        filePath,
        maxFileBytes: 512 * 1024,
        maxPlaintextBytes: 384 * 1024,
        messages: {
          protectedState: "Desktop authorization state",
          protectedStore: "Desktop authorization store",
        },
        ...(privateFiles ? { privateFiles } : {}),
        schema: ProtectedAuthStateSchema,
      });
    const state = await protectedFile(auth.destination).read();
    if (state)
      await protectedFile(auth.source, this.#privateFiles).write({
        ...state,
        hosts: state.hosts.filter(({ deploymentId }) => deploymentId !== plan.deploymentId),
      });
  }

  async #verifyParents(): Promise<void> {
    for (const directory of [
      this.#root,
      path.join(this.#root, "deployments"),
      path.join(this.#root, "session"),
      path.join(this.#root, "session/browser-profiles"),
    ]) {
      if (await exists(directory)) {
        const metadata = await lstat(directory);
        if (!metadata.isDirectory() || metadata.isSymbolicLink())
          throw new Error("Personal reset requires real storage directories.");
      }
    }
  }
  #journalPath(): string {
    return path.join(this.#root, "personal-reset.v1.json");
  }
  async #text(file: string): Promise<string | undefined> {
    return readPrivateFileText(file, 1024 * 1024, {
      invalid: () => new Error("Personal reset state is invalid."),
      exposed: () => new Error("Personal reset state is not private."),
    });
  }
  /** The reset under way, if any. A finished one an earlier app left behind is no reset. */
  async #read(): Promise<Journal | null> {
    await this.#verifyParents();
    const content = await this.#text(this.#journalPath());
    if (content === undefined) return null;
    const journal = JournalSchema.parse(JSON.parse(content));
    return journal.complete ? null : journal;
  }
  #write(journal: Journal): Promise<void> {
    return replacePrivateFileAtomically(this.#journalPath(), JSON.stringify(journal));
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    const metadata = await lstat(file);
    if (metadata.isSymbolicLink()) throw new Error("Personal reset refuses symbolic links.");
    return true;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

export class PersonalOldDatabaseError extends Error {
  readonly deploymentId: DeploymentId | undefined;
  constructor(deploymentId?: DeploymentId) {
    super("This database belongs to an earlier Opensteer lineage. Start fresh to continue.");
    this.name = "PersonalOldDatabaseError";
    this.deploymentId = deploymentId;
  }
}

export function isOldDatabaseDiagnostic(diagnostic: string): boolean {
  return /(?:^|\n)MigrationLineageError: /u.test(diagnostic);
}

/** The data is good and a newer Opensteer opens it: never a reason to start fresh. */
export function isNewerDatabaseDiagnostic(diagnostic: string): boolean {
  return /(?:^|\n)NewerDatabaseError: /u.test(diagnostic);
}
