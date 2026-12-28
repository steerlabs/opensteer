import { createPublicKey, type KeyObject } from "node:crypto";
import { DeploymentIdSchema, DeploymentShapeSchema, HostInstanceIdSchema } from "@opensteer/core";
import { z } from "zod";

/** An archive's own identity: a new one for every export. */
export const ArchiveIdSchema = z.string().regex(/^arc_[0-9a-f-]{36}$/u);
export type ArchiveId = z.infer<typeof ArchiveIdSchema>;

/** The most public keys a Deployment keeps for verifying what earlier Hosts signed. */
export const maximumVerificationKeys = 64;

/** The Ed25519 public key a verification key holds; throws for anything else. */
export function verificationPublicKey(key: { readonly spki: string }): KeyObject {
  let parsed: KeyObject;
  try {
    parsed = createPublicKey({
      key: Buffer.from(key.spki, "base64url"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new TypeError("A verification key is not a public key");
  }
  if (parsed.asymmetricKeyType !== "ed25519")
    throw new TypeError("A verification key is not an Ed25519 public key");
  return parsed;
}

/**
 * A public key a Host signed long-lived credentials with (an OAuth `client_id`). Only the public
 * half ever leaves a computer; a Host's private keys never go into an archive.
 */
export const VerificationKeySchema = z
  .strictObject({
    algorithm: z.literal("Ed25519"),
    /** DER SubjectPublicKeyInfo, base64url. */
    spki: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .max(1_024),
  })
  .refine((key) => {
    try {
      verificationPublicKey(key);
      return true;
    } catch {
      return false;
    }
  }, "Not an Ed25519 public key");
export type VerificationKey = z.infer<typeof VerificationKeySchema>;

/**
 * The complete set a Host verifies with: every key an Ed25519 public key, each once, and no more
 * than the bound, so a restored list can neither stop a Host from starting nor slow every check.
 */
export function verificationKeySet(
  keys: readonly { readonly algorithm: string; readonly spki: string }[],
): VerificationKey[] {
  const unique = new Map<string, VerificationKey>();
  for (const key of keys) {
    const parsed = VerificationKeySchema.safeParse(key);
    if (!parsed.success) throw new TypeError("A verification key is not an Ed25519 public key");
    unique.set(parsed.data.spki, parsed.data);
  }
  if (unique.size > maximumVerificationKeys)
    throw new TypeError(`A Deployment keeps at most ${maximumVerificationKeys} verification keys`);
  return [...unique.values()];
}

/**
 * The file trees an archive carries, by logical name. A logical name never says where a tree lived
 * on its computer: each computer resolves it to its own directory.
 */
export const archiveTreeRoots = [
  "host/plugins",
  "host/attachments",
  "host/apps",
  "host/media-blobs",
  "host/output-images",
  "host/ui-builds",
  "agent-home",
] as const;
export type ArchiveTreeRoot = (typeof archiveTreeRoots)[number];
/**
 * One more tree of the copy `host`, for a target that takes it (`copyDatabaseHeader`): the database
 * as it was once, and what each look after that found changed. No archive carries it as a tree.
 */
export const copiedDatabaseRoot = "host/database";
export type CopiedTreeRoot = ArchiveTreeRoot | typeof copiedDatabaseRoot;

/** The copies a move makes of an Opensteer's trees: each goes to the computer that keeps it. */
export const archiveCopies = ["host", "agent-home"] as const;
export type ArchiveCopy = (typeof archiveCopies)[number];
/** The trees each copy brings. */
export const archiveCopyRoots: Readonly<Record<ArchiveCopy, readonly ArchiveTreeRoot[]>> = {
  host: archiveTreeRoots.filter((root) => root !== "agent-home"),
  "agent-home": ["agent-home"],
};

export const ArchiveManifestSchema = z.strictObject({
  format: z.literal(1),
  deploymentId: DeploymentIdSchema,
  archiveId: ArchiveIdSchema,
  createdAt: z.iso.datetime(),
  /** The Home was sealed before export, so nothing changed while it was written. */
  quiesced: z.boolean(),
  source: z.strictObject({
    hostInstanceId: HostInstanceIdSchema,
    epoch: z.number().int().min(1),
    shape: DeploymentShapeSchema,
    hostVersion: z.string().min(1).max(128),
    verificationKeys: z.array(VerificationKeySchema).min(1).max(maximumVerificationKeys),
  }),
  /**
   * The trees this archive carries, in the order they appear; each is present, even when empty.
   * Only `host/ui-builds` is left out of a Home without a custom interface, so an Opensteer from
   * before archives carried it can still take that Home in.
   */
  trees: z
    .array(z.enum(archiveTreeRoots))
    .max(archiveTreeRoots.length)
    .refine((trees) => new Set(trees).size === trees.length, "A tree is listed twice"),
  /**
   * Copies brought all of this Home's files before the archive (`archiveCopies`), each complete under
   * the seal it was written under. The archive then carries no tree.
   */
  copied: z.literal(true).optional(),
  database: z.strictObject({
    postgresMajor: z.number().int().min(9).max(1_000),
    latestMigration: z
      .string()
      .regex(/^\d{4}_[a-z0-9_]+$/u)
      .max(256),
    /**
     * The copies brought the database too (`copiedDatabaseRoot`), and the archive carries none: the
     * number of the last look at it, and the digest over every look's file in their order.
     */
    looks: z
      .strictObject({
        last: z.number().int().min(1),
        chain: z.string().regex(/^[0-9a-f]{64}$/u),
      })
      .optional(),
  }),
});
export type ArchiveManifest = z.infer<typeof ArchiveManifestSchema>;

export const archiveManifestEntry = "manifest.json";
export const archiveDatabaseEntry = "database.dump";
export const archiveCredentialKeyEntry = "keys/credential-key";
/** The credential key is 32 raw bytes. */
export const credentialKeyBytes = 32;
