import { z } from "zod";

/**
 * A bundle identifier, measured the way the Mac that resolves it measures one.
 *
 * A NUL is refused outright: it cannot survive the C string LaunchServices
 * looks the app up with, so an identifier carrying one names a different app
 * there than it does here.
 */
export const ComputerAppBundleIdSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.includes("\0"), "A bundle identifier cannot contain a null byte");

/** An Apple Developer team identifier, which is fixed at ten of its alphabet. */
export const ComputerAppTeamIdSchema = z.string().regex(/^[A-Z0-9]{10}$/u);

const DisplayNameSchema = z.string().min(1).max(255);

/**
 * Which app a choice on a device, a grant or a session names.
 *
 * The bundle identifier is the durable key; the process id and the window are
 * never part of it, so an app that quits and relaunches is still the app the
 * owner approved. The signing team is the one fact that separates two builds
 * claiming the same identifier, and `null` is the truthful answer for an
 * unsigned app rather than a reason to refuse it. The display name is the name
 * at approval time, kept so a person reads the name they approved even after
 * the app is renamed on disk.
 *
 * This is the macOS identity exactly as every stored row, every grant and every
 * protocol-11 peer spells it, with no platform tag: it is never widened, so a
 * Host, a Mac helper or a database row from before Windows and Linux reads it
 * unchanged. The portable identity is {@link DesktopAppIdentity}.
 *
 * It lives here rather than in the protocol package because both
 * `@opensteer/integration-core` and `@opensteer/protocol` describe it and only
 * this direction of the dependency exists.
 */
export const ComputerAppIdentitySchema = z.strictObject({
  bundleId: ComputerAppBundleIdSchema,
  displayName: DisplayNameSchema,
  teamId: ComputerAppTeamIdSchema.nullable(),
});
export const ComputerAppIdentityViewSchema = z.object(ComputerAppIdentitySchema.shape);
export type ComputerAppIdentity = z.infer<typeof ComputerAppIdentitySchema>;

/** The Mac identity's name where both it and the portable union are in view. */
export const MacAppIdentitySchema = ComputerAppIdentitySchema;
export type MacAppIdentity = ComputerAppIdentity;

/** The desktop operating systems a computer app can be approved on. */
export const DesktopAppPlatformSchema = z.enum(["macos", "windows", "linux"]);
export type DesktopAppPlatform = z.infer<typeof DesktopAppPlatformSchema>;

/** One opaque native identity component: never empty, bounded, never carrying a NUL. */
const NativeIdentitySchema = z
  .string()
  .min(1)
  .max(1_024)
  .refine((value) => !value.includes("\0"), "An app identity cannot contain a null byte");

/**
 * A macOS identity carrying its platform tag. Accepted on input for symmetry
 * with the other platforms; it is always stored and sent as the untagged
 * {@link ComputerAppIdentity}, see {@link canonicalDesktopAppIdentity}.
 */
export const MacosDesktopAppIdentitySchema = z.strictObject({
  platform: z.literal("macos"),
  bundleId: ComputerAppBundleIdSchema,
  displayName: DisplayNameSchema,
  teamId: ComputerAppTeamIdSchema.nullable(),
});
export type MacosDesktopAppIdentity = z.infer<typeof MacosDesktopAppIdentitySchema>;

/**
 * A Windows app.
 *
 * `packaged` is an MSIX/AppX app, named by its Application User Model ID and
 * package family; `desktop` is a classic Win32 executable, named by its
 * executable identity (the normalized image path the helper resolved) and, when
 * it is Authenticode-signed, its publisher. The publisher is what separates two
 * builds claiming one executable, the way a Mac app's team does. There is no
 * bundle identifier on Windows, and none is invented.
 */
export const WindowsDesktopAppIdentitySchema = z
  .strictObject({
    platform: z.literal("windows"),
    kind: z.enum(["packaged", "desktop"]),
    appUserModelId: NativeIdentitySchema.nullable(),
    packageFamily: NativeIdentitySchema.nullable(),
    executableIdentity: NativeIdentitySchema,
    publisherIdentity: NativeIdentitySchema.nullable(),
    displayName: DisplayNameSchema,
  })
  .refine(
    (identity) =>
      identity.kind === "desktop" ||
      identity.appUserModelId !== null ||
      identity.packageFamily !== null,
    {
      message: "A packaged Windows app is named by its AppUserModelID or package family",
      path: ["appUserModelId"],
    },
  );
export type WindowsDesktopAppIdentity = z.infer<typeof WindowsDesktopAppIdentitySchema>;

/**
 * A Linux app: its freedesktop `.desktop` id when it has one, the package that
 * owns it when the helper could tell, and always the executable it runs.
 */
export const LinuxDesktopAppIdentitySchema = z.strictObject({
  platform: z.literal("linux"),
  desktopId: NativeIdentitySchema.nullable(),
  packageIdentity: NativeIdentitySchema.nullable(),
  executableIdentity: NativeIdentitySchema,
  displayName: DisplayNameSchema,
});
export type LinuxDesktopAppIdentity = z.infer<typeof LinuxDesktopAppIdentitySchema>;

