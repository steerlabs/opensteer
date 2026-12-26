import { z } from "zod";
import { isLoopbackHostname } from "@opensteer/core";

/** The most secrets one server may ask its computer's owner for. */
export const localMcpMaxSecrets = 16;
export const LocalMcpSecretNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, "A secret's name is an environment variable name")
  .refine(
    (name) => name !== "PLUGIN_ROOT" && name !== "PLUGIN_DATA",
    "PLUGIN_ROOT and PLUGIN_DATA are set by Opensteer",
  )
  // Values are kept by name in plain objects, from the form to the launch.
  .refine(
    (name) => !Object.hasOwn(Object.prototype, name),
    "A secret can't be named like a built-in object property",
  );
/**
 * A value the owner of the computer that runs a server enters when approving
 * it, such as a device password. The server's process receives it as the
 * environment variable `name`; only the declaration is part of the launch.
 */
export const LocalMcpSecretSchema = z.strictObject({
  description: z.string().trim().min(1).max(240).optional(),
  name: LocalMcpSecretNameSchema,
  title: z.string().trim().min(1).max(80),
});
export type LocalMcpSecret = z.infer<typeof LocalMcpSecretSchema>;
export const LocalMcpSecretViewSchema = z.object(LocalMcpSecretSchema.shape);

/** Absent when it asks for none, so a launch without secrets keeps its digest. */
function localMcpSecretList<Secret extends z.ZodType<LocalMcpSecret>>(secret: Secret) {
  return z
    .array(secret)
    .min(1)
    .max(localMcpMaxSecrets)
    .refine(
      (secrets) => new Set(secrets.map(({ name }) => name)).size === secrets.length,
      "Each secret needs its own name",
    )
    .optional();
}
/** A secret as entered. The Runner expands plugin path placeholders in every environment value. */
export const LocalMcpSecretValueSchema = z
  .string()
  .min(1, "Enter a value")
  .max(4_096, "This value is too long")
  .refine((value) => !value.includes("\0"), "This value can't contain a null character")
  .refine(
    (value) => !value.includes("${PLUGIN_ROOT}") && !value.includes("${PLUGIN_DATA}"),
    "This value can't contain ${PLUGIN_ROOT} or ${PLUGIN_DATA}",
  );

/** Values entered for a server's secrets, by name. */
export const LocalMcpSecretValuesSchema = z
  .record(LocalMcpSecretNameSchema, LocalMcpSecretValueSchema)
  .refine((values) => Object.keys(values).length <= localMcpMaxSecrets, "Too many secrets");

/** The largest archive of a plugin's Mac app a computer downloads. */
export const macAppMaxArchiveBytes = 100 * 1_024 * 1_024;

/** Every plugin that is a Mac app of its own is signed under this. */
export const macAppBundlePrefix = "com.opensteer.plugin.";
/**
 * `com.opensteer.plugin.<id>`, whose id ends in `-dev` for a development build: another app to
 * macOS. The app's socket is named by its id, and a Unix socket's whole path has 104 bytes.
 */
export const MacAppBundleIdSchema = z
  .string()
  .regex(/^com\.opensteer\.plugin\.[a-z0-9]+(?:-[a-z0-9]+)*$/u)
  .max(macAppBundlePrefix.length + 24);

const localMcpLaunchShapes = {
  stdio: {
    pluginId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/u)
      .optional(),
    packageDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    args: z.array(z.string().max(32_768)).max(256),
    command: z.string().min(1).max(4_096),
    cwd: z.string().min(1).max(4_096),
    env: z.record(z.string().max(256), z.string().max(32_768)),
    secrets: localMcpSecretList(LocalMcpSecretSchema),
    type: z.literal("stdio"),
  },
  http: {
    pluginId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/u)
      .optional(),
    packageDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    headers: z.record(z.string().max(256), z.string().max(8_192)),
    type: z.literal("streamable-http"),
    url: z.url({ abort: true }).refine((value) => {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHostname(url.hostname)
      );
    }, "A computer's own MCP server listens on its loopback"),
  },
  /**
   * A signed Mac app of ours: which one, and where its archive is. Only a catalog document has one.
   * The Mac's Opensteer puts exactly that archive in place before it opens the session, and trusts
   * none of this: it checks each against the archive itself.
   */
  macApp: {
    type: z.literal("mac-app"),
    bundleId: MacAppBundleIdSchema,
    /** As macOS lists it, and the bundle's own file name. */
    name: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9 ]*[A-Za-z0-9]$/u)
      .max(60),
    url: z.url().max(2_048),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    size: z.number().int().positive().max(macAppMaxArchiveBytes),
    build: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  },
  /**
   * A plugin that comes with an iPhone, such as Calendar: its code ships in that device's own
   * Opensteer, so the launch names it and nothing else. A device that has no such plugin closes the
   * session as unapproved.
   */
  builtin: {
    pluginId: z
      .string()
      .regex(/^[a-z0-9-]+$/u)
      .max(100),
    type: z.literal("builtin"),
  },
} as const;

