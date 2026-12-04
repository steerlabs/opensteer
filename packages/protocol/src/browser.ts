import { StandardCdpAttemptSchema, StandardCdpModeSchema } from "./standard-cdp.js";
import {
  browserPersonalTabUrlMaxLength,
  BrowserFaviconSchema,
  BrowserPlacementSelectorSchema,
  BrowserPlacementSelectorViewSchema,
  HostedBrowserSessionStateSchema,
  browserSessionMaxAttachedRuns,
  browserSessionMaxThreads,
  BrowserPagePresenceSchema,
  BrowserTabIconRefSchema,
  BrowserSessionOpenerSchema,
  BrowserTabStreamSchema,
  BrowserSavedTabStreamSchema,
  BrowserIconKeySchema,
  BrowserViewerSurfaceSchema,
} from "./browser-tabs.js";
export * from "./browser-tabs.js";
export const browserRuntimeWireVersion = 2;
import { browserFrameFits, browserFrameLimits } from "@opensteer/browser-core/frame-limits";
import { isAppHostSuffix } from "@opensteer/shared/appFrame";
import { BrowserCookieSchema } from "@opensteer/browser-profile/cookies";
import {
  BrowserProfileAccessSchema,
  type BrowserProfileAccess,
} from "@opensteer/browser-profile/grant";
import { maxBrowserSourceCookies } from "@opensteer/browser-profile/source-state";
import {
  BrowserProfileIdSchema,
  BrowserSessionIdSchema,
  BrowserSiteSchema,
  BrowserSurfaceIdSchema,
  EnvironmentIdSchema,
  IsoDateTimeSchema,
  RunIdSchema,
  RunnerIdSchema,
  ThreadIdSchema,
  UserIdSchema,
  type BrowserSessionId,
} from "@opensteer/core";
import { z } from "zod";
import {
  BrowserAgentAttachSchema,
  BrowserAgentDetachSchema,
  BrowserAgentActionSchema,
  BrowserAgentResultSchema,
  BrowserAgentErrorSchema,
  BrowserAgentEventSchema,
} from "./browser-actions.js";
export * from "./browser-actions.js";
export * from "./browser-basic-input.js";
import { browserBase } from "./browser-message-base.js";
import {
  LocalProfileBindingSchema,
  PendingBrowserProfileDeletionSchema,
} from "./browser-profile-storage.js";
import { ProtocolErrorSchema } from "./common.js";
import {
  EditingClipboardItemsSchema,
  EditingClipboardOperationIdSchema,
  EditingClipboardOutcomeSchema,
  EditingClipboardPartSchema,
  EditingCommandSchema,
  EditingCompositionSchema,
  EditingContextIdSchema,
  EditingContextSchema,
  EditingModifiersSchema,
  EditingTextEditSchema,
} from "./editing.js";
import {
  BrowserPasskeyNoticeSchema,
  BrowserPasskeyOfferSchema,
  BrowserPasskeyRequestSchema,
  BrowserPasskeyWithdrawnSchema,
  PasskeyCancelSchema,
  PasskeyCeremonySchema,
  PasskeyClaimSchema,
  PasskeyModeSchema,
  PasskeyRespondSchema,
  PasskeyResultSchema,
  PasskeyRuntimeCancelSchema,
} from "./passkeys.js";
import {
  LoginAuthorizationOutcomeSchema,
  PasswordSignInAvailabilitySchema,
  PasswordSignInCancelReasonSchema,
  PasswordSignInRequesterSchema,
} from "./password-sign-in.js";
import {
  PersonFillAccountViewSchema,
  PersonFillAnchorSchema,
  PersonFillRoleSchema,
  PersonFillStatusSchema,
  PersonFillVersionSchema,
  PersonSaveOfferSchema,
  PersonSaveStatusSchema,
  personFillMaxAccounts,
} from "./person-fill.js";
export * from "./browser-profile-storage.js";
export const BrowserRasterDensitySchema = z.union([
  z.literal(0.75),
  z.literal(1),
  z.literal(1.25),
  z.literal(1.5),
  z.literal(2),
]);
export type BrowserRasterDensity = z.infer<typeof BrowserRasterDensitySchema>;
export const BrowserVideoCodecSchema = z.literal("h264");
export type BrowserVideoCodec = z.infer<typeof BrowserVideoCodecSchema>;

export {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  type BrowserSessionId,
  type BrowserSurfaceId,
  type BrowserTabGroupId,
} from "@opensteer/core";

export function createBrowserSessionId(): BrowserSessionId {
  return BrowserSessionIdSchema.parse(`bsn_${globalThis.crypto.randomUUID()}`);
}

export { BrowserProfileAccessSchema, type BrowserProfileAccess };

export const BrowserAttachPublicKeySchema = z.strictObject({
  keyId: z.string().regex(/^[A-Za-z0-9._:-]{1,255}$/),
  publicKeyPem: z.string().min(64).max(2_048),
});
export type BrowserAttachPublicKey = z.infer<typeof BrowserAttachPublicKeySchema>;

export const BrowserAttachPublicKeysSchema = z.array(BrowserAttachPublicKeySchema).min(1).max(4);

export const BrowserAttachTicketIdentitySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fresh") }),
  z.strictObject({
    kind: z.literal("profile-local"),
    binding: LocalProfileBindingSchema,
    initialized: z.boolean(),
    // Unused; retained because older phones require this identity key.
    readyUrl: z.url().max(8192),
  }),
]);
export type BrowserAttachTicketIdentity = z.infer<typeof BrowserAttachTicketIdentitySchema>;
const BrowserInitialNavigationUrlSchema = z
  .url()
  .max(8_192)
  .refine((value) => {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
  }, "Only HTTP and HTTPS addresses without credentials may open.");

export const InitialNavigationSchema = z.strictObject({
  operationKey: z.string().min(1).max(255),
  url: BrowserInitialNavigationUrlSchema.optional(),
  /** Host-issued only when navigation attribution is negotiated. */
  navigationId: z.uuid().optional(),
});
export type InitialNavigation = z.infer<typeof InitialNavigationSchema>;

export const InitialPageReadySchema = z.strictObject({
  operationKey: z.string().min(1).max(255),
  surfaceId: BrowserSurfaceIdSchema,
  navigation: z.enum(["blank", "submitted"]),
});
export type InitialPageReady = z.infer<typeof InitialPageReadySchema>;

/** Private bridge readiness; never a viewer message. */
const BrowserBridgeAttachedWireSchema = z.strictObject({
  type: z.literal("browser.attached"),
  standardCdpMode: StandardCdpModeSchema.optional(),
  initialPage: InitialPageReadySchema.optional(),
});
export function createBrowserBridgeAttachedSchema() {
  return BrowserBridgeAttachedWireSchema;
}
export const BrowserBridgeAttachedSchema = createBrowserBridgeAttachedSchema();
export type BrowserBridgeAttached = z.infer<typeof BrowserBridgeAttachedSchema>;

/** `ThisHomeAddresses` (`@opensteer/shared/homeAddress`) on the wire. */
export const BrowserHomeAddressesSchema = z.strictObject({
  origins: z.array(z.string().min(1).max(2_048)).max(8),
  loopbackPorts: z.array(z.number().int().min(1).max(65_535)).max(8),
  /** A networked Home's app host suffix: every name under it is the Home's app gateway's. */
  appHostSuffix: z.string().refine(isAppHostSuffix).optional(),
});
export type BrowserHomeAddresses = z.infer<typeof BrowserHomeAddressesSchema>;

export const BrowserAttachTicketClaimsSchema = z
  .strictObject({
    access: BrowserProfileAccessSchema,
    audience: z.literal("opensteer-browser-runtime"),
    creationOrigin: z.enum(["agent", "person"]),
    /**
     * Whom this attachment acts for, as the Home knows from the binding it
     * issued the ticket for. Issued only to a runtime advertising
     * `actorClaim`; a runtime given none falls back to `creationOrigin`.
     */
    actor: z.enum(["agent", "person"]).optional(),
    /** Authorizes an existing session on the runtime's raw CDP endpoint. */
    standardCdp: StandardCdpModeSchema.optional(),
    standardCdpAttempt: StandardCdpAttemptSchema.optional(),
    standardCdpLineage: z
      .strictObject({ attachmentId: z.uuid(), seedSurfaceId: BrowserSurfaceIdSchema })
      .optional(),
    standardCdpLease: z
      .object({
        generation: z.number().int().positive(),
        bindingId: z.string().min(1).max(512),
        bootId: z.uuid().optional(),
      })
      .strict()
      .optional(),
    passkeys: z.literal(1).optional(),
    navigationVersion: z.literal(1).optional(),
    wireVersion: z.literal(browserRuntimeWireVersion),
    operationExpiresAt: IsoDateTimeSchema,
    remainingBudgetMs: z.number().int().positive().max(20_000),
    initialNavigation: InitialNavigationSchema.optional(),
    /** May reconnect to the existing session, never create it. */
    reattach: z.literal(true).optional(),
    /** Host opt-in to navigation IDs and committed-document reports. */
    navigationAttributionVersion: z.literal(1).optional(),
    /**
     * The Host understands the editing contract (`editing.ts`): the runtime may
     * put `editingVersion` in its snapshot, accept editing commands and emit
     * editing kinds. Issued only to a runtime advertising `modules.browser.editing`.
     */
    editingVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    basicInput: z.literal(1).optional(),
    surfaceState: z.literal(1).optional(),
    /** V2 makes the isolated engine clipboard explicit; v1 implies true. */
    clipboard: z.boolean().optional(),
    tabRestoreVersion: z.literal(1).optional(),
    /** The Host relays `browser.popup.opened`, so the runtime may send it. */
    popupFollowVersion: z.literal(1).optional(),
    /**
     * The Host relays person autofill (`person-fill.ts`): the runtime may put
     * `personFillVersion` in its snapshot, emit `browser.autofill.*` and accept
     * `autofill.fill`; version 2 adds `browser.passwordSave.*` and
     * `passwordSave.answer`. Issued only on a Personal Deployment to a runtime
     * advertising `modules.browser.personFill`, at the version both support.
     */
    personFillVersion: PersonFillVersionSchema.optional(),
    initialSurfaceId: BrowserSurfaceIdSchema.optional(),
    /**
     * This Home's addresses when the ticket is issued (`ThisHomeAddresses`), before the browser's
     * first page loads: no page of a browser the Home owns loads one, the person's or an agent's
     * (G1). A route change later reaches a connected runtime as `home.addresses`.
     */
    homeAddresses: BrowserHomeAddressesSchema.optional(),
    expiresAt: IsoDateTimeSchema,
    identity: BrowserAttachTicketIdentitySchema,
    issuedAt: IsoDateTimeSchema,
    nonce: z.string().min(16).max(255),
    runtimeId: z.string().min(1).max(255),
    sessionId: BrowserSessionIdSchema,
    subject: z.string().min(1).max(255),
    /**
     * The view a person starts the browser from. The session's first page opens
     * at this size instead of the browser's default, before anything loads.
     */
    viewport: z
      .strictObject({
        height: z.number().int().positive().max(browserFrameLimits.maxHeight),
        width: z.number().int().positive().max(browserFrameLimits.maxWidth),
      })
      .refine((viewport) => browserFrameFits(viewport.width, viewport.height), {
        message: "The browser viewport exceeds the browser frame resource limit.",
      })
      .optional(),
  })
  .refine(
    (claims) =>
      claims.editingVersion === 2 ? claims.clipboard !== undefined : claims.clipboard === undefined,
    {
      path: ["clipboard"],
      message: "Editing v2 requires an explicit clipboard capability; other versions omit it.",
    },
  );
