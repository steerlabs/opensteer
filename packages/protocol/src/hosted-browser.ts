import { z } from "zod";

/**
 * Hosted browser frame v1. The iframe's port and the phone's native bridge
 * carry the same objects. The initial document messages and connect have an outer discriminator.
 * Receivers ignore unrecognised messages and fields.
 */
const id = z.string().min(1);
const modifiers = z.array(z.enum(["cmd", "ctrl", "alt", "shift"]));
export const HostedBrowserShortcutSchema = z.object({
  key: z.string(),
  mods: modifiers,
  /** The native menu owns this chord. The frame must not also send a key. */
  menu: z.literal(true).optional(),
});
export type HostedBrowserShortcut = z.infer<typeof HostedBrowserShortcutSchema>;

/** Treat each absent flag as unsupported, even after reconnecting to the same browser. */
export const HostedBrowserCapabilitiesSchema = z
  .object({
    find: z.boolean(),
    print: z.boolean(),
    edit: z.boolean(),
    hardReload: z.boolean(),
    files: z.boolean(),
    downloadChunks: z.boolean(),
    watch: z.boolean(),
    loading: z.boolean(),
    audible: z.boolean(),
    committedUrl: z.boolean(),
    pendingUrl: z.boolean(),
    loadError: z.boolean(),
    history: z.boolean(),
    zoom: z.boolean(),
    documentId: z.boolean(),
    visits: z.boolean(),
    screenAwake: z.boolean(),
    presented: z.boolean(),
    frontTab: z.boolean(),
    passkeys: z.boolean(),
    notify: z.literal(false),
  })
  .partial();
export type HostedBrowserCapabilities = z.infer<typeof HostedBrowserCapabilitiesSchema>;

