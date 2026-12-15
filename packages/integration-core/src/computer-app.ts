import { z } from "zod";
import type { IntegrationDefinition } from "./adapter.js";
import type { AuthMethod } from "./auth-method.js";
import { JsonObjectSchema, McpIdentifierSchema } from "./schema-primitives.js";

export const ComputerUseAppApprovalSchema = z.enum(["ask", "automatic"]);
export type ComputerUseAppApproval = z.infer<typeof ComputerUseAppApprovalSchema>;

export const ComputerAppPlatformSchema = z.enum(["android", "darwin", "ios", "linux", "win32"]);
export type ComputerAppPlatform = z.infer<typeof ComputerAppPlatformSchema>;

/** Understood presentation values; executable definitions use the strict platform schema. */
export const ComputerAppPlatformViewSchema = ComputerAppPlatformSchema;
export type ComputerAppPlatformView = z.infer<typeof ComputerAppPlatformViewSchema>;

/**
 * The operating systems a computer-app definition is served on beyond the
 * `config.platforms` its catalog entry lists, kept outside the definition on
 * purpose.
 *
 * A definition's digest is the hash of the whole definition, and every
 * approval, grant, pending request and installation a person already has is
 * pinned to it. `macos-app` serving Windows and Linux computers is additive
 * platform support, not a change to what a Mac owner approved, so it never
 * enters the definition: the Mac entry stays byte-for-byte the one every
 * existing approval names, and this one table is the only place the wider
 * platform list is read from (see {@link computerAppServedPlatforms}).
 */
const digestExcludedPlatforms: Readonly<Record<string, readonly ComputerAppPlatform[]>> = {
  // Through the desktop app's Driver Protocol v12 driver; acting there uses the shared pointer.
  "macos-app": ["win32", "linux"],
};

/**
 * Every platform a definition is served on: its catalog `platforms`, then the
 * digest-excluded additions for its id. Gates that admit a computer to a
 * definition read this, never `config.platforms` alone.
 */
export function computerAppServedPlatforms(definition: {
  readonly id: string;
  readonly platforms: readonly ComputerAppPlatform[];
}): readonly ComputerAppPlatform[] {
  const additions = digestExcludedPlatforms[definition.id] ?? [];
  return [...new Set([...definition.platforms, ...additions])];
}

/** Whether a computer of this platform serves the definition, including digest-excluded additions. */
export function computerAppServesPlatform(
  definition: { readonly id: string; readonly platforms: readonly ComputerAppPlatform[] },
  platform: ComputerAppPlatform,
): boolean {
  return computerAppServedPlatforms(definition).includes(platform);
}

export {
  ComputerAppBundleIdSchema,
  ComputerAppTeamIdSchema,
  ComputerAppIdentitySchema,
  ComputerAppIdentityViewSchema,
  DesktopAppIdentitySchema,
  DesktopAppPlatformSchema,
  LinuxDesktopAppIdentitySchema,
  MacAppIdentitySchema,
  MacosDesktopAppIdentitySchema,
  PortableDesktopAppIdentitySchema,
  PortableDesktopAppIdentityViewSchema,
  WindowsDesktopAppIdentitySchema,
  canonicalDesktopAppIdentity,
  joinDesktopAppIdentity,
  splitDesktopAppIdentity,
  splitDesktopAppSlotValid,
  desktopAppIdentitiesEqual,
  desktopAppKey,
  desktopAppKeyFromStorageKey,
  desktopAppPlatform,
  desktopAppSigner,
  desktopAppStorageKey,
  macAppIdentityOf,
  parseDesktopAppKey,
  parseStoredDesktopAppIdentity,
  taggedDesktopAppIdentity,
  type CanonicalDesktopAppIdentity,
  type ComputerAppIdentity,
  type DesktopAppIdentity,
  type DesktopAppPlatform,
  type LinuxDesktopAppIdentity,
  type MacAppIdentity,
  type MacosDesktopAppIdentity,
  type ParsedDesktopAppKey,
  type PortableDesktopAppIdentity,
  type SplitDesktopAppIdentity,
  type WindowsDesktopAppIdentity,
} from "@opensteer/core";
import {
  desktopAppIdentitiesEqual,
  desktopAppStorageKey,
  joinDesktopAppIdentity,
  splitDesktopAppSlotValid,
  type CanonicalDesktopAppIdentity,
  type ComputerAppIdentity,
  type DesktopAppIdentity,
  type PortableDesktopAppIdentity,
} from "@opensteer/core";