export type BrowserAttachTicketClaims = z.infer<typeof BrowserAttachTicketClaimsSchema>;

export const PooledBrowserAttachTicketClaimsSchema = BrowserAttachTicketClaimsSchema.safeExtend({
  pool: z.strictObject({
    slot: z.string().min(1).max(200),
    term: z.number().int().positive(),
    instance: z.uuid(),
    epoch: z.number().int().positive(),
    attachment: z.number().int().positive().optional(),
    /**
     * Only ends this session (the Home's end request, never an attach): the runtime tears it
     * down without reviving it, and refuses the ticket on every attach.
     */
    end: z.literal(true).optional(),
  }),
});
type PooledBrowserAttachTicketClaims = z.infer<typeof PooledBrowserAttachTicketClaimsSchema>;
export type RuntimeBrowserAttachTicketClaims = BrowserAttachTicketClaims &
  Partial<Pick<PooledBrowserAttachTicketClaims, "pool">>;

export const BrowserSurfaceSchema = z.strictObject({
  state: z.enum(["live", "suspended"]).optional(),
  canGoBack: z.boolean().optional(),
  canGoForward: z.boolean().optional(),
  active: z.boolean(),
  favicon: BrowserFaviconSchema.optional(),
  id: BrowserSurfaceIdSchema,
  /**
   * An agent set this page's size, which it shows instead of the person's
   * until the agent clears it or the person fits the page. Absent from an
   * older Browser Runtime.
   */
  sizedByAgent: z.boolean().optional(),
  /**
   * The page's own document is loading: from its main frame starting a load
   * until it stops, as a browser's tab spinner shows. A frame inside the page
   * loading on its own is not the tab loading. Absent while it is not loading,
   * and from an older Browser Runtime.
   */
  loading: z.boolean().optional(),
  navigationFailed: z.boolean().optional(),
  documentId: z.string().min(1).max(255).optional(),
  geometryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  order: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  openerId: BrowserSurfaceIdSchema.nullable().optional(),
  title: z.string().max(1_000),
  url: z.string().max(16_384),
});
export type BrowserSurface = z.infer<typeof BrowserSurfaceSchema>;

export const BrowserSurfacesSchema = z
  .array(BrowserSurfaceSchema)
  .superRefine((surfaces, context) => {
    const ids = new Set<string>();
    for (const [index, surface] of surfaces.entries()) {
      if (ids.has(surface.id)) {
        context.addIssue({
          code: "custom",
          message: "Browser surface IDs must be unique.",
          path: [index, "id"],
        });
      }
      ids.add(surface.id);
    }
    if (surfaces.length > 0 && surfaces.filter((surface) => surface.active).length !== 1) {
      context.addIssue({
        code: "custom",
        message: "A non-empty browser surface list must have exactly one active surface.",
      });
    }
  });

export const BrowserCdpMethodSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/)
  .max(160);
export const BrowserCdpSessionIdSchema = z.string().min(1).max(512);
export const BrowserCdpParametersSchema = z.record(z.string(), z.unknown());

export const browserScriptScreenshotMaxBytes = 323 * 1024;

export const BrowserCdpReplyBudgetSchema = z.strictObject({
  maxBytes: z
    .number()
    .int()
    .min(2)
    .max(1024 * 1024 - 4096),
  maxDepth: z.number().int().min(1).max(32),
  maxEntries: z.number().int().min(1).max(16_384),
  maxImageBytes: z.number().int().min(1).max(browserScriptScreenshotMaxBytes).optional(),
});

export const BrowserCdpCommandSchema = z.strictObject({
  method: BrowserCdpMethodSchema,
  parameters: BrowserCdpParametersSchema.optional(),
  sessionId: BrowserCdpSessionIdSchema.optional(),
});

/**
 * CDP answers every command with an object. A result absent in memory
 * vanishes from the JSON, and every receiver then refuses the answer.
 */
export const BrowserCdpResultSchema = z.record(z.string(), z.unknown());

export const BrowserCdpEventSchema = z.strictObject({
  method: BrowserCdpMethodSchema,
  parameters: BrowserCdpParametersSchema,
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sessionId: BrowserCdpSessionIdSchema.optional(),
  scriptAttachmentId: z.uuid().optional(),
});

const browserRequestBase = {
  ...browserBase,
  requestId: z.uuid(),
} as const;
const BrowserViewportDimensionSchema = z.number().finite().positive().max(16_384);

/** The canonical DPR-1 resource boundary for a Browser Session viewport. */
export function browserViewportFits(width: number, height: number): boolean {
  return browserFrameFits(width, height, 1);
}

export const BrowserDialogSchema = z.strictObject({
  /** This dialog, which an answer names, so it never reaches another one. */
  id: z.uuid(),
  message: z.string().max(10_000),
  surfaceId: BrowserSurfaceIdSchema,
  type: z.enum(["alert", "beforeunload", "confirm", "prompt"]),
});
export type BrowserDialog = z.infer<typeof BrowserDialogSchema>;

/**
 * A Browser Runtime gives up on a `state.import` it has not written within
 * this long, and never writes it afterwards. The Host waits longer, so a
 * failure it reports is always one the runtime reported first.
 */
export const browserStateImportRuntimeTimeoutMs = 20_000;
export const browserStateImportHostTimeoutMs = 30_000;

/** The longest answer a page's prompt dialog takes; answer fields stop there. */
export const browserPromptTextMaxLength = 10_000;
/** The most text one paste carries to a page; typing fields stop there. */
export const browserPasteTextMaxLength = 1_000_000;

/** Page cursors only: arbitrary CSS and custom cursor images never cross the wire. */
export const BrowserCursorSchema = z.enum([
  "default",
  "pointer",
  "text",
  "vertical-text",
  "crosshair",
  "move",
  "wait",
  "progress",
  "help",
  "not-allowed",
  "no-drop",
  "grab",
  "grabbing",
  "all-scroll",
  "col-resize",
  "row-resize",
  "n-resize",
  "s-resize",
  "e-resize",
  "w-resize",
  "ne-resize",
  "nw-resize",
  "se-resize",
  "sw-resize",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "zoom-in",
  "zoom-out",
]);
export type BrowserCursor = z.infer<typeof BrowserCursorSchema>;
const cursorSequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const BrowserSessionStateSchema = z.strictObject({
  runs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  viewed: z.array(BrowserSurfaceIdSchema),
  personUsed: z.array(BrowserSurfaceIdSchema),
  pinned: z.array(BrowserSurfaceIdSchema),
  keepAwake: z.boolean().optional(),
  /** Tabs a live Run or connected agent's session works in: slept last, under pressure only. */
  agentTabs: z.array(BrowserSurfaceIdSchema).optional(),
});
export type BrowserSessionState = z.infer<typeof BrowserSessionStateSchema>;