/**
 * Which app one desktop computer-app connection names, on any desktop OS.
 *
 * A discriminated identity: Windows and Linux carry `platform`, and a Mac app
 * is either the legacy untagged {@link ComputerAppIdentity} — what every row
 * and peer already holds — or the same fields tagged `platform: "macos"`.
 * Parsing accepts all four; {@link canonicalDesktopAppIdentity} folds the
 * tagged Mac spelling into the untagged one, so the stored and sent Mac form
 * never changes.
 */
export const DesktopAppIdentitySchema = z.union([
  ComputerAppIdentitySchema,
  MacosDesktopAppIdentitySchema,
  WindowsDesktopAppIdentitySchema,
  LinuxDesktopAppIdentitySchema,
]);
export type DesktopAppIdentity = z.infer<typeof DesktopAppIdentitySchema>;
/** The canonical form: a Mac app is untagged, every other platform is tagged. */
export type CanonicalDesktopAppIdentity =
  ComputerAppIdentity | WindowsDesktopAppIdentity | LinuxDesktopAppIdentity;

/** Which OS a desktop identity belongs to; an untagged identity is a Mac app. */
export function desktopAppPlatform(identity: DesktopAppIdentity): DesktopAppPlatform {
  return "platform" in identity ? identity.platform : "macos";
}

/** The Mac identity in its stored, untagged form, or null for a Windows or Linux app. */
export function macAppIdentityOf(identity: DesktopAppIdentity): ComputerAppIdentity | null {
  if ("platform" in identity && identity.platform !== "macos") return null;
  return {
    bundleId: identity.bundleId,
    displayName: identity.displayName,
    teamId: identity.teamId,
  };
}

/** The one spelling a desktop identity is stored and sent in. */
export function canonicalDesktopAppIdentity(
  identity: DesktopAppIdentity,
): CanonicalDesktopAppIdentity {
  return macAppIdentityOf(identity) ?? (identity as CanonicalDesktopAppIdentity);
}

/**
 * The identity with its platform tag always present, which the portable driver
 * protocol (v12) sends so a Windows or Linux helper never reads a Mac field.
 */
export function taggedDesktopAppIdentity(
  identity: DesktopAppIdentity,
): MacosDesktopAppIdentity | WindowsDesktopAppIdentity | LinuxDesktopAppIdentity {
  const mac = macAppIdentityOf(identity);
  if (mac) return { platform: "macos", ...mac };
  return identity as WindowsDesktopAppIdentity | LinuxDesktopAppIdentity;
}

/**
 * The native id an app key is built from, in the case its platform resolves it
 * in: macOS and Windows compare app identifiers case-insensitively, Linux does
 * not.
 */
function desktopAppNativeId(identity: DesktopAppIdentity): {
  readonly platform: DesktopAppPlatform;
  readonly id: string;
} {
  const mac = macAppIdentityOf(identity);
  if (mac) return { platform: "macos", id: mac.bundleId.toLowerCase() };
  if ("platform" in identity && identity.platform === "windows") {
    const id =
      identity.kind === "packaged"
        ? (identity.appUserModelId ?? identity.packageFamily ?? identity.executableIdentity)
        : identity.executableIdentity;
    return { platform: "windows", id: `${identity.kind}:${id.toLowerCase()}` };
  }
  const linux = identity as LinuxDesktopAppIdentity;
  return {
    platform: "linux",
    id: linux.desktopId ?? linux.packageIdentity ?? linux.executableIdentity,
  };
}

/**
 * The stable, opaque key of one desktop app on any OS:
 * `macos:<lowercased bundle id>`, `windows:<packaged|desktop>:<lowercased id>`
 * or `linux:<id>`. The display name and the signer are recorded facts about
 * the app, never part of the key, so a renamed or re-signed app stays the same
 * connection. Callers never parse it except through {@link parseDesktopAppKey}.
 */
export function desktopAppKey(identity: DesktopAppIdentity): string {
  const { platform, id } = desktopAppNativeId(identity);
  return `${platform}:${id}`;
}

export interface ParsedDesktopAppKey {
  readonly platform: DesktopAppPlatform;
  /** The platform-native id the key was built from, kind prefix included on Windows. */
  readonly id: string;
}

/** Reads a key {@link desktopAppKey} built, or null for any other string. */
export function parseDesktopAppKey(key: string): ParsedDesktopAppKey | null {
  const separator = key.indexOf(":");
  if (separator <= 0) return null;
  const platform = DesktopAppPlatformSchema.safeParse(key.slice(0, separator));
  const id = key.slice(separator + 1);
  if (!platform.success || id.length === 0) return null;
  if (platform.data === "windows" && !/^(?:packaged|desktop):./u.test(id)) return null;
  return { platform: platform.data, id };
}

