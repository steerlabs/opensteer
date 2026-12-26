import type { Stats } from "node:fs";
import { nodeErrorCode } from "@opensteer/shared/nodeError";

/**
 * The release as shipped cannot be used: an artifact is missing, it was built
 * for another Desktop or computer, or it is not what was signed. Anything else
 * the reader throws is the file system failing to read it (too many open
 * files, a full or failing disk), which can pass.
 */
export class PersonalRuntimeReleaseError extends Error {
  readonly kind: "incompatible" | "missing" | "tampered";

  constructor(kind: PersonalRuntimeReleaseError["kind"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PersonalRuntimeReleaseError";
    this.kind = kind;
  }
}

export const missing = (message: string, options?: ErrorOptions) =>
  new PersonalRuntimeReleaseError("missing", message, options);
export const incompatible = (message: string, options?: ErrorOptions) =>
  new PersonalRuntimeReleaseError("incompatible", message, options);
export const tampered = (message: string, options?: ErrorOptions) =>
  new PersonalRuntimeReleaseError("tampered", message, options);

/**
 * A path that is not there is an artifact missing from the release; any other
 * failure to look it up is the file system's, and passes on unchanged.
 */
export function absent(error: unknown, message: string): unknown {
  const code = nodeErrorCode(error);
  return code === "ENOENT" || code === "ENOTDIR" ? missing(message, { cause: error }) : error;
}

/** What a file is, by everything a change of it changes. */
export function artifactFingerprint(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.mode}`;
}

/** One file of a release, as its manifest names it. */
interface ArtifactToRead {
  readonly path: string;
  readonly label: string;
  readonly mustBeExecutable: boolean;
  /** Its start is wanted, which says what computer it is for. */
  readonly program: boolean;
}

/** What each `release-artifact-worker` of one check is given. */
export interface ArtifactCheck {
  readonly files: readonly ArtifactToRead[];
  /** The index of the next file none of them has taken: one Int32 they share. */
  readonly next: SharedArrayBuffer;
  readonly realDirectory: string;
}

export interface ReadArtifact {
  readonly index: number;
  readonly fingerprint: string;
  readonly header: Uint8Array | null;
  readonly sha256: string;
}

/** A worker's one message. An error reaches the main thread as its message and stack alone. */
export type ArtifactReport =
  | { readonly read: readonly ReadArtifact[] }
  | {
      readonly error: unknown;
      /** The rest of it: a release failure's `kind`, or what the file system said (`code`…). */
      readonly fields: Partial<PersonalRuntimeReleaseError> & Readonly<Record<string, unknown>>;
    };