const BaselineBrowserClientMessageSchema = z
  .discriminatedUnion("type", [
    z.strictObject({ ...browserBase, type: z.literal("tabs.resync") }),
    BrowserSessionStateSchema.extend({ ...browserBase, type: z.literal("session.state") }),
    z.strictObject({
      ...browserBase,
      type: z.literal("session.saved"),
      stream: BrowserSavedTabStreamSchema,
    }),
    BrowserAgentAttachSchema.extend(browserBase),
    BrowserAgentDetachSchema.extend(browserBase),
    BrowserAgentActionSchema.extend(browserBase),
    z.strictObject({
      ...browserBase,
      type: z.literal("cursor.query"),
      surfaceId: BrowserSurfaceIdSchema,
      cursorSequence,
      pointSequence: cursorSequence,
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("cursor.reset"),
      surfaceId: BrowserSurfaceIdSchema,
    }),
    PasskeyResultSchema,
    z.strictObject({
      ...browserBase,
      type: z.literal("stream.demand"),
      surfaceId: BrowserSurfaceIdSchema,
      density: BrowserRasterDensitySchema,
      /** Host → runtime video encoder target bitrate in bits per second. */
      maxBitrateBps: z.number().int().min(100_000).max(20_000_000).optional(),
      /** Host → runtime video encoder frame-rate cap. */
      maxFps: z.number().int().min(1).max(60).optional(),
    }),
    PasskeyClaimSchema,
    PasskeyRespondSchema,
    z.strictObject({
      ...browserBase,
      /**
       * `false` follows the target without pictures: its dialogs and changes
       * still arrive, and no screencast starts for this consumer.
       */
      frames: z.literal(false).optional(),
      frameWindow: z.literal(1).optional(),
      captureRegion: z.literal(true).optional(),
      /**
       * Opt-in allowing H.264 Annex-B video frames alongside JPEG stills on
       * this subscription. Present only when the peer advertised `video`.
       */
      video: BrowserVideoCodecSchema.optional(),
      /**
       * Host-only opt-in enabling cumulative `stream.consumed` screencast flow
       * control (`maxFramesInFlight: 1, sendLastFrame: true`) on the runtime.
       */
      backpressure: z.literal(1).optional(),
      /** Marks this tab as selected by the person on Control admission (person-used parity with activateTab). */
      selected: z.literal(true).optional(),
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("stream.subscribe"),
    }),
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("stream.unsubscribe"),
    }),
    /** Requests an immediate H.264 IDR keyframe for this surface (coalesced by Host). */
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema,
      type: z.literal("stream.keyframe"),
    }),
    /** Host-only cumulative consumption watermark for runtime screencast flow control. */
    z.strictObject({
      ...browserBase,
      frameId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      surfaceId: BrowserSurfaceIdSchema,
      type: z.literal("stream.consumed"),
    }),
    /** Watch-only credit for the exact frame delivered on this subscription. */
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("stream.ack"),
      token: z.uuid(),
    }),
    /**
     * The person fits one page (tab) to their view: it takes this size and
     * loses any size an agent set on it. Every other page keeps its size.
     */
    z.strictObject({
      ...browserBase,
      height: z.number().int().positive().max(browserFrameLimits.maxHeight),
      surfaceId: BrowserSurfaceIdSchema,
      type: z.literal("viewport.set"),
      width: z.number().int().positive().max(browserFrameLimits.maxWidth),
    }),
    /**
     * The person's view of one page is this size, as a window's is: the page
     * takes it unless an agent set its own size there, and returns to it when
     * the agent clears that. A viewer sends it for what the person does on
     * their own screen — opening the page, choosing it, resizing the view —
     * never because another screen changed something.
     */
    z.strictObject({
      ...browserBase,
      height: z.number().int().positive().max(browserFrameLimits.maxHeight),
      surfaceId: BrowserSurfaceIdSchema,
      type: z.literal("viewport.follow"),
      width: z.number().int().positive().max(browserFrameLimits.maxWidth),
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("surface.activate"),
      surfaceId: BrowserSurfaceIdSchema,
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("surface.close"),
      surfaceId: BrowserSurfaceIdSchema,
    }),
    /**
     * A page the person opens. It starts at the size of the place they will
     * read it (`viewport`); without one it starts at the size the person's
     * view last gave this session.
     */
    z.strictObject({
      ...browserBase,
      type: z.literal("surface.open"),
      url: z.url().optional(),
      viewport: z
        .strictObject({
          height: z.number().int().positive().max(browserFrameLimits.maxHeight),
          width: z.number().int().positive().max(browserFrameLimits.maxWidth),
        })
        .optional(),
    }),
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("navigation.go"),
      /** Host-issued; never trusted from a consumer. */
      navigationId: z.uuid().optional(),
      url: z.url(),
      /** The person typed this address; their browsing history ranks it for completion. */
      typed: z.boolean().optional(),
    }),
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("navigation.back"),
    }),
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("navigation.forward"),
    }),
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("navigation.reload"),
      ignoreCache: z.boolean().optional(),
    }),
    /** Stops the page loading, as a browser's Stop does; offered only while it reports `loading`. */
    z.strictObject({
      ...browserBase,
      surfaceId: BrowserSurfaceIdSchema.optional(),
      type: z.literal("navigation.stop"),
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("input.pointer"),
      cursorSequence: cursorSequence.optional(),
      geometryRevision: z.number().int().nonnegative().optional(),
      captureRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      modifiers: EditingModifiersSchema.optional(),
      buttons: z.number().int().min(0).max(7).optional(),
      targeted: z.boolean().optional(),
      /** Host-issued in editing sessions: names the controller a page write or menu this input causes belongs to. */
      consumerToken: z.uuid().optional(),
      /** Leave clears this producer's hover only, without ending a held drag. */
      action: z.enum(["down", "move", "up", "leave"]),
      button: z.enum(["none", "left", "middle", "right"]),
      clickCount: z.number().int().min(1).max(3).optional(),
      surfaceId: BrowserSurfaceIdSchema,
      viewportHeight: BrowserViewportDimensionSchema,
      viewportWidth: BrowserViewportDimensionSchema,
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("input.wheel"),
      /** Both axes are fractional remote CSS pixels. DOM lines use 16px; pages use the remote viewport per axis. */
      geometryRevision: z.number().int().nonnegative().optional(),
      captureRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      modifiers: EditingModifiersSchema.optional(),
      targeted: z.boolean().optional(),
      deltaX: z.number().finite().min(-100_000).max(100_000),
      deltaY: z.number().finite().min(-100_000).max(100_000),
      surfaceId: BrowserSurfaceIdSchema,
      viewportHeight: BrowserViewportDimensionSchema,
      viewportWidth: BrowserViewportDimensionSchema,
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("input.cancel"),
      surfaceId: BrowserSurfaceIdSchema.optional(),
      /**
       * The producer's viewer left for good, not just its stream. Sent only to a
       * runtime with person fill 2, which ends that viewer's save offers.
       */
      ended: z.literal(true).optional(),
    }),
    /**
     * A key press carries no field context, by design: it goes to whatever has focus when it
     * arrives, as a key on a keyboard does. (A paste, an edit, a composition and a command name
     * the field they were made for.)
     */
    z.strictObject({
      ...browserBase,
      type: z.literal("input.key"),
      targeted: z.boolean().optional(),
      consumerToken: z.uuid().optional(),
      action: z.enum(["down", "up"]),
      code: z.string().max(100),
      key: z.string().max(100),
      /** `primary`, `location` and `repeat` exist only in editing sessions (`editingVersion`). */
      modifiers: EditingModifiersSchema,
      location: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
      repeat: z.boolean().optional(),
      surfaceId: BrowserSurfaceIdSchema,
      text: z.string().max(10_000).optional(),
    }),
    /** Editing sessions only: what a chord means; the runtime performs its own platform's chord for it. */
    z.strictObject({
      ...browserBase,
      type: z.literal("input.command"),
      targeted: z.boolean().optional(),
      consumerToken: z.uuid().optional(),
      surfaceId: BrowserSurfaceIdSchema,
      command: EditingCommandSchema,
      /**
       * The context of the field the command was made for (CV1), always. A move or the backward
       * deletion under an earlier context of the focused field applies at its caret; any command
       * under another field's context is refused alone. A target with no field contexts (a Mac
       * app, a phone screen) takes its commands on its own wire, display.input, which carries
       * none.
       */
      contextId: EditingContextIdSchema,
      /**
       * CZ7: a move computed from the edit this producer sent just before: refused when that
       * edit was. A person's own move carries nothing.
       */
      follows: z.literal(true).optional(),
    }),
    /** Editing sessions only: the composition in progress, shown live in the page. */
    z.strictObject({
      ...browserBase,
      type: z.literal("input.compose"),
      targeted: z.boolean().optional(),
      surfaceId: BrowserSurfaceIdSchema,
      composition: EditingCompositionSchema,
    }),
    /** Editing sessions only: a committed composition or a verified replacement. */
    z.strictObject({
      ...browserBase,
      type: z.literal("input.text"),
      targeted: z.boolean().optional(),
      surfaceId: BrowserSurfaceIdSchema,
      edit: EditingTextEditSchema,
      /** P2 (S2): an insertion over a selection follows its selection-removal edit as one unit. */
      follows: z.literal(true).optional(),
    }),
    /**
     * Editing sessions only. The person's copy or cut: the runtime performs its
     * platform's chord with the native editing command inside an isolated
     * clipboard scope and answers `clipboard.result` to this controller.
     */
    z.strictObject({
      ...browserBase,
      type: z.enum(["clipboard.copy", "clipboard.cut"]),
      targeted: z.boolean().optional(),
      consumerToken: z.uuid().optional(),
      surfaceId: BrowserSurfaceIdSchema,
      operationId: EditingClipboardOperationIdSchema,
      /** PH5: the context of the field it was made for, refused whole in any other. */
      contextId: EditingContextIdSchema,
    }),
    /**
     * Editing sessions only. The person's paste: its bytes follow in
     * `clipboard.part` messages and it runs, in its place in the lane, once all
     * have arrived. Distinct from `clipboard.paste`, which baseline viewers use to type.
     */
    z.strictObject({
      ...browserBase,
      type: z.literal("clipboard.paste-data"),
      targeted: z.boolean().optional(),
      consumerToken: z.uuid().optional(),
      surfaceId: BrowserSurfaceIdSchema,
      operationId: EditingClipboardOperationIdSchema,
      items: EditingClipboardItemsSchema,
      /**
       * CZ5: a paste is one act on one field: the context of the field it was made for. The page
       * refuses it whole when that field is no longer the one focused, as it does an edit.
       */
      contextId: EditingContextIdSchema,
      /** PH2: set when this paste follows a selection-deletion edit so both fail as one unit. */
      follows: z.literal(true).optional(),
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("clipboard.part"),
      part: EditingClipboardPartSchema,
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("dialog.respond"),
      accept: z.boolean(),
      /** The dialog the person answers, as `browser.dialog.changed` named it. */
      surfaceId: BrowserSurfaceIdSchema.optional(),
      dialogId: z.uuid(),
      promptText: z.string().max(browserPromptTextMaxLength).optional(),
    }),
    z.strictObject({
      ...browserBase,
      type: z.literal("clipboard.paste"),
      targeted: z.boolean().optional(),
      surfaceId: BrowserSurfaceIdSchema,
      text: z.string().max(browserPasteTextMaxLength),
      /** CZ5: the context of the field it was made for, refused whole in any other. */
      contextId: EditingContextIdSchema,
      /** PH2: set when this paste follows a selection-deletion edit so both fail as one unit. */
      follows: z.literal(true).optional(),
    }),
    z.strictObject({
      ...browserRequestBase,
      command: BrowserCdpCommandSchema,
      replyBudget: BrowserCdpReplyBudgetSchema.optional(),
      scriptAttachmentId: z.uuid().optional(),
      scriptEventBudget: BrowserCdpReplyBudgetSchema.optional(),
      actorToken: z.uuid().optional(),
      attachmentId: z.uuid().optional(),
      /**
       * The command is a connected agent's work, as the Home decided for its attachment. Sent only
       * to a runtime advertising `connectionCommands`, which then holds the standard CDP lists, the
       * auto-attach limit and the clipboard and permission rules itself.
       */
      connection: z.literal(true).optional(),
      /**
       * The Home's authority rule admitted this execution to persist or remove profile Chrome
       * extensions (`Extensions.loadUnpacked`, `Extensions.uninstall`): Full access with personal
       * context on the person's own lineage. Omitted everywhere else; never defaulted on.
       */
      manageExtensions: z.literal(true).optional(),
      /** Host-only attribution for Page.navigate and Opensteer.openTab. */
      navigationId: z.uuid().optional(),
      type: z.literal("cdp.command"),
    }),
    /**
     * Host-only. This Home's addresses changed (Remote access on, off, a new route): the runtime
     * holds them from now on, for every page of its browser (G1).
     */
    z.strictObject({
      ...browserBase,
      homeAddresses: BrowserHomeAddressesSchema,
      type: z.literal("home.addresses"),
    }),
    /**
     * Host-only; the Host never relays it from a viewer or an agent. Replaces
     * every cookie the site scope covers (`browserSiteCookieMatches`) with
     * `cookies` in the session's browser context. For a profile-backed session
     * that context is the profile's, so every session on it signs in. The
     * Host-generated `operationId` correlates the `state.import.result` reply.
     */
    z.strictObject({
      ...browserBase,
      cookies: z.array(BrowserCookieSchema).max(maxBrowserSourceCookies),
      operationId: z.uuid(),
      site: BrowserSiteSchema,
      type: z.literal("state.import"),
    }),
    /**
     * Host-only. Asks a Runtime that advertised `signIn` what Opensteer
     * Passwords on its Mac can do for this site,
     * without asking the person.
     */
    z.strictObject({
      ...browserBase,
      probeId: z.uuid(),
      site: BrowserSiteSchema,
      type: z.literal("signin.probe"),
    }),
    /** Host-only. Authorizes field fills without releasing a value to the Host. */
    z.strictObject({
      ...browserBase,
      expiresAt: z.iso.datetime({ offset: true }),
      operationId: z.uuid(),
      requester: PasswordSignInRequesterSchema,
      site: BrowserSiteSchema,
      type: z.literal("login.authorize"),
    }),
    z.strictObject({
      ...browserBase,
      operationId: z.uuid(),
      reason: PasswordSignInCancelReasonSchema,
      type: z.literal("login.cancel"),
    }),
    /**
     * A person's choice in an autofill offer. Only the offer's viewer may send
     * it; the Host stamps `producerId` and never trusts one a viewer supplies.
     */
    z.strictObject({
      ...browserBase,
      type: z.literal("autofill.fill"),
      surfaceId: BrowserSurfaceIdSchema,
      offerId: z.uuid(),
      loginId: z.uuid(),
      revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      producerId: z.uuid().optional(),
    }),
    /**
     * A person's answer to a save offer: Save, or Not now. Only the offer's
     * viewer may send it; the Host stamps `producerId` as for `autofill.fill`.
     */
    z.strictObject({
      ...browserBase,
      type: z.literal("passwordSave.answer"),
      surfaceId: BrowserSurfaceIdSchema,
      offerId: z.uuid(),
      save: z.boolean(),
      producerId: z.uuid().optional(),
    }),
    /** Host → Runtime: start streaming `surfaceId` over the dedicated binary media link under `stream`. */
    z.strictObject({
      ...browserBase,
      type: z.literal("media.start"),
      stream: z.number().int().positive().max(0xffff_ffff),
      surfaceId: BrowserSurfaceIdSchema,
      maxLongSide: z.number().int().min(64).max(16_384),
      maxBitrateBps: z.number().int().min(100_000).max(50_000_000),
      maxFps: z.number().int().min(1).max(60),
      minGeneration: z.number().int().min(1).max(0xffff).optional(),
    }),
    /** Host → Runtime: stop streaming `stream` (`surfaceId`). */
    z.strictObject({
      ...browserBase,
      type: z.literal("media.stop"),
      stream: z.number().int().positive().max(0xffff_ffff),
      surfaceId: BrowserSurfaceIdSchema,
    }),
  ])
  .superRefine((message, context) => {
    const viewport =
      message.type === "viewport.set" || message.type === "viewport.follow"
        ? message
        : message.type === "surface.open"
          ? message.viewport
          : undefined;
    if (viewport && !browserViewportFits(viewport.width, viewport.height)) {
      context.addIssue({
        code: "custom",
        message: "The browser viewport exceeds the browser frame resource limit.",
      });
    }
  });
