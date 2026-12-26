import { z } from "zod";
import {
  BrowserProfileIdSchema,
  BrowserSiteSchema,
  BrowserSourceIdSchema,
  IsoDateTimeSchema,
  RequestIdSchema,
} from "@opensteer/core";
import {
  BrowserExtensionInstallTypeSchema,
  BrowserSourceExportProblemSchema,
  BrowserSourceNameSchema,
  BrowserSourceStatusSchema,
} from "@opensteer/browser-source-wire/frames";

/**
 * Version 4 scopes every operation to a schemeful site and moves the approval of
 * which site may be shared to the Host. The extension still keeps its own
 * record of shared sites so a person can stop one from Chrome.
 */
export const browserSourceProtocolVersion = 4;

export {
  BrowserExtensionInstallTypeSchema,
  browserSourceWireCurrent,
  browserSourceWireFloor,
  negotiateWire,
  parseWireQuery,
  readClientMessage,
  type BrowserExtensionInstallType,
  type BrowserSourceClientFrame,
  type BrowserSourceHostFrame,
  type UnknownMessage,
  type WireNegotiation,
} from "@opensteer/browser-source-wire/frames";

export {
  BrowserSourceClientMessageV4Schema as BrowserSourceClientMessageSchema,
  BrowserSourceHostMessageV4Schema as BrowserSourceHostMessageSchema,
  BrowserSourceNameSchema,
  BrowserSourcePairChallengeResultSchema,
  BrowserSourcePairInputSchema,
  BrowserSourcePairResultSchema,
  BrowserSourceStatusSchema,
  maxBrowserSourceFrameBytes,
  type BrowserSourceClientMessageV4 as BrowserSourceClientMessage,
  type BrowserSourceExportProblem,
  type BrowserSourceHostMessageV4 as BrowserSourceHostMessage,
  type BrowserSourceStatus,
} from "@opensteer/browser-source-wire/frames";

/** Why a paired Chrome needs an explicit reconnect instead of coming back on its own. */
export const BrowserSourceReconnectReasonSchema = z.enum(["route-changed", "update-required"]);
export type BrowserSourceReconnectReason = z.infer<typeof BrowserSourceReconnectReasonSchema>;

export const BrowserSourceSummarySchema = z.object({
  connected: z.boolean(),
  createdAt: IsoDateTimeSchema,
  extensionInstallType: BrowserExtensionInstallTypeSchema.nullable().optional(),
  extensionVersion: z.string().min(1).max(64).nullable().optional(),
  id: BrowserSourceIdSchema,
  lastSeenAt: IsoDateTimeSchema.nullable(),
  name: BrowserSourceNameSchema,
  /** Opaque ID of the pairing link that created this connection, when paired on a Host that tracks it. */
  pairingId: z.string().min(1).max(128).nullable().optional(),
  reconnectReason: BrowserSourceReconnectReasonSchema.nullable().optional(),
});
export type BrowserSourceSummary = z.infer<typeof BrowserSourceSummarySchema>;

export const BrowserSiteGrantSchema = z.object({
  createdAt: IsoDateTimeSchema,
  lastSignedInAt: IsoDateTimeSchema.nullable(),
  preferredSourceId: BrowserSourceIdSchema.nullable(),
  site: BrowserSiteSchema,
});
export type BrowserSiteGrant = z.infer<typeof BrowserSiteGrantSchema>;

export const BrowserSourcesStateSchema = z.object({
  /** Version of the bundled extension managed by the desktop app, when available. */
  bundledExtensionVersion: z.string().min(1).max(64).nullable().optional(),
  /** The unpacked extension folder Opensteer's desktop app keeps current on the Host's computer. */
  extensionDirectory: z.string().min(1).max(4_096).nullable().default(null),
  sites: z.array(BrowserSiteGrantSchema).max(1_024),
  sources: z.array(BrowserSourceSummarySchema).max(64),
  /** True when this Host supports targeted `replaceSourceId` re-pair links. */
});
export type BrowserSourcesState = z.infer<typeof BrowserSourcesStateSchema>;

/** Live availability of one site across the owner's Chrome profiles. */
export const BrowserSourceInspectionSchema = z.object({
  candidates: z
    .array(
      z.object({
        lastSeenAt: IsoDateTimeSchema.nullable().optional(),
        name: BrowserSourceNameSchema,
        reconnectReason: BrowserSourceReconnectReasonSchema.nullable().optional(),
        sourceId: BrowserSourceIdSchema,
        status: z.union([BrowserSourceStatusSchema, z.literal("offline")]),
      }),
    )
    .max(64),
  site: BrowserSiteSchema,
});
export type BrowserSourceInspection = z.infer<typeof BrowserSourceInspectionSchema>;

export const BrowserSignInProblemSchema = z.union([
  BrowserSourceExportProblemSchema,
  z.enum([
    "no-chrome",
    "chrome-offline",
    "choose-source",
    "session-closed",
    "runtime-outdated",
    "unsupported-operation",
    "not-allowed",
    "site-removed",
  ]),
]);
export type BrowserSignInProblem = z.infer<typeof BrowserSignInProblemSchema>;

/** What a sign-in copy answers. It holds sites and reasons only, never a value of one. */
export const BrowserSignInCopyResultSchema = z.object({
  copied: z.number().int().nonnegative(),
  /** Sites where Chrome's "On specific sites" access may have hidden some cookies. */
  limitedAccess: z.array(BrowserSiteSchema).optional(),
  skipped: z.array(z.object({ reason: BrowserSignInProblemSchema, site: BrowserSiteSchema })),
  /** Sites whose localStorage and IndexedDB did not come along whole. */
  storage: z
    .array(
      z.object({ reason: z.enum(["open", "may-ask-again", "unknown"]), site: BrowserSiteSchema }),
    )
    .optional(),
  type: z.literal("browser.sign-in.copy"),
});
export type BrowserSignInCopyResult = z.infer<typeof BrowserSignInCopyResultSchema>;