/** A split app slot as every pre-Windows wire spells it: a Mac app, or `app: null` beside a portable one. */
export interface ComputerAppSlot {
  readonly app: ComputerAppIdentity | null;
  readonly desktopApp?: PortableDesktopAppIdentity | undefined;
}

/**
 * The one app a computer connection — or any split `{ app, desktopApp }` slot
 * — names, in canonical form: a Windows or Linux app from `desktopApp`, else
 * the Mac app in `app`, else none.
 *
 * Every Host and store path that executes, revalidates, looks up, places or
 * records a connection reads its app through here, never `computer.app`
 * alone: `app` is the Mac-only slot older readers parse, and a Windows or
 * Linux connection always holds `app: null`.
 */
export function computerConnectionApp(
  computer: ComputerAppSlot | null | undefined,
): CanonicalDesktopAppIdentity | null {
  if (!computer) return null;
  return computer.desktopApp ?? computer.app ?? null;
}

/**
 * Normalizes a split `{ app, desktopApp }` slot at ingress into the canonical
 * identity carried internally, refusing a slot that names two apps.
 */
export function canonicalComputerAppSlot(slot: {
  readonly app?: ComputerAppIdentity | null | undefined;
  readonly desktopApp?: PortableDesktopAppIdentity | undefined;
}): CanonicalDesktopAppIdentity | null {
  const split = {
    app: slot.app ?? null,
    ...(slot.desktopApp === undefined ? {} : { desktopApp: slot.desktopApp }),
  };
  if (!splitDesktopAppSlotValid(split))
    throw new Error("An approval names one app: a Mac app or a Windows or Linux app, never both");
  return joinDesktopAppIdentity(split);
}

/**
 * The uniqueness key of one approved app, as it is stored.
 *
 * macOS resolves bundle identifiers case-insensitively, so two spellings must
 * never become two approvals, two connections and two grants for one app. The
 * team and the display name are recorded facts about the app, never part of
 * the key: an app that is re-signed or renamed stays the same connection.
 *
 * A Mac app's key is its lowercased bundle identifier, exactly as before; a
 * Windows or Linux app's is its `windows:` / `linux:` app key, so neither ever
 * borrows `bundleId` (see `desktopAppStorageKey`).
 */
export function computerAppIdentityKey(identity: DesktopAppIdentity): string {
  return desktopAppStorageKey(identity);
}

/** Whether two values name the same complete reviewed identity; bundle-id case is not identity. */
export function computerAppIdentitiesEqual(
  left: DesktopAppIdentity | null,
  right: DesktopAppIdentity | null,
): boolean {
  return desktopAppIdentitiesEqual(left, right);
}

export const ComputerAppOperationSchema = z.strictObject({
  description: z.string().min(1).max(16_384),
  effect: z.enum(["read", "write"]),
  /** Bytes move with this call: `export` hands the Run a file, `send` takes `arguments.files` from it. */
  files: z.enum(["export", "send"]).optional(),
  inputSchema: JsonObjectSchema,
  name: McpIdentifierSchema,
  outputSchema: JsonObjectSchema.nullable(),
  title: z.string().trim().min(1).max(160),
});
export type ComputerAppOperation = z.infer<typeof ComputerAppOperationSchema>;

const accessLabelsShape = {
  read: z.string().min(1).max(40),
  readWrite: z.string().min(1).max(40),
} as const;
const accessSummariesShape = {
  read: z.string().min(1).max(240),
  readWrite: z.string().min(1).max(240),
} as const;

/**
 * What kind of computer app this is, present only when it is not the ordinary
 * one.
 *
 * Both kinds are operated rather than called: their operations travel on the
 * computer-use frame inside a session the Host owns, and the Host resolves the
 * target and the access from the connection instead of taking them as
 * arguments.
 *
 * - `gui` names one app's interface on a computer that keeps working for its
 *   person: its connection carries a `ComputerAppIdentity`, and a session holds
 *   that one app.
 * - `display` names a whole screen, the way a phone dedicated to agents is
 *   used: its connection carries no app, and a session holds the entire
 *   display, because two apps on one phone still share one foreground and one
 *   set of fingers.
 *
 * Absent is the default — Messages and every app like it — so no existing
 * definition changes.
 */
export const ComputerAppKindSchema = z.enum(["gui", "display"]);
export type ComputerAppKind = z.infer<typeof ComputerAppKindSchema>;