export const BrowserClientMessageSchema = z.union([
  BaselineBrowserClientMessageSchema,
  PasskeyCancelSchema,
]);
export type BrowserClientMessage = z.infer<typeof BrowserClientMessageSchema>;

export const BrowserViewerSnapshotSchema = z
  .strictObject({
    access: BrowserProfileAccessSchema,
    dialog: BrowserDialogSchema.nullable(),
    ...browserBase,
    sessionId: BrowserSessionIdSchema,
    state: z.literal("ready"),
    passkeys: PasskeyModeSchema.optional(),
    passkeyConsumerToken: z.uuid().optional(),
    /** Host → viewer only: its own token, for a client whose input never crosses this socket. */
    consumerToken: z.uuid().optional(),
    targetedStreamingVersion: z.literal(1).optional(),
    inputLanesVersion: z.literal(1).optional(),
    /** Runtime → Host only; permits Host-issued navigationId on navigation commands. */
    navigationAttributionVersion: z.literal(1).optional(),
    /** Present only when the attach ticket claimed it, and projected only to viewers that opted in. */
    editingVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    basicInput: z.literal(1).optional(),
    surfaceState: z.literal(1).optional(),
    /** Only v2 carries this flag; v1 implies an isolated engine clipboard. */
    clipboard: z.boolean().optional(),
    /** Present only when the attach ticket claimed it, and projected only to viewers that opted in. */
    personFillVersion: PersonFillVersionSchema.optional(),
    inventoryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    /** Host → viewer only: video codecs available on this socket when the viewer opted in. */
    video: z.array(BrowserVideoCodecSchema).min(1).max(4).optional(),
    surfaces: BrowserSurfacesSchema,
    type: z.literal("browser.snapshot"),
  })
  .superRefine((snapshot, context) => {
    if (
      snapshot.editingVersion === 2
        ? snapshot.clipboard === undefined
        : snapshot.clipboard !== undefined
    )
      context.addIssue({
        code: "custom",
        path: ["clipboard"],
        message: "Editing v2 requires an explicit clipboard capability; other versions omit it.",
      });
    const dialog = snapshot.dialog;
    if (dialog && !snapshot.surfaces.some(({ id }) => id === dialog.surfaceId)) {
      context.addIssue({
        code: "custom",
        message: "The browser dialog must reference a surface in the snapshot.",
        path: ["dialog", "surfaceId"],
      });
    }
  });

const {
  surfaces: _viewerSurfaces,
  inventoryRevision: _viewerInventoryRevision,
  video: _viewerVideo,
  ...runtimeSnapshotShape
} = BrowserViewerSnapshotSchema.shape;
export const BrowserRuntimeSnapshotSchema = z
  .strictObject({
    ...runtimeSnapshotShape,
    cdpReplyBudget: z.literal(1).optional(),
    scriptAttachments: z.literal(1).optional(),
    scriptCancellation: z.literal(1).optional(),
  })
  .superRefine((snapshot, context) => {
    if (
      snapshot.editingVersion === 2
        ? snapshot.clipboard === undefined
        : snapshot.clipboard !== undefined
    )
      context.addIssue({
        code: "custom",
        path: ["clipboard"],
        message: "Editing v2 requires an explicit clipboard capability; other versions omit it.",
      });
  });

export const BrowserRuntimeActivitySchema = z.strictObject({
  type: z.literal("browser.activity"),
  actorToken: z.uuid(),
  surfaceId: BrowserSurfaceIdSchema,
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  geometryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  pointer: z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).nullable(),
});
export type BrowserRuntimeActivity = z.infer<typeof BrowserRuntimeActivitySchema>;

/** Runtime → Host only: one fact per Host-issued navigation, independent of surface churn. */
export const BrowserNavigationCommittedSchema = z.strictObject({
  type: z.literal("navigation.committed"),
  navigationId: z.uuid(),
  surfaceId: BrowserSurfaceIdSchema,
  documentId: z.string().min(1).max(255),
  url: z.url(),
});
export type BrowserNavigationCommitted = z.infer<typeof BrowserNavigationCommittedSchema>;