/**
 * The key an app goes by while it is used: in a computer use session, its input
 * seat and its watchers.
 *
 * For a Mac app it is the lowercased bundle identifier, as macOS resolves it.
 * Windows and Linux apps go by their {@link desktopAppKey}, whose `windows:` /
 * `linux:` prefix is never a bundle identifier. What a person chose for an app,
 * and what a grant gives of it, is kept under `deviceThingKey` instead.
 */
export function desktopAppStorageKey(identity: DesktopAppIdentity): string {
  const mac = macAppIdentityOf(identity);
  return mac ? mac.bundleId.toLowerCase() : desktopAppKey(identity);
}

/** The opaque key for a stored key: a legacy Mac key gains its `macos:` prefix. */
export function desktopAppKeyFromStorageKey(storageKey: string): string {
  const parsed = parseDesktopAppKey(storageKey);
  return parsed && parsed.platform !== "macos" ? storageKey : `macos:${storageKey.toLowerCase()}`;
}

/**
 * Who signed the app, which pins a grant to a build the way a Mac app's team
 * does: the Apple team, the Windows publisher, or null where the platform
 * states none (an unsigned app, or any Linux app).
 */
export function desktopAppSigner(identity: DesktopAppIdentity): string | null {
  const mac = macAppIdentityOf(identity);
  if (mac) return mac.teamId;
  if ("platform" in identity && identity.platform === "windows")
    return identity.publisherIdentity ?? null;
  return null;
}

/** Whether two values name the same complete reviewed identity on any OS. */
export function desktopAppIdentitiesEqual(
  left: DesktopAppIdentity | null,
  right: DesktopAppIdentity | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    desktopAppKey(left) === desktopAppKey(right) &&
    left.displayName === right.displayName &&
    desktopAppSigner(left) === desktopAppSigner(right)
  );
}

/**
 * Reads a stored or received app column tolerantly: the legacy Mac shape, a
 * tagged Mac identity, or a Windows or Linux identity, in canonical form. Null
 * for anything else, which a caller treats as no app rather than guessing.
 */
export function parseStoredDesktopAppIdentity(value: unknown): CanonicalDesktopAppIdentity | null {
  const parsed = DesktopAppIdentitySchema.safeParse(value);
  return parsed.success ? canonicalDesktopAppIdentity(parsed.data) : null;
}

/**
 * A Windows or Linux identity: the portable members of {@link DesktopAppIdentity}
 * that never carry a bundle identifier.
 */
export const PortableDesktopAppIdentitySchema = z.union([
  WindowsDesktopAppIdentitySchema,
  LinuxDesktopAppIdentitySchema,
]);
export type PortableDesktopAppIdentity = z.infer<typeof PortableDesktopAppIdentitySchema>;
/** The tolerant reader's copy, for clients that ignore fields they do not know. */
export const PortableDesktopAppIdentityViewSchema = z.union([
  z.object({
    platform: z.literal("windows"),
    kind: z.enum(["packaged", "desktop"]),
    appUserModelId: z.string().min(1).max(1_024).nullable(),
    packageFamily: z.string().min(1).max(1_024).nullable(),
    executableIdentity: z.string().min(1).max(1_024),
    publisherIdentity: z.string().min(1).max(1_024).nullable(),
    displayName: DisplayNameSchema,
  }),
  z.object({
    platform: z.literal("linux"),
    desktopId: z.string().min(1).max(1_024).nullable(),
    packageIdentity: z.string().min(1).max(1_024).nullable(),
    executableIdentity: z.string().min(1).max(1_024),
    displayName: DisplayNameSchema,
  }),
]);

/**
 * The wire form of an app slot that predates Windows and Linux: `app` is the
 * untouched Mac identity every older peer reads, and a Windows or Linux app
 * rides beside it in `desktopApp` with `app: null`, so a reader from before it
 * never sees a value it cannot parse in a field it already knows.
 */
export interface SplitDesktopAppIdentity {
  readonly app: ComputerAppIdentity | null;
  readonly desktopApp?: PortableDesktopAppIdentity;
}

export function splitDesktopAppIdentity(
  identity: DesktopAppIdentity | null,
): SplitDesktopAppIdentity {
  if (identity === null) return { app: null };
  const mac = macAppIdentityOf(identity);
  return mac ? { app: mac } : { app: null, desktopApp: identity as PortableDesktopAppIdentity };
}

/** The one identity a split slot names, or null for none. */
export function joinDesktopAppIdentity(slot: {
  readonly app: ComputerAppIdentity | null;
  readonly desktopApp?: PortableDesktopAppIdentity | undefined;
}): CanonicalDesktopAppIdentity | null {
  return slot.app ?? slot.desktopApp ?? null;
}

/** A split slot names at most one app: never a Mac app and a Windows or Linux app at once. */
export function splitDesktopAppSlotValid(slot: {
  readonly app: unknown;
  readonly desktopApp?: unknown;
}): boolean {
  return slot.app === null || slot.app === undefined || slot.desktopApp === undefined;
}