/** Only in the person's profile inventory. No command keys or raw errors. */
export const SignInCopyStatusSchema = z.object({
  id: z.string().min(1).max(100),
  from: z.union([BrowserProfileIdSchema, BrowserSourceIdSchema]),
  to: BrowserProfileIdSchema,
  state: z.enum(["running", "done", "unknown", "failed"]),
  settledAt: IsoDateTimeSchema.optional(),
  reason: z.string().max(100).optional(),
  result: BrowserSignInCopyResultSchema.optional(),
});
export type SignInCopyStatus = z.infer<typeof SignInCopyStatusSchema>;

export const BrowserSignInOutcomeSchema = z.discriminatedUnion("status", [
  z.object({
    /** Set when the session is profile-backed: the sign-in is saved to that profile. */
    profileName: z.string().max(200).nullable(),
    site: BrowserSiteSchema,
    sourceName: BrowserSourceNameSchema,
    status: z.literal("applied"),
  }),
  z.object({
    problem: BrowserSignInProblemSchema,
    site: BrowserSiteSchema,
    /** The Chrome profile the problem concerns, when there is exactly one. */
    sourceName: BrowserSourceNameSchema.nullable(),
    status: z.literal("problem"),
  }),
]);
export type BrowserSignInOutcome = z.infer<typeof BrowserSignInOutcomeSchema>;

/** Why `chrome_cookies_request` copied nothing; `chrome-signed-out` means no paired Chrome has the site. */
export const ChromeCookiesUnavailableReasonSchema = z.union([
  BrowserSourceExportProblemSchema.exclude(["no-state"]),
  z.enum([
    "chrome-signed-out",
    "chrome-unreachable",
    "needs-approval",
    "session-closed",
    "unconfirmed",
    "runtime-outdated",
    "unsupported-operation",
    "rate-limited",
    /** A loopback site or this Deployment's own site. */
    "not-allowed",
  ]),
]);
export type ChromeCookiesUnavailableReason = z.infer<typeof ChromeCookiesUnavailableReasonSchema>;

/**
 * What an agent learns from `chrome_cookies_request`. It never carries cookie
 * values, and `copied` means only that cookies reached the session: the site
 * may still refuse them.
 */
export const ChromeCookiesResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("copied"),
    site: BrowserSiteSchema,
    sourceName: BrowserSourceNameSchema,
    /** Set when the session is profile-backed: the cookies are saved to that profile. */
    profileName: z.string().max(200).nullable(),
  }),
  z.object({
    status: z.literal("pending"),
    site: BrowserSiteSchema,
    requestId: RequestIdSchema,
    replayed: z.boolean(),
  }),
  z.object({
    status: z.literal("declined"),
    site: BrowserSiteSchema,
    requestId: RequestIdSchema,
  }),
  z.object({
    status: z.literal("unavailable"),
    site: BrowserSiteSchema,
    reason: ChromeCookiesUnavailableReasonSchema,
  }),
]);
export type ChromeCookiesResult = z.infer<typeof ChromeCookiesResultSchema>;

/** A Request's fulfilled response value. */
export const BrowserSignInRequestResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("applied"),
    profileName: z.string().max(200).nullable(),
    sourceName: BrowserSourceNameSchema,
  }),
  z.strictObject({ outcome: z.literal("session-closed") }),
  /** Chrome connected after the Request opened, and no Chrome has a sign-in to the site. */
  z.strictObject({ outcome: z.literal("not-signed-in") }),
  /** The sign-in crossed to the browser runtime, but the reply did not return. */
  z.strictObject({ outcome: z.literal("unconfirmed") }),
  /** The person chose to sign in another way while Chrome was unreachable; not a refusal. */
  z.strictObject({ outcome: z.literal("chrome-unreachable") }),
]);
export type BrowserSignInRequestResponse = z.infer<typeof BrowserSignInRequestResponseSchema>;

export const BrowserSignInDecisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("allow"), sourceId: BrowserSourceIdSchema }),
  /** Automatic retry: only delivers if an active grant already prefers `sourceId`; never upserts a removed grant. */
  z.strictObject({ decision: z.literal("retry"), sourceId: BrowserSourceIdSchema }),
  z.strictObject({ decision: z.literal("decline") }),
  z.strictObject({ decision: z.literal("skip") }),
]);
export type BrowserSignInDecision = z.infer<typeof BrowserSignInDecisionSchema>;

export const BrowserSourcePairingSchema = z.object({
  /** One-use; pass it to the extension's connect page or the Host's `/connect/chrome` page. */
  invitation: z.string().max(16_384),
  /** Unsigned view of the invitation's destinations, for choosing which page to open. */
  destinations: z
    .array(z.object({ origin: z.url(), remote: z.boolean() }))
    .min(1)
    .max(2),
  expiresAt: IsoDateTimeSchema,
  /** Opaque ID matching the `BrowserSourceSummary.pairingId` produced when this link is consumed. */
  pairingId: z.string().min(1).max(128).optional(),
});
export type BrowserSourcePairing = z.infer<typeof BrowserSourcePairingSchema>;

export {
  ChromeNativeErrorReasonSchema,
  ChromeNativeRequestSchema,
  ChromeNativeResponseSchema,
  chromeNativeMaxRequestBytes,
  chromeNativeMaxResponseBytes,
  opensteerChromeExtensionId,
  opensteerChromeExtensionOrigin,
  opensteerChromeNativeHostName,
  type ChromeNativeErrorReason,
  type ChromeNativeRequest,
  type ChromeNativeResponse,
} from "@opensteer/browser-source-wire/native";