const BaselineBrowserServerMessageSchema = z.discriminatedUnion("type", [
  BrowserAgentResultSchema,
  BrowserAgentErrorSchema,
  BrowserAgentEventSchema,
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.cursor"),
    surfaceId: BrowserSurfaceIdSchema,
    consumerToken: z.uuid(),
    cursorSequence,
    documentId: z.string().min(1).max(255),
    geometryRevision: cursorSequence,
    captureRevision: cursorSequence,
    cursor: BrowserCursorSchema,
  }),
  BrowserPasskeyOfferSchema,
  BrowserPasskeyWithdrawnSchema,
  BrowserPasskeyNoticeSchema,
  BrowserRuntimeActivitySchema,
  BrowserNavigationCommittedSchema,
  z.strictObject({ type: z.literal("browser.tabs"), stream: BrowserTabStreamSchema }),
  z.strictObject({
    type: z.literal("browser.tab.icon"),
    key: BrowserIconKeySchema,
    favicon: BrowserFaviconSchema,
  }),
  z.strictObject({
    ...browserBase,
    dialog: BrowserDialogSchema.nullable(),
    type: z.literal("browser.dialog.changed"),
    surfaceId: BrowserSurfaceIdSchema.optional(),
  }),
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.status"),
    state: z.enum(["closing", "closed"]),
    reason: z.literal("retired").optional(),
  }),
  /**
   * The page selection captured when a copy or cut chord reaches the remote
   * browser, so streaming clients can land it on their local clipboard.
   */
  z.strictObject({
    ...browserBase,
    type: z.literal("clipboard.data"),
    consumerToken: z.uuid().optional(),
    surfaceId: BrowserSurfaceIdSchema.optional(),
    text: z.string().min(1).max(1_000_000),
  }),
  /**
   * The editing kinds below exist only in editing sessions and reach only
   * viewers that negotiated a compatible editing version.
   */
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.editing"),
    surfaceId: BrowserSurfaceIdSchema,
    geometryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    context: EditingContextSchema,
  }),
  /** The outcome of this controller's copy, cut or paste; copied data follows in parts. */
  z.strictObject({
    ...browserBase,
    type: z.literal("clipboard.result"),
    consumerToken: z.uuid().optional(),
    surfaceId: BrowserSurfaceIdSchema,
    operationId: EditingClipboardOperationIdSchema,
    outcome: EditingClipboardOutcomeSchema,
    items: EditingClipboardItemsSchema.optional(),
  }),
  /** What the page wrote to the clipboard because of this controller's input; data follows in parts. */
  z.strictObject({
    ...browserBase,
    type: z.literal("clipboard.written"),
    consumerToken: z.uuid().optional(),
    surfaceId: BrowserSurfaceIdSchema,
    operationId: EditingClipboardOperationIdSchema,
    items: EditingClipboardItemsSchema,
  }),
  z.strictObject({
    ...browserBase,
    type: z.literal("clipboard.part"),
    consumerToken: z.uuid().optional(),
    part: EditingClipboardPartSchema,
  }),
  /** A right-click the page did not handle, for the controller who made it. */
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.contextmenu"),
    consumerToken: z.uuid().optional(),
    surfaceId: BrowserSurfaceIdSchema,
    geometryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    editable: z.boolean(),
    selection: z.boolean(),
    linkUrl: z.string().max(browserPersonalTabUrlMaxLength).optional(),
  }),
  /**
   * Saved logins for a login field the named viewer just activated. Sent only
   * to that viewer and never stored. The same `offerId` again moves its anchor.
   */
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.autofill.offer"),
    consumerToken: z.uuid(),
    surfaceId: BrowserSurfaceIdSchema,
    offerId: z.uuid(),
    role: PersonFillRoleSchema,
    geometryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    anchor: PersonFillAnchorSchema,
    accounts: z.array(PersonFillAccountViewSchema).min(1).max(personFillMaxAccounts),
  }),
  /** The offer's field lost its place: another field, a navigation, an agent, or a fill. */
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.autofill.withdrawn"),
    consumerToken: z.uuid(),
    surfaceId: BrowserSurfaceIdSchema,
    offerId: z.uuid(),
  }),
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.autofill.result"),
    consumerToken: z.uuid(),
    surfaceId: BrowserSurfaceIdSchema,
    offerId: z.uuid(),
    status: PersonFillStatusSchema,
  }),
  /**
   * Asks the viewer whose typing it was whether to save the login it just
   * signed in with. Sent only to that viewer, after the sign-in looks done,
   * and never stored.
   */
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.passwordSave.offer"),
    consumerToken: z.uuid(),
    surfaceId: BrowserSurfaceIdSchema,
    offerId: z.uuid(),
    offer: PersonSaveOfferSchema,
  }),
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.passwordSave.ended"),
    consumerToken: z.uuid(),
    surfaceId: BrowserSurfaceIdSchema,
    offerId: z.uuid(),
    status: PersonSaveStatusSchema,
  }),
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.stream.state"),
    surfaceId: BrowserSurfaceIdSchema,
    state: z.enum(["admitted", "capacity"]),
  }),
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.error"),
    error: ProtocolErrorSchema,
    operationId: z.uuid().optional(),
  }),
  /**
   * The viewer named by `consumerToken` opened this popup with its own input.
   * Sent once and never stored: each viewer owns what it shows, so this is an
   * event for one of them, not a fact about the tab.
   */
  z.strictObject({
    ...browserBase,
    type: z.literal("browser.popup.opened"),
    surfaceId: BrowserSurfaceIdSchema,
    openerSurfaceId: BrowserSurfaceIdSchema.optional(),
    consumerToken: z.uuid(),
  }),
  z.strictObject({
    ...browserRequestBase,
    result: BrowserCdpResultSchema,
    type: z.literal("cdp.result"),
  }),
  z.strictObject({
    ...browserBase,
    event: BrowserCdpEventSchema,
    type: z.literal("cdp.event"),
  }),
  z.strictObject({
    ...browserRequestBase,
    error: ProtocolErrorSchema,
    type: z.literal("cdp.error"),
  }),
  z.strictObject({
    ...browserBase,
    error: ProtocolErrorSchema.nullable(),
    operationId: z.uuid(),
    type: z.literal("state.import.result"),
  }),
  z.strictObject({
    ...browserBase,
    passwords: PasswordSignInAvailabilitySchema,
    probeId: z.uuid(),
    type: z.literal("signin.probe.result"),
  }),
  z.strictObject({
    ...browserBase,
    need: z.literal("approval").nullable(),
    operationId: z.uuid(),
    type: z.literal("login.needs"),
  }),
  z.strictObject({
    ...browserBase,
    operationId: z.uuid(),
    outcome: LoginAuthorizationOutcomeSchema,
    type: z.literal("login.result"),
  }),
  z.strictObject({
    ...browserBase,
    operationId: z.uuid(),
    type: z.literal("login.ended"),
  }),
]);
export const BrowserRuntimeServerMessageSchema = z.union([
  BrowserRuntimeSnapshotSchema,
  BaselineBrowserServerMessageSchema,
  PasskeyCeremonySchema,
  PasskeyRuntimeCancelSchema,
  BrowserPasskeyRequestSchema,
]);
export type BrowserRuntimeServerMessage = z.infer<typeof BrowserRuntimeServerMessageSchema>;
export const BrowserServerMessageSchema = z.union([
  BrowserViewerSnapshotSchema,
  z.strictObject({
    type: z.literal("browser.surface"),
    surfaceId: BrowserSurfaceIdSchema,
    surface: BrowserViewerSurfaceSchema.nullable(),
    icon: BrowserIconKeySchema.nullable().optional(),
    subscriptionRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  }),
  BaselineBrowserServerMessageSchema,
  PasskeyCeremonySchema,
  PasskeyRuntimeCancelSchema,
  BrowserPasskeyRequestSchema,
]);
export type BrowserServerMessage = z.infer<typeof BrowserServerMessageSchema>;