export const MacAppLaunchSchema = z.strictObject(localMcpLaunchShapes.macApp);
export type MacAppLaunch = z.infer<typeof MacAppLaunchSchema>;

/**
 * An MCP server one device runs: a program it starts, a server already listening on its own
 * loopback, a signed app of ours, or a plugin that comes with it. Only that device can reach any
 * of them, so the Host never does; the device runs exactly this, as its owner approved it there.
 */
export const LocalMcpLaunchSchema = z.discriminatedUnion("type", [
  z.strictObject(localMcpLaunchShapes.stdio),
  z.strictObject(localMcpLaunchShapes.http),
  MacAppLaunchSchema,
  z.strictObject(localMcpLaunchShapes.builtin),
]);
export type LocalMcpLaunch = z.infer<typeof LocalMcpLaunchSchema>;

/** Which way a tool's files go, as its own definition says in `_meta["opensteer/files"]`. */
export const localToolFilesKey = "opensteer/files";
export const LocalToolFilesSchema = z.enum(["send", "receive"]);
export type LocalToolFiles = z.infer<typeof LocalToolFilesSchema>;
/** How long a `tools/call` may take, in milliseconds. A clock reading never crosses computers. */
export const localToolTimeoutKey = "opensteer/timeout";
/** `true` on a `tools/call` that changes nothing: once its session is gone, so is the call. */
export const localToolReadKey = "opensteer/read";

/** One tool as its server's `tools/list` gives it, and as an `app` version stores it. */
export interface LocalMcpTool {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly annotations?: Readonly<Record<string, unknown>> | undefined;
  readonly _meta?: Readonly<Record<string, unknown>> | undefined;
}

/** What a stored tool says of its files, kept with its annotations. */
export function localToolFiles(
  annotations: Readonly<Record<string, unknown>>,
): LocalToolFiles | undefined {
  return LocalToolFilesSchema.safeParse(annotations[localToolFilesKey]).data;
}
export const LocalMcpLaunchViewSchema = z.discriminatedUnion("type", [
  z.object({
    ...localMcpLaunchShapes.stdio,
    secrets: localMcpSecretList(LocalMcpSecretViewSchema),
  }),
  z.object(localMcpLaunchShapes.http),
  z.object(localMcpLaunchShapes.macApp),
]);

/** The secrets a launch asks its computer's owner for. */
export function localMcpLaunchSecrets(launch: {
  readonly secrets?: readonly LocalMcpSecret[] | undefined;
  readonly type: LocalMcpLaunch["type"];
}): readonly LocalMcpSecret[] {
  return launch.type === "stdio" ? (launch.secrets ?? []) : [];
}

/**
 * What a computer is sent to start: the approved launch with each secret's
 * value in its environment, and without their declaration, which only the
 * Host reads. Every declared secret needs a value.
 */
export function localMcpLaunchWithSecrets(
  launch: LocalMcpLaunch,
  values: Readonly<Record<string, string>>,
): LocalMcpLaunch {
  if (launch.type !== "stdio" || launch.secrets === undefined) return launch;
  const { secrets, ...started } = launch;
  const env = { ...started.env };
  for (const { name, title } of secrets) {
    const value = values[name];
    if (value === undefined) throw new Error(`${title} isn't set.`);
    if (Object.hasOwn(env, name)) throw new Error(`${name} is already set by the plugin.`);
    env[name] = value;
  }
  return { ...started, env };
}