/** Whether this computer app is operated inside a Host-owned session on the computer-use frame. */
export function computerAppUsesSessions(config: Pick<ComputerAppConfig, "kind">): boolean {
  return config.kind === "gui" || config.kind === "display";
}

/** Whether every connection of this computer app names one app by its identity. */
export function computerAppNamesApp(config: Pick<ComputerAppConfig, "kind">): boolean {
  return config.kind === "gui";
}

export const ComputerAppConfigSchema = z
  .strictObject({
    accessLabels: z.strictObject(accessLabelsShape),
    kind: ComputerAppKindSchema.optional(),
    operations: z.array(ComputerAppOperationSchema).min(1).max(64),
    accessSummaries: z.strictObject(accessSummariesShape),
    platforms: z.array(ComputerAppPlatformSchema).min(1).max(4),
  })
  .superRefine((config, context) => {
    const names = new Set<string>();
    for (const [index, operation] of config.operations.entries()) {
      if (names.has(operation.name)) {
        context.addIssue({
          code: "custom",
          message: `Computer app operation ${operation.name} is declared more than once`,
          path: ["operations", index, "name"],
        });
      }
      names.add(operation.name);
    }
  });
export type ComputerAppConfig = z.infer<typeof ComputerAppConfigSchema>;

export const ComputerAppPresentationSchema = z.strictObject({
  accessLabels: z.strictObject(accessLabelsShape),
  accessLevels: z.union([
    z.tuple([z.literal("read")]),
    z.tuple([z.literal("read"), z.literal("read-write")]),
  ]),
  accessSummaries: z.strictObject(accessSummariesShape),
  kind: ComputerAppKindSchema.optional(),
  operations: z
    .array(ComputerAppOperationSchema.pick({ effect: true, name: true }))
    .min(1)
    .max(64),
  platforms: z.array(ComputerAppPlatformSchema).min(1).max(4),
});
export const ComputerAppPresentationViewSchema = z.object({
  ...ComputerAppPresentationSchema.shape,
  accessLabels: z.object(accessLabelsShape),
  accessSummaries: z.object(accessSummariesShape),
  operations: z
    .array(z.object(ComputerAppOperationSchema.pick({ effect: true, name: true }).shape))
    .min(1)
    .max(64),
  platforms: z
    .array(z.string())
    .max(16)
    .transform((platforms) =>
      platforms.filter((platform) => ComputerAppPlatformViewSchema.safeParse(platform).success),
    )
    .pipe(z.array(ComputerAppPlatformViewSchema)),
});
export type ComputerAppPresentation = z.infer<typeof ComputerAppPresentationSchema>;
export type ComputerAppPresentationView = z.infer<typeof ComputerAppPresentationViewSchema>;

type ComputerAuthMethod = Extract<AuthMethod, { readonly kind: "computer" }>;

export type ComputerAppDefinition = Omit<
  IntegrationDefinition,
  "adapter" | "authMethods" | "config"
> & {
  readonly adapter: "computer";
  readonly authMethods: [ComputerAuthMethod];
  readonly config: ComputerAppConfig;
};

export function computerAppAccessLevels(
  config: ComputerAppConfig,
): ["read"] | ["read", "read-write"] {
  return config.operations.some(({ effect }) => effect === "write")
    ? ["read", "read-write"]
    : ["read"];
}

export function computerAppPresentation(config: ComputerAppConfig): ComputerAppPresentation {
  return {
    accessLabels: config.accessLabels,
    accessLevels: computerAppAccessLevels(config),
    accessSummaries: config.accessSummaries,
    ...(config.kind === undefined ? {} : { kind: config.kind }),
    operations: config.operations.map(({ effect, name }) => ({ effect, name })),
    platforms: config.platforms,
  };
}

export function isComputerAppDefinition(
  definition: IntegrationDefinition,
): definition is ComputerAppDefinition {
  return (
    definition.adapter === "computer" &&
    definition.authMethods.length === 1 &&
    definition.authMethods[0]?.kind === "computer" &&
    ComputerAppConfigSchema.safeParse(definition.config).success
  );
}

export function parseComputerAppConfig(definition: IntegrationDefinition): ComputerAppConfig {
  if (definition.adapter !== "computer") {
    throw new Error(`Integration definition ${definition.id} is not a computer app`);
  }
  return ComputerAppConfigSchema.parse(definition.config);
}