/** Top-left page-DIP region, independent of the full ledger layout. */
export const BrowserCaptureDescriptorSchema = z.strictObject({
  width: BrowserViewportDimensionSchema,
  height: BrowserViewportDimensionSchema,
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BrowserCaptureDescriptor = z.infer<typeof BrowserCaptureDescriptorSchema>;

export const BrowserBinaryFrameHeaderSchema = z
  .strictObject({
    capture: BrowserCaptureDescriptorSchema.optional(),
    /** RFC 6381 codec string for H.264 video chunks (for example `avc1.640033`). */
    codec: z.string().min(4).max(32).optional(),
    encoding: z.enum(["jpeg", "png", "webp", "h264"]),
    frameId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /** Monotonic video encoder epoch; every new generation starts with `key: true, seq: 1`. */
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    geometryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    /** True when this H.264 Annex-B access unit is an IDR keyframe carrying SPS/PPS. */
    key: z.boolean().optional(),
    /** Monotonic presentation timestamp in microseconds for H.264 video chunks. */
    pts: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    rasterHeight: z.number().int().positive().max(browserFrameLimits.maxHeight),
    rasterWidth: z.number().int().positive().max(browserFrameLimits.maxWidth),
    /** Contiguous 1-based sequence within `generation` for H.264 video chunks. */
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    subscriptionRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    surfaceId: BrowserSurfaceIdSchema,
    viewportHeight: BrowserViewportDimensionSchema,
    viewportWidth: BrowserViewportDimensionSchema,
    /**
     * Present only on Watch frames. The viewer echoes it in `stream.ack` once it
     * is done with the picture, shown or dropped; that is the credit for the next.
     */
    watchToken: z.uuid().optional(),
  })
  .superRefine((header, context) => {
    if (
      header.capture &&
      (header.capture.width > header.viewportWidth ||
        header.capture.height > header.viewportHeight ||
        header.geometryRevision === undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["capture"],
        message: "The browser capture region must fit its layout and name its geometry revision.",
      });
    }
    const isH264 = header.encoding === "h264";
    const hasCodec = header.codec !== undefined;
    const hasKey = header.key !== undefined;
    const hasGeneration = header.generation !== undefined;
    const hasSeq = header.seq !== undefined;
    const hasPts = header.pts !== undefined;
    if (isH264) {
      if (!hasCodec || !hasKey || !hasGeneration || !hasSeq || !hasPts) {
        context.addIssue({
          code: "custom",
          path: ["encoding"],
          message: "H.264 browser frames require codec, key, generation, seq and pts.",
        });
      }
    } else if (hasCodec || hasKey || hasGeneration || hasSeq || hasPts) {
      context.addIssue({
        code: "custom",
        path: ["encoding"],
        message: "Only H.264 browser frames may carry codec, key, generation, seq or pts.",
      });
    }
  });
export type BrowserBinaryFrameHeader = z.infer<typeof BrowserBinaryFrameHeaderSchema>;
/**
 * How the Host ends a browser viewer socket. A viewer reconnects after any
 * close except the two final ones: a message the protocol does not allow, and
 * a person who can no longer see the session.
 */
export const browserViewerCloseCodes = {
  /** The login that opened the socket ended or expired; reconnect with the current one. */
  loginEnded: 1008,
  /** The viewer could not be served for now: it fell behind, or access could not be read. */
  tryAgain: 1013,
  protocolViolation: 4002,
  accessEnded: 4003,
} as const;

/**
 * A profile lives on one computer, its home, chosen when it is made and never
 * changed: its sign-ins exist only there. Null for a profile from before homes
 * that has not been opened yet, and from a Host older than this field.
 */
export const BrowserProfileSchema = z.object({
  homeRunnerId: RunnerIdSchema.nullable().default(null),
  id: BrowserProfileIdSchema,
  name: z.string().min(1).max(120),
  /** The profile an AI engine signs in through: never offered to a connected agent's grant. */
  purpose: z.literal("engine-sign-in").optional(),
});
export type BrowserProfile = z.infer<typeof BrowserProfileSchema>;

export type BrowserPlacementSelector = z.infer<typeof BrowserPlacementSelectorSchema>;

export const BrowserPlacementSchema = z.object({
  available: z.boolean(),
  /**
   * The work locations this computer also runs agents on. Default placement
   * follows it, which is now an enrolled fact rather than a claim the machine
   * made about itself.
   */
  environmentIds: z.array(EnvironmentIdSchema).max(100),
  kind: z.literal("runner"),
  label: z.string().min(1).max(120),
  runnerId: RunnerIdSchema,
  runtimeId: z.string().min(1).max(255).nullable(),
  unavailableReason: z.string().trim().min(1).max(500).optional(),
});
export type BrowserPlacement = z.infer<typeof BrowserPlacementSchema>;

export type HostedBrowserSessionState = z.infer<typeof HostedBrowserSessionStateSchema>;

/**
 * Where a page is, as a person may see it at a glance: the origin of a web
 * page, `about:` pages whole, and only the scheme of anything else, so a local
 * file's path or a page's query never leaves the browser this way. Chromium's
 * error document names no site, and clients before the pure site check refuse
 * its scheme, including from a saved tab that still holds that address.
 */
export function browserPageSite(address: string): string {
  try {
    const url = new URL(address);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
    if (url.protocol === "about:") return url.href.slice(0, 2048);
    if (url.protocol === "chrome-error:") return "";
    return url.protocol;
  } catch {
    return "";
  }
}

const browserPageOriginPattern = /^https?:\/\/[^\s/?#@\\]+$/u;
const browserPageSchemePattern = /^[a-z][a-z\d+.-]*:$/u;

/**
 * Whether a string is something `browserPageSite` could return. It reads the
 * text alone because `URL` does not agree across runtimes: Chromium refuses
 * `new URL("chrome-error:")`, which Node and Hermes accept.
 */
export function isBrowserPageSite(site: string): boolean {
  return (
    site === "" ||
    site.startsWith("about:") ||
    browserPageOriginPattern.test(site) ||
    browserPageSchemePattern.test(site)
  );
}

/**
 * One durable use of a browser by a conversation: its membership (no Run, no
 * page), a page a person included (no Run), or a page a Run used. The title
 * and site are what the page showed at that use, so a link to a browser that
 * has since ended can still say which site it was.
 */
export const BrowserSessionUseSchema = z.object({
  threadId: ThreadIdSchema,
  runId: RunIdSchema.nullable(),
  tabId: BrowserSurfaceIdSchema.nullable().optional(),
  firstUsedAt: IsoDateTimeSchema,
  lastUsedAt: IsoDateTimeSchema,
  pageTitle: z.string().max(256).nullable().optional(),
  /** The page's origin (scheme, host and port), never its path or query. */
  pageSite: z.string().max(2048).nullable().optional(),
});
export type BrowserSessionUse = z.infer<typeof BrowserSessionUseSchema>;

export const browserUsageRunBatchSize = 16;
/** The most recently used sessions in one conversation read. */
export const browserUsageSessionsPerRead = 100;
/**
 * The most distinct pages one Run, or the people in a conversation, report for
 * one session; the most recently used are kept.
 */
export const browserUsageTabsPerRun = 8;
export const BrowserSessionUsageProjectionSchema = BrowserSessionUseSchema.extend({
  sessionId: BrowserSessionIdSchema,
});
export type BrowserSessionUsageProjection = z.infer<typeof BrowserSessionUsageProjectionSchema>;
export const ThreadBrowserUsageSchema = z.object({
  threadId: ThreadIdSchema,
  // Per session this conversation used most recently: one
  // membership, the latest pages people included, and the latest
  // `browserUsageTabsPerRun` pages each requested Run used.
  uses: z
    .array(BrowserSessionUsageProjectionSchema)
    .max(
      browserUsageSessionsPerRead * ((browserUsageRunBatchSize + 1) * browserUsageTabsPerRun + 1),
    ),
});

export type BrowserPagePresence = z.infer<typeof BrowserPagePresenceSchema>;

export const browserCaptureMaxTargets = 8;
export const BrowserContextEligibilitySchema = z.enum(["eligible", "blocked", "unknown"]);
export const BrowserTabIconInputSchema = z.union([
  z.strictObject({ tabId: BrowserSurfaceIdSchema, iconRef: BrowserTabIconRefSchema }),
  z.strictObject({ sessionId: BrowserSessionIdSchema, iconRef: BrowserTabIconRefSchema }),
]);
export const BrowserTabIconResultSchema = z.object({ favicon: BrowserFaviconSchema.nullable() });
export type BrowserTabIconInput = z.infer<typeof BrowserTabIconInputSchema>;
export type BrowserTabIconResult = z.infer<typeof BrowserTabIconResultSchema>;

/**
 * A small still of one page tab for the person's own app: the last picture the Home already
 * carried of it, or none. `have` is the revision the reader holds, answered with `unchanged`
 * and no image when it is still the newest.
 */
export const BrowserTabStillInputSchema = z.strictObject({
  tabId: BrowserSurfaceIdSchema,
  have: z.string().min(1).max(96).optional(),
});
export const BrowserTabStillSchema = z.object({
  revision: z.string().min(1).max(96),
  image: z
    .string()
    .max(700_000)
    .regex(/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/u),
  width: z.number().int().positive().max(4096),
  height: z.number().int().positive().max(16384),
});
export const BrowserTabStillResultSchema = z.object({
  still: BrowserTabStillSchema.nullable(),
  unchanged: z.literal(true).optional(),
});
export type BrowserTabStillInput = z.infer<typeof BrowserTabStillInputSchema>;
export type BrowserTabStill = z.infer<typeof BrowserTabStillSchema>;
export type BrowserTabStillResult = z.infer<typeof BrowserTabStillResultSchema>;

/** A browsing-history address: web only, without credentials. */
export const BrowserHistoryUrlSchema = z
  .url()
  .max(2048)
  .refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  }, "Only HTTP and HTTPS addresses without credentials enter browsing history.");
export const browserHistoryMaxEntries = 300;
export const browserHistoryRetentionMs = 90 * 86_400_000;
/** A page a person loaded in one browser profile, at the address it committed. */
export const BrowserHistoryEntrySchema = z.object({
  url: BrowserHistoryUrlSchema,
  title: z.string().max(200),
  typedCount: z.number().int().nonnegative().safe(),
  visitCount: z.number().int().positive().safe(),
  lastVisitAt: z.iso.datetime(),
});
export type BrowserHistoryEntry = z.infer<typeof BrowserHistoryEntrySchema>;
export const BrowserHistoryInputSchema = z.strictObject({ profileId: BrowserProfileIdSchema });
/** A profile's history, newest first, and the retained icon of each site in it. */
export const BrowserHistorySchema = z.object({
  entries: z.array(BrowserHistoryEntrySchema).max(browserHistoryMaxEntries),
  icons: z
    .array(z.object({ origin: BrowserHistoryUrlSchema, iconRef: BrowserTabIconRefSchema }))
    .max(browserHistoryMaxEntries),
});
export type BrowserHistory = z.infer<typeof BrowserHistorySchema>;
export const browserHistoryIconsMaxRefs = 24;
export const BrowserHistoryIconsInputSchema = z.strictObject({
  profileId: BrowserProfileIdSchema,
  iconRefs: z.array(BrowserTabIconRefSchema).min(1).max(browserHistoryIconsMaxRefs),
});
/** The asked icons the profile's history still retains; a ref it no longer holds is absent. */
export const BrowserHistoryIconsSchema = z.object({
  icons: z
    .array(z.object({ iconRef: BrowserTabIconRefSchema, favicon: BrowserFaviconSchema }))
    .max(browserHistoryIconsMaxRefs),
});
export type BrowserHistoryIcons = z.infer<typeof BrowserHistoryIconsSchema>;

