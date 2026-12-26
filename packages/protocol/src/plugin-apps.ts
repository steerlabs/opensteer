/**
 * Plugins that are Mac apps of their own (`packages/mac-plugin-kit`): how a Runner reaches one
 * through the desktop beside it, and what is said on the way that is not MCP.
 */
import {
  MacPluginAppSchema,
  MacPluginPermissionSchema,
  MacPluginPermissionsSchema,
} from "@opensteer/core";
import {
  MacAppBundleIdSchema,
  MacAppLaunchSchema,
  macAppBundlePrefix,
} from "@opensteer/integration-core/local-mcp";
import { z } from "zod";

/** On either side of the app's socket, and so of the bridge that carries it. */
export const pluginAppMaxFrameBytes = 4 * 1_024 * 1_024;

/**
 * Until when a call may begin a change, in Unix milliseconds on this computer's own clock: what the
 * Runner makes of the Host's `localToolTimeoutKey`, in the same `_meta`.
 */
export const localToolDeadlineKey = "opensteer/deadline";

/**
 * How long a plugin has to answer a call that was cancelled: at once when nothing had changed, and
 * otherwise with how it ended or that nobody can say.
 */
export const pluginCallStopTimeoutMs = 6_000;

/** The refusal of one tool call. `outcome-unknown` says something may have changed. */
export const PluginToolRefusalSchema = z.looseObject({
  isError: z.literal(true),
  structuredContent: z.looseObject({
    error: z.looseObject({
      code: z.string(),
      message: z.string().optional(),
      permission: MacPluginPermissionSchema.optional().catch(undefined),
    }),
  }),
});

/**
 * One session with an app is one WebSocket at `<bridge>/plugin-app`, with the bridge's own token.
 * The Runner's first message says which app; the desktop puts it in place, starts it and answers
 * once. From there each message is one JSON-RPC message, carried as it is.
 */
export const pluginAppBridgePath = "plugin-app";
export const PluginAppSessionOpenSchema = z.union([
  /**
   * `prepare` opens no app: the desktop downloads this version and checks it while the one that is
   * there goes on answering, and says `opened` once it has it.
   */
  z.strictObject({ launch: MacAppLaunchSchema, prepare: z.literal(true).optional() }),
  /**
   * The chat channel's own session: `imessage/*` and nothing else, with the version of Messages the
   * Mac's installation is on. While that Mac tries another version, it is refused and tries again.
   */
  z.strictObject({ channel: z.literal("imessage"), launch: MacAppLaunchSchema }),
]);
export type PluginAppSessionOpen = z.infer<typeof PluginAppSessionOpenSchema>;
export const PluginAppSessionOpenedSchema = z.union([
  z.strictObject({ opened: z.literal(true) }),
  z.strictObject({ error: z.strictObject({ message: z.string().min(1).max(4_096) }) }),
]);
export type PluginAppSessionOpened = z.infer<typeof PluginAppSessionOpenedSchema>;

/** What a Runner asks the desktop about these apps, beside any session, on its one connection. */
export const PluginAppBridgeMethodSchema = z.enum([
  /**
   * What macOS allows each, as far as the desktop knows, starting nothing; `fresh` has it ask the
   * apps that lacked something again.
   */
  "plugin-apps.permissions",
  /** The plugin left this Home: with the last one here, its app and everything it kept go. */
  "plugin-apps.remove",
]);
export const PluginAppsStateSchema = z.record(
  MacAppBundleIdSchema,
  z.strictObject({
    name: MacPluginAppSchema.shape.name,
    permissions: MacPluginPermissionsSchema,
  }),
);
export type PluginAppsState = z.infer<typeof PluginAppsStateSchema>;
export const pluginAppBridgeParams = {
  "plugin-apps.permissions": z.strictObject({ fresh: z.literal(true).optional() }),
  "plugin-apps.remove": z.strictObject({ bundleId: MacAppBundleIdSchema }),
} as const;
export const pluginAppBridgeResults = {
  "plugin-apps.permissions": z.strictObject({ plugins: PluginAppsStateSchema }),
  "plugin-apps.remove": z.strictObject({}),
} as const;

/** The app's answer to the desktop alone, for `opensteer/permissions` and its request. */
export const PluginAppPermissionsResultSchema = z.object({
  permissions: MacPluginPermissionsSchema,
});

/**
 * A place in `chat.db`: a message row and the guid it held when read, so a
 * history rebuilt under the same row ids is told apart. A null guid is the
 * start of a history that had no message yet.
 */
export const IMessagePositionSchema = z.strictObject({
  guid: z.string().min(1).max(256).nullable(),
  rowId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type IMessagePosition = z.infer<typeof IMessagePositionSchema>;

/** The Apple account a Mac's Messages uses for iMessage. */
export const IMessageAccountSchema = z.strictObject({
  handle: z.string().min(1).max(320).nullable(),
  id: z.string().min(1).max(256),
});
export type IMessageAccount = z.infer<typeof IMessageAccountSchema>;

export const IMessageRowSchema = z.object({
  /** As long as a message's id may be, more than a position holds; empty where Messages gave none. */
  guid: z.string().max(512).catch(""),
  /**
   * Null for a row that is not a person texting the bot one to one over iMessage; `unreadable` for
   * a text outside these bounds, so that the rows after it are still read.
   */
  message: z
    .object({
      handle: z.string().min(1).max(320),
      sentAt: z.iso.datetime({ offset: true }),
      text: z
        .string()
        .min(1)
        .max(64 * 1_024),
    })
    .nullable()
    .or(z.literal("unreadable"))
    .catch("unreadable"),
  rowId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type IMessageRow = z.infer<typeof IMessageRowSchema>;

/** The plugin the chat channel goes through, and what it asks its app. */
export const messagesAppBundleId = `${macAppBundlePrefix}apple-messages`;
export const imessageParams = {
  "imessage/account": z.strictObject({}),
  /**
   * `owner` is the channel asking: it takes or renews that channel's claim on the Apple account,
   * which another channel on this Mac cannot share.
   */
  "imessage/poll": z.strictObject({
    accountId: IMessageAccountSchema.shape.id,
    after: IMessagePositionSchema,
    limit: z.number().int().min(1).max(500),
    owner: z.string().min(1).max(128),
  }),
  /** One reply, from the bound account; `key` makes it happen once. */
  "imessage/send": z.strictObject({
    accountId: IMessageAccountSchema.shape.id,
    key: z.string().min(1).max(128),
    owner: z.string().min(1).max(128),
    text: z.string().min(1).max(4_000),
    to: z.string().min(1).max(320),
  }),
} as const;
export type IMessageMethod = keyof typeof imessageParams;
export type IMessageParams<Method extends IMessageMethod> = z.infer<
  (typeof imessageParams)[Method]
>;

export const imessageResults = {
  /** The account, and the newest row a new channel starts after. */
  "imessage/account": z.strictObject({
    account: IMessageAccountSchema.nullable(),
    end: IMessagePositionSchema.nullable(),
  }),
  /** The rows after `after`, as far as Messages has written them whole. */
  "imessage/poll": z.strictObject({
    account: z.enum(["current", "changed", "signed-out"]),
    claim: z.enum(["held", "busy"]),
    cursor: z.enum(["valid", "deleted", "rebuilt"]),
    rows: z.array(IMessageRowSchema).max(500),
  }),
  "imessage/send": z.strictObject({
    key: z.string().min(1).max(128),
    sentAt: z.iso.datetime({ offset: true }),
  }),
} as const;
export type IMessageResult<Method extends IMessageMethod> = z.infer<
  (typeof imessageResults)[Method]
>;
