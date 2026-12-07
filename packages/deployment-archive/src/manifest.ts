import { DeploymentIdSchema, DeploymentShapeSchema, HostInstanceIdSchema } from "@opensteer/core";
import { z } from "zod";

/** An archive's own identity: a new one for every export. */
export const ArchiveIdSchema = z.string().regex(/^arc_[0-9a-f-]{36}$/u);
export type ArchiveId = z.infer<typeof ArchiveIdSchema>;

/**
 * A public key a Host signed long-lived credentials with (an OAuth `client_id`). Only the public
 * half ever leaves a computer; a Host's private keys never go into an archive.
 */
export const VerificationKeySchema = z.strictObject({
  algorithm: z.literal("Ed25519"),
  /** DER SubjectPublicKeyInfo, base64url. */
  spki: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/u)
    .max(1_024),
});
export type VerificationKey = z.infer<typeof VerificationKeySchema>;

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
  "agent-home",
] as const;
export type ArchiveTreeRoot = (typeof archiveTreeRoots)[number];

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
    verificationKeys: z.array(VerificationKeySchema).min(1).max(64),
  }),
  /** The trees this archive carries, in the order they appear; each is present, even when empty. */
  trees: z
    .array(z.enum(archiveTreeRoots))
    .max(archiveTreeRoots.length)
    .refine((trees) => new Set(trees).size === trees.length, "A tree is listed twice"),
  database: z.strictObject({
    postgresMajor: z.number().int().min(9).max(1_000),
    latestMigration: z
      .string()
      .regex(/^\d{4}_[a-z0-9_]+$/u)
      .max(256),
  }),
});
export type ArchiveManifest = z.infer<typeof ArchiveManifestSchema>;

export const archiveManifestEntry = "manifest.json";
export const archiveDatabaseEntry = "database.dump";
export const archiveCredentialKeyEntry = "keys/credential-key";
/** The credential key is 32 raw bytes. */
export const credentialKeyBytes = 32;