/** Tab operations use the command channel with or without CDP; the Host admits each caller. */
export const browserHostMethods = {
  openTab: "Opensteer.openTab",
  closeTab: "Opensteer.closeTab",
  fenceTab: "Opensteer.fenceTab",
  resumeTab: "Opensteer.resumeTab",
  listTabs: "Opensteer.listTabs",
  contextCandidate: "Opensteer.contextCandidate",
  closeScriptAttachment: "Opensteer.closeScriptAttachment",
  cancelScriptCommand: "Opensteer.cancelScriptCommand",
} as const;
export const TargetedBrowserClientMessageSchema = BrowserClientMessageSchema.superRefine(
  (message, context) => {
    if (
      (message.type === "input.wheel" ||
        (message.type === "input.pointer" && message.action !== "up")) &&
      (message.geometryRevision === undefined || message.modifiers === undefined)
    )
      context.addIssue({
        code: "custom",
        message: "Targeted input requires the drawn geometry revision and modifiers (epoch 41).",
      });
    if (message.type === "surface.close")
      context.addIssue({
        code: "custom",
        message: "Close tabs through the authoritative browser.tab.close Host command.",
      });
    if (
      [
        "stream.subscribe",
        "stream.unsubscribe",
        "stream.ack",
        "navigation.go",
        "navigation.back",
        "navigation.forward",
        "navigation.reload",
        "navigation.stop",
        "dialog.respond",
      ].includes(message.type) &&
      (!("surfaceId" in message) || !message.surfaceId)
    )
      context.addIssue({ code: "custom", message: "A targeted page command requires surfaceId." });
  },
);
export type TargetedBrowserClientMessage = z.infer<typeof TargetedBrowserClientMessageSchema>;

export type BrowserSessionOpener = z.infer<typeof BrowserSessionOpenerSchema>;
export const BrowserSessionOpenerRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("person"), userId: UserIdSchema }),
  // A connected agent's own session works on a task without a Run.
  z.strictObject({
    kind: z.literal("task"),
    threadId: ThreadIdSchema,
    runId: RunIdSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("opensteer"), threadId: ThreadIdSchema }),
  z.strictObject({ kind: z.literal("automation") }),
]);
export type BrowserSessionOpenerRecord = z.infer<typeof BrowserSessionOpenerRecordSchema>;
export function projectBrowserSessionOpener(
  opener: BrowserSessionOpenerRecord | null,
  reader: { readonly userId: string; readonly visibleThreadIds: ReadonlySet<string> },
): BrowserSessionOpener {
  if (!opener) return { kind: "unknown" };
  if (opener.kind === "person")
    return { kind: opener.userId === reader.userId ? "you" : "unknown" };
  if (opener.kind === "task")
    return reader.visibleThreadIds.has(opener.threadId)
      ? { kind: "task", threadId: opener.threadId }
      : { kind: "unknown" };
  if (opener.kind === "opensteer")
    return reader.visibleThreadIds.has(opener.threadId)
      ? { kind: "opensteer" }
      : { kind: "unknown" };
  return opener;
}
export const HostedBrowserSessionSchema = z.object({
  navigationVersion: z.literal(1).optional(),
  tabRestoreVersion: z.literal(1).optional(),
  mediaPlaneVersion: z.literal(1).optional(),
  opener: BrowserSessionOpenerSchema.optional(),
  access: BrowserProfileAccessSchema,
  createdAt: IsoDateTimeSchema,
  id: BrowserSessionIdSchema,
  origin: z.enum(["agent", "trigger", "person"]),
  placement: BrowserPlacementSelectorViewSchema,
  /** Null exactly for a fresh session: no identity, no durable state. */
  profileId: BrowserProfileIdSchema.nullable(),
  runtimeId: z.string().min(1).max(255),
  state: HostedBrowserSessionStateSchema,
  /**
   * W15: Stop never got its replaced browser's confirmation; kept closing honestly until the
   * person removes it from their list.
   */
  closeUnconfirmed: z.literal(true).optional(),
  attachedRunIds: z.array(RunIdSchema).max(browserSessionMaxAttachedRuns).optional(),
  /**
   * An agent is acting in this browser now: it sent a command within the last
   * few seconds. Attachment only says a Run may use it; this says one is.
   */
  acting: z.boolean().optional(),
  /** The page the person sees: its title and site (origin), never path or query. */
  page: BrowserPagePresenceSchema.nullable().optional(),
  /**
   * The conversations using this browser that the reader can open, most
   * recently active first. Which pages each Run used is read per conversation.
   */
  threadIds: z.array(ThreadIdSchema).max(browserSessionMaxThreads).optional(),
  updatedAt: IsoDateTimeSchema,
});
export type HostedBrowserSession = z.infer<typeof HostedBrowserSessionSchema>;

// Which Runs are attached is for a person's view of live work. An agent reads
// `attached`, and an older Runner's strict reply schema refuses an unknown key.
export const AgentBrowserSessionSummarySchema = HostedBrowserSessionSchema.omit({
  navigationVersion: true,
  tabRestoreVersion: true,
  mediaPlaneVersion: true,
  acting: true,
  closeUnconfirmed: true,
  opener: true,
  attachedRunIds: true,
  page: true,
  threadIds: true,
}).safeExtend({
  activeAttachmentCount: z.number().int().nonnegative().max(128),
  attached: z.boolean(),
  profileName: z.string().min(1).max(120).nullable(),
});
export type AgentBrowserSessionSummary = z.infer<typeof AgentBrowserSessionSummarySchema>;

export const BrowserProfileDeletionsViewSchema = z
  .array(z.unknown())
  .max(128)
  .transform((values) =>
    values.flatMap((value) => {
      const parsed = PendingBrowserProfileDeletionSchema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    }),
  )
  .optional();
export const BrowserPlacementsViewSchema = z.array(BrowserPlacementSchema).max(129);

/**
 * A Cloud Computer's pooled browser, as its Home reports it with the placements. Only a Home
 * with a pooled browser sends it; every field is additive and optional on the wire.
 */
export const BrowserPoolReportSchema = z.object({
  runnerId: z.string().min(1).max(200),
  phase: z.enum(["running", "preparing", "parked", "waking", "starting", "restarting", "failed"]),
  /** When the phase began, by the Home's clock. */
  since: z.string().max(64),
  start: z
    .object({
      reason: z.enum(["expired", "host", "update", "security-update", "person"]),
      /** Identifies that start, so each note about it is said once. */
      at: z.string().max(200),
    })
    .optional(),
  failures: z.number().int().nonnegative().optional(),
  /** Pages that did not come back as they were, until the person has seen them. */
  pages: z
    .array(
      z.object({
        surfaceId: z.string().min(1).max(200),
        /** The notice's id: a client sends it back once the person has seen the note. */
        noticeId: z.string().min(1).max(200).optional(),
        outcome: z.enum(["reloaded", "lost"]),
        /** Whether the page held typed text that was not sent: known yes, known no, or not known. */
        typed: z.enum(["yes", "no", "unknown"]),
      }),
    )
    .max(500)
    .optional(),
  /**
   * Why the browser cannot be used now, while it cannot: `setting-up` (no browser placed yet, or
   * a new place awaited), `egress-required`, `profile-disk-missing`, `unreachable` (nothing has
   * answered for long), or a reason this client does not know. Optional; a released client
   * ignores it.
   */
  notReady: z
    .object({ reason: z.string().min(1).max(64), savedStateKept: z.boolean().optional() })
    .optional(),
  /**
   * W15: sessions of a replaced browser whose Stop never confirmed, with their open tabs, until
   * the person removes them from their list.
   */
  unconfirmedClosings: z
    .array(
      z.object({
        sessionId: BrowserSessionIdSchema,
        surfaceIds: z.array(z.string().min(1).max(200)).max(128),
      }),
    )
    .max(128)
    .optional(),
});
export type BrowserPoolReportView = z.infer<typeof BrowserPoolReportSchema>;
export const BrowserPoolReportsViewSchema = z.array(BrowserPoolReportSchema).max(129);
export const BrowserProfileHomesViewSchema = z.array(RunnerIdSchema).max(129).optional();
export const BrowserProfilesViewSchema = z.array(BrowserProfileSchema).max(128);

export const HostedBrowserBootstrapSchema = z.object({
  profileDeletions: BrowserProfileDeletionsViewSchema,
  available: z.boolean(),
  placements: BrowserPlacementsViewSchema,
  /**
   * The computers this person may make a profile on, connected or not. Absent
   * from a Host older than profile homes, which is offered no choice.
   */
  profileHomes: BrowserProfileHomesViewSchema,
  profiles: BrowserProfilesViewSchema,
});
export type HostedBrowserBootstrap = z.infer<typeof HostedBrowserBootstrapSchema>;

export const BrowserProfileNameSchema = z.string().trim().min(1).max(120);

export const CreateBrowserProfileBodySchema = z.strictObject({
  homeRunnerId: RunnerIdSchema.nullable().optional(),
  name: BrowserProfileNameSchema,
});

export const CreateBrowserProfileResponseSchema = z.object({
  profile: BrowserProfileSchema,
});

const startHostedBrowserBase = {
  threadId: ThreadIdSchema.optional(),
  initialUrl: z.url().optional(),
  placement: BrowserPlacementSelectorSchema.optional(),
  reuseExisting: z.boolean().default(false),
  /**
   * The size of the view the person will read the browser in. Its first page
   * takes it before the first navigation, so the site loads at that size.
   */
  viewport: z
    .strictObject({
      height: z.number().int().positive().max(browserFrameLimits.maxHeight),
      width: z.number().int().positive().max(browserFrameLimits.maxWidth),
    })
    .refine((viewport) => browserViewportFits(viewport.width, viewport.height), {
      message: "The browser viewport exceeds the browser frame resource limit.",
    })
    .optional(),
} as const;

/** Identity is explicit at open: exactly one of a profile or fresh, never defaulted. */
export const StartHostedBrowserBodySchema = z.union([
  z.strictObject({ ...startHostedBrowserBase, profileId: BrowserProfileIdSchema }),
  z.strictObject({ ...startHostedBrowserBase, fresh: z.literal(true) }),
]);