export const HostedBrowserTabSchema = z.object({
  id,
  url: z.string(),
  title: z.string(),
  icon: z.string(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  popup: z.boolean(),
  openerId: id.nullable(),
  crashed: z.boolean(),
  unresponsive: z.boolean(),
  documentId: id.optional(),
  loading: z.boolean().optional(),
  audible: z.boolean().optional(),
  committedUrl: z.string().optional(),
  /** Empty when there is no pending navigation. */
  pendingUrl: z.string().optional(),
  loadError: z
    .object({ code: z.number().int(), name: z.string().nullable() })
    .nullable()
    .optional(),
  /** Site zoom can change on more than one tab at once. */
  zoom: z.number().positive().optional(),
});
export type HostedBrowserTab = z.infer<typeof HostedBrowserTabSchema>;

const visibility = { visible: z.boolean(), focused: z.boolean() };
const keys = z.array(HostedBrowserShortcutSchema);
const target = { tabId: id.optional() };
const request = { tabId: id, requestId: id };

export const HostedBrowserCommandSchema = z.discriminatedUnion("t", [
  z.object({
    os: z.literal("browser"),
    t: z.literal("connect"),
    v: z.literal(1),
    caps: z.object({
      presence: z.boolean(),
      screenAwake: z.boolean().optional(),
      frontTab: z.literal(true).optional(),
      downloadChunks: z.literal(true).optional(),
      passkeys: z.literal(true).optional(),
    }),
    keys,
    ...visibility,
  }),
  z.object({ t: z.literal("visibility"), ...visibility }),
  z.object({ t: z.literal("here") }),
  z.object({ t: z.literal("keys"), keys }),
  z.object({ t: z.literal("focus") }),
  z.object({ t: z.literal("download-receipt"), tabId: id, id, i: z.number().int().nonnegative() }),
  z.object({ t: z.literal("navigate"), url: z.string(), typed: z.boolean().optional(), ...target }),
  z.object({ t: z.literal("back"), ...target }),
  z.object({ t: z.literal("forward"), ...target }),
  z.object({ t: z.literal("stop"), ...target }),
  z.object({ t: z.literal("reload"), ...target, hard: z.boolean().optional() }),
  z.object({
    t: z.literal("new-tab"),
    requestId: id,
    url: z.string().optional(),
    background: z.boolean().optional(),
    typed: z.boolean().optional(),
  }),
  z.object({ t: z.literal("select-tab"), tabId: id }),
  z.object({ t: z.literal("move-tab"), tabId: id, before: id.nullable() }),
  z.object({ t: z.literal("close-tab"), ...request }),
  z
    .object({
      t: z.literal("history"),
      ...request,
      index: z.number().int().nonnegative().optional(),
      url: z.string().optional(),
    })
    .refine(({ index, url }) => (index === undefined) === (url === undefined)),
  z.object({ t: z.literal("zoom"), ...request, factor: z.number().positive().optional() }),
  z.object({ t: z.literal("find"), text: z.string(), forward: z.boolean() }),
  z.object({ t: z.literal("find-stop"), action: z.enum(["keep", "clear", "activate"]) }),
  z.object({ t: z.literal("edit"), command: z.enum(["Undo", "Redo", "SelectAll", "Cut", "Copy"]) }),
  z.object({ t: z.literal("print") }),
  z.object({ t: z.literal("exit-fullscreen") }),
  z.object({ t: z.literal("sign-out") }),
  z.object({ t: z.literal("passkey-claim"), tabId: id, id: z.string().min(1).max(128) }),
  z.object({
    t: z.literal("passkey-answer"),
    tabId: id,
    id: z.string().min(1).max(128),
    responseJson: z.string().max(65_536).optional(),
    errorName: z.string().max(64).optional(),
    errorMessage: z.string().max(512).optional(),
  }),
  z.object({ t: z.literal("passkey-cancel"), tabId: id, id: z.string().min(1).max(128) }),
]);
export type HostedBrowserCommand = z.infer<typeof HostedBrowserCommandSchema>;

const catalog = {
  t: z.literal("tabs"),
  active: id.nullable(),
  tabs: z.array(HostedBrowserTabSchema),
};

export const HostedBrowserEventSchema = z.union([
  z.discriminatedUnion("t", [
    z.object({
      os: z.literal("browser"),
      t: z.literal("ready"),
      speaks: z.array(z.number().int().positive()).min(1),
    }),
    z.object({ t: z.literal("connected"), v: z.literal(1), caps: HostedBrowserCapabilitiesSchema }),
    z.object({ t: z.literal("front-tab"), id, from: id, why: z.string() }),
    z.object({ t: z.literal("tab-icon"), id, icon: z.string() }),
    z.object({
      t: z.literal("status"),
      state: z.enum(["live", "waking", "reconnecting", "sleeping", "capacity", "ended"]),
      ...target,
    }),
    z.object({
      t: z.literal("attention"),
      tabId: id,
      kind: z.enum(["dialog", "permission", "surface", "unresponsive", "crashed"]),
    }),
    z.object({
      t: z.literal("download-chunk"),
      tabId: id,
      id,
      name: z.string().max(1024),
      size: z.number().int().nonnegative(),
      i: z.number().int().nonnegative(),
      last: z.boolean(),
      data: z.string().max(65536),
      receipt: z.literal(true).optional(),
    }),
    z.object({
      t: z.literal("download"),
      tabId: id,
      id,
      name: z.string(),
      state: z.enum(["begun", "coming", "done", "failed"]),
      missing: z.literal(true).optional(),
      received: z.number(),
      total: z.number(),
    }),
    z.object({
      t: z.literal("find-result"),
      tabId: id,
      matches: z.number().int(),
      active: z.number().int(),
    }),
    z.object({
      t: z.literal("visit"),
      tabId: id,
      documentId: id,
      visitId: id,
      url: z.string(),
      title: z.string(),
      typed: z.boolean(),
    }),
    z.object({
      t: z.literal("key"),
      key: z.string(),
      code: z.string(),
      mods: modifiers,
      repeat: z.boolean(),
    }),
    z.object({ t: z.literal("focus"), in: z.boolean() }),
    z.object({ t: z.literal("fullscreen"), on: z.boolean() }),
    z.object({ t: z.literal("presented"), tabId: id }),
    z.object({ t: z.literal("video-playing"), on: z.boolean(), tabId: id }),
    z.object({
      t: z.literal("passkey-offer"),
      tabId: id,
      id: z.string().min(1).max(128),
      op: z.enum(["create", "get"]),
      origin: z.string().min(1).max(512),
      rpId: z.string().min(1).max(253),
      timeoutMs: z.number().finite().positive(),
    }),
    z.object({
      t: z.literal("passkey-request"),
      tabId: id,
      id: z.string().min(1).max(128),
      op: z.enum(["create", "get"]),
      origin: z.string().min(1).max(512),
      rpId: z.string().min(1).max(253),
      options: z.record(z.string(), z.unknown()),
      timeoutMs: z.number().finite().positive(),
    }),
    z.object({
      t: z.literal("passkey-withdrawn"),
      tabId: id,
      id: z.string().min(1).max(128),
    }),
    z.object({
      t: z.literal("passkey-notice"),
      tabId: id,
      reason: z.enum(["agent-script", "unsupported"]),
      rpId: z.string().max(253),
      op: z.enum(["create", "get"]),
      message: z.string().max(512).optional(),
    }),
    // A sleeping Watch can report this on the window before the port exists.
    z.object({ os: z.literal("browser"), t: z.literal("asleep") }),
    z.object({ os: z.literal("browser").optional(), t: z.literal("start_failed") }),
    z.object({
      t: z.literal("open"),
      reason: z.enum(["startup", "ended", "session", "unreachable"]),
      userRetry: z.literal(true).optional(),
      tabId: z.string().nullish(),
    }),
  ]),
  z.object({
    t: z.literal("refused"),
    // Strip errors without a receipt are notices, never job completions.
    what: z.enum([
      "navigate-tab",
      "navigate",
      "back",
      "forward",
      "reload",
      "stop",
      "move-tab",
      "select-tab",
      "create-tab",
      "close-tab",
    ]),
    requestId: z.never().optional(),
    address: z.string(),
    why: z.string(),
    ...target,
  }),
  z.object({
    t: z.literal("refused"),
    what: z.literal("create-tab"),
    requestId: id,
    address: z.string(),
    why: z.string(),
  }),
  z.object({
    t: z.literal("refused"),
    what: z.literal("close-tab"),
    ...request,
    address: z.string(),
    why: z.string(),
  }),
  z.object({
    t: z.literal("refused"),
    what: z.enum(["history", "zoom"]),
    ...target,
    requestId: id,
    address: z.string(),
    why: z.string(),
  }),
  // The complete list confirms creation by presence and closure by absence.
  z.object({ ...catalog, ...request }),
  z.object({ ...catalog, requestId: z.never().optional(), tabId: z.never().optional() }),
  z.object({ t: z.literal("history"), ...request, error: z.string() }),
  z.object({
    t: z.literal("history"),
    ...request,
    index: z.number().int(),
    entries: z.array(z.object({ url: z.string(), title: z.string() })),
  }),
  z.object({ t: z.literal("zoom"), ...request, error: z.string() }),
  z.object({ t: z.literal("zoom"), ...request, factor: z.number().positive() }),
]);
export type HostedBrowserEvent = z.infer<typeof HostedBrowserEventSchema>;