export const StartHostedBrowserResponseSchema = z.object({
  session: HostedBrowserSessionSchema,
  wasExisting: z.boolean(),
});

interface DecodedBrowserFrameEnvelope {
  readonly data: Uint8Array;
  readonly header: BrowserBinaryFrameHeader;
}

const browserFrameHeaderLimit = 16_384;

/**
 * Decodes the binary envelope shared by Browser Runtime, Host, and clients.
 * The returned image bytes are a zero-copy view of the input.
 */
export function readBrowserFrameHeader(envelope: Uint8Array): BrowserBinaryFrameHeader {
  if (
    envelope.byteLength < 5 ||
    envelope.byteLength > 16 * 1024 * 1024 + browserFrameHeaderLimit + 4
  )
    throw new Error("Invalid frame size.");
  const headerLength = new DataView(
    envelope.buffer,
    envelope.byteOffset,
    envelope.byteLength,
  ).getUint32(0, false);
  if (
    headerLength < 2 ||
    headerLength > browserFrameHeaderLimit ||
    4 + headerLength >= envelope.byteLength
  )
    throw new Error("Invalid frame header size.");
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(envelope.subarray(4, 4 + headerLength)),
    );
  } catch (error) {
    throw new Error("The binary browser frame header is invalid JSON.", { cause: error });
  }
  return BrowserBinaryFrameHeaderSchema.parse(decoded);
}

export function decodeBrowserFrameEnvelope(
  envelope: Uint8Array,
  maximumImageBytes = 16 * 1_024 * 1_024,
): DecodedBrowserFrameEnvelope {
  if (
    envelope.byteLength < 5 ||
    envelope.byteLength > maximumImageBytes + browserFrameHeaderLimit + 4
  ) {
    throw new Error("The binary browser frame has an invalid size.");
  }
  const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  const headerLength = view.getUint32(0, false);
  if (
    headerLength < 2 ||
    headerLength > browserFrameHeaderLimit ||
    4 + headerLength >= envelope.byteLength
  ) {
    throw new Error("The binary browser frame header has an invalid size.");
  }
  const header = readBrowserFrameHeader(envelope);
  const data = envelope.subarray(4 + headerLength);
  if (
    data.byteLength < 1 ||
    data.byteLength > maximumImageBytes ||
    !matchesImageEncoding(data, header.encoding)
  ) {
    throw new Error("The binary browser frame image does not match its encoding.");
  }
  return { data, header };
}

function matchesImageEncoding(
  data: Uint8Array,
  encoding: BrowserBinaryFrameHeader["encoding"],
): boolean {
  if (encoding === "h264") {
    return (
      (data.byteLength >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 1) ||
      (data.byteLength >= 5 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 1)
    );
  }
  if (encoding === "jpeg") return data.byteLength >= 2 && data[0] === 0xff && data[1] === 0xd8;
  if (encoding === "png") {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10] as const;
    return (
      data.byteLength >= signature.length && signature.every((byte, index) => data[index] === byte)
    );
  }
  return (
    data.byteLength >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  );
}

export const BrowserContextCandidateInputSchema = z.strictObject({
  sessionId: BrowserSessionIdSchema,
  tabId: BrowserSurfaceIdSchema,
});
/**
 * A tab's current page as a message would carry it: its exact document, title
 * and full bounded address, read from the page itself.
 */
export const BrowserContextCandidateSchema = z.object({
  sessionId: BrowserSessionIdSchema,
  tabId: BrowserSurfaceIdSchema,
  documentId: z.string().min(1).max(255),
  title: z.string().max(256),
  url: z.string().max(2048),
  // Read only by the previous release, which took a page as automatic context
  // only when it was `eligible`; see `previousReleaseEligibility`.
  eligibility: BrowserContextEligibilitySchema.optional(),
  reason: z
    .enum(["form", "sign-in", "inaccessible-frame", "frame-churn", "timeout", "unavailable"])
    .nullable()
    .optional(),
  checkedAt: IsoDateTimeSchema.optional(),
});
export type BrowserContextCandidate = z.infer<typeof BrowserContextCandidateSchema>;
/**
 * The fields Hosts and clients of the previous release require on a candidate.
 * Every page may be included automatically, so a candidate always says so.
 */
export function previousReleaseEligibility(checkedAt: Date) {
  return { eligibility: "eligible", reason: null, checkedAt: checkedAt.toISOString() } as const;
}
export type BrowserContextCandidateInput = z.infer<typeof BrowserContextCandidateInputSchema>;
export const BrowserOpenIdentitySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("profile"), profileId: BrowserProfileIdSchema }),
  z.strictObject({ kind: z.literal("guest") }),
]);
export type BrowserOpenIdentity = z.infer<typeof BrowserOpenIdentitySchema>;
const browserTabOpenFields = {
  type: z.literal("browser.tab.open"),
  viewport: z
    .strictObject({ width: BrowserViewportDimensionSchema, height: BrowserViewportDimensionSchema })
    .refine(
      (viewport) => browserFrameFits(viewport.width, viewport.height),
      "The viewport exceeds frame limits.",
    )
    .optional(),
  url: BrowserInitialNavigationUrlSchema.optional(),
  /** The person typed `url`; their browsing history ranks it for completion. */
  typed: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(255),
};
export const BrowserSessionTabOpenCommandSchema = z.strictObject({
  ...browserTabOpenFields,
  sessionId: BrowserSessionIdSchema,
});

export const BrowserIdentityTabOpenCommandSchema = z.strictObject({
  ...browserTabOpenFields,
  identity: BrowserOpenIdentitySchema,
  placement: BrowserPlacementSelectorSchema.optional(),
});
export const BrowserTabOpenCommandSchema = z
  .strictObject({
    ...browserTabOpenFields,
    sessionId: BrowserSessionIdSchema.optional(),
    identity: BrowserOpenIdentitySchema.optional(),
    placement: BrowserPlacementSelectorSchema.optional(),
  })
  .refine(
    (command) =>
      (command.sessionId !== undefined) !== (command.identity !== undefined) &&
      (command.placement === undefined || command.identity !== undefined),
    "Supply exactly one session or identity target; placement requires an identity.",
  );
export type BrowserTabOpenTarget =
  | Pick<z.infer<typeof BrowserSessionTabOpenCommandSchema>, "sessionId">
  | Pick<z.infer<typeof BrowserIdentityTabOpenCommandSchema>, "identity" | "placement">;
export const BrowserTabOpenResultSchema = z
  .object({
    type: z.literal("browser.tab.open"),
    groupId: BrowserSessionIdSchema.optional(),
    sessionId: BrowserSessionIdSchema,
    tabId: BrowserSurfaceIdSchema,
    browserStarted: z.boolean(),
    /** Authorized adoption view, including the originally chosen initial-page outcome on replay. */
    session: HostedBrowserSessionSchema,
  })
  .refine(
    (result) => result.session.id === result.sessionId,
    "The adopted session must match the opened browser.",
  );
export type BrowserTabOpenCommand = z.infer<typeof BrowserTabOpenCommandSchema>;
export type BrowserTabOpenResult = z.infer<typeof BrowserTabOpenResultSchema>;
export const browserTabOpenClosedReason = "browser-session-closed";
export const BrowserTabOpenRefusalReasonSchema = z.enum([
  browserTabOpenClosedReason,
  "browser-session-unavailable",
  "browser-profile-unavailable",
  "browser-profile-home-unavailable",
  "browser-placement-unavailable",
  "browser-pool-refused",
  "browser-pool-start-refused",
  "browser-pool-setting-up",
  "browser-pool-unreachable",
  "browser-pool-disconnected",
  "browser-placement-ambiguous",
  "browser-tab-open-outcome-unknown",
  "browser-tab-open-failed",
]);
export type BrowserTabOpenRefusalReason = z.infer<typeof BrowserTabOpenRefusalReasonSchema>;
/** Host bindings live at least 24 hours; one older successful binding per identity retains placement. */
export const browserTabOpenReplayWindowMs = 24 * 60 * 60_000;
/** Durable Host binding written before the selected browser/initial-page operation can run. */
export const BrowserTabOpenBindingSchema = z.strictObject({
  callerUserId: UserIdSchema,
  idempotencyKey: z.string().min(1).max(255),
  requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  chosenSessionId: BrowserSessionIdSchema,
  browserStarted: z.boolean(),
  initialPageOperationKey: z.string().min(1).max(255),
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("pending") }),
    z.strictObject({ kind: z.literal("opened"), tabId: BrowserSurfaceIdSchema }),
    z.strictObject({ kind: z.literal("failed"), reason: z.enum(["failed", "interrupted"]) }),
  ]),
});
export type BrowserTabOpenBinding = z.infer<typeof BrowserTabOpenBindingSchema>;
export const BrowserTabOpenRefusalDetailsSchema = z.object({
  placements: z.array(BrowserPlacementSchema).max(129).optional(),
});

export const BrowserTabCloseCommandSchema = z.strictObject({
  type: z.literal("browser.tab.close"),
  sessionId: BrowserSessionIdSchema,
  surfaceId: BrowserSurfaceIdSchema,
  inventoryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  idempotencyKey: z.string().min(1).max(255),
});
export const BrowserTabCloseResultSchema = z.object({
  type: z.literal("browser.tab.close"),
  groupId: BrowserSessionIdSchema.optional(),
  sessionId: BrowserSessionIdSchema,
  outcome: z.enum(["tab-closed", "session-closed"]),
});
export type BrowserTabCloseCommand = z.infer<typeof BrowserTabCloseCommandSchema>;
export type BrowserTabCloseResult = z.infer<typeof BrowserTabCloseResultSchema>;
export const staleBrowserTabInventoryReason = "stale-tab-inventory";
/** A fenced pooled reattach confirmed the guest holds nothing of this session. */
export const browserPoolSessionGoneReason = "session-gone";
