/**
 * The desktop facts driver protocol 12 shares with every reader: the graphical
 * session's state, the structured remedies a driver names, and the Physical
 * Input Seat a shared-desktop driver leases. A leaf module, so computer-use
 * projections can carry them without importing the driver wire.
 */
import { IsoDateTimeSchema, RunIdSchema, WindowIdSchema } from "@opensteer/core";
import { z } from "zod";
import { ComputerUseSessionIdSchema } from "./computer-use-id.js";

/**
 * The graphical session the driver serves. A generalization of
 * `MacSessionState`: `secure-desktop` is Windows' UAC or Ctrl+Alt+Del desktop,
 * which no user-session process can see or drive, and `disconnected` a remote
 * session nobody is attached to.
 */
export const DesktopSessionStateSchema = z.enum([
  "interactive",
  "locked",
  "locked-available",
  "inactive",
  "secure-desktop",
  "disconnected",
  "unknown",
]);
export type DesktopSessionState = z.infer<typeof DesktopSessionStateSchema>;

/**
 * One concrete thing that stands between a driver and its work, as a code a
 * program branches on. The sentence beside it is for people; nothing reads it.
 */
export const PermissionRemedyCodeSchema = z.enum([
  // macOS privacy grants the helper holds.
  "macos-screen-recording",
  "macos-accessibility",
  "macos-full-disk-access",
  "macos-automation",
  // Windows: what a user-session driver cannot reach.
  "windows-secure-desktop",
  "windows-elevated-target",
  "windows-graphics-capture-unavailable",
  "windows-session-disconnected",
  // Linux: the display server decides what consent looks like.
  "linux-portal-screencast",
  "linux-portal-remote-desktop",
  "linux-portal-unavailable",
  "linux-x11-xtest-unavailable",
  "linux-atspi-disabled",
  // Any OS.
  "desktop-session-locked",
  "driver-update-required",
]);
export type PermissionRemedyCode = z.infer<typeof PermissionRemedyCodeSchema>;

/**
 * What agents get from a Windows or Linux computer, as its driver offers it: the facts a page
 * needs to say what works there, never read from a sentence.
 */
export const DesktopCapabilitySummarySchema = z.strictObject({
  /** Agents read each app's accessibility tree, not only its pixels. */
  tree: z.boolean(),
  /** A task's observations can carry screenshots of the app's window. */
  screenshots: z.boolean(),
  /** A task's window can stream live video to the person watching it. */
  video: z.boolean(),
  /** The person can open their own live view of an approved app's window. */
  ownerViews: z.boolean(),
});
export type DesktopCapabilitySummary = z.infer<typeof DesktopCapabilitySummarySchema>;

/** Forward-tolerant Host response view of desktop capabilities. */
export const DesktopCapabilitySummaryViewSchema = z.object(DesktopCapabilitySummarySchema.shape);

/** Which part of the work a remedy blocks; viewing survives a missing input grant. */
export const PermissionRemedyBlockSchema = z.enum(["capture", "input", "tree", "apps"]);
export type PermissionRemedyBlock = z.infer<typeof PermissionRemedyBlockSchema>;

export const PermissionRemedySchema = z.strictObject({
  code: PermissionRemedyCodeSchema,
  blocks: z.array(PermissionRemedyBlockSchema).min(1).max(4),
  /** For people only. Never parsed. */
  detail: z.string().min(1).max(1_000),
  /** Where the person fixes it, when the OS has a deep link (`ms-settings:`, `x-apple.systempreferences:`). */
  settingsUri: z.string().min(1).max(2_048).optional(),
  /** Whether `permissions.request` can raise the OS prompt for it; otherwise only Settings can. */
  requestable: z.boolean(),
});
export type PermissionRemedy = z.infer<typeof PermissionRemedySchema>;

/**
 * A driver that acts through the person's shared pointer and keyboard has one
 * seat per graphical session: at most one holder at a time, held only within
 * the consent the person gave, and yielded the moment the person touches
 * their own mouse or keyboard.
 */
export const PhysicalInputSeatStateSchema = z.enum(["free", "held", "yielded", "revoked"]);
export type PhysicalInputSeatState = z.infer<typeof PhysicalInputSeatStateSchema>;

/** How much the person's consent covers: one app, one window, or the whole display. */
export const PhysicalInputSeatConsentScopeSchema = z.enum(["app", "window", "display"]);
export type PhysicalInputSeatConsentScope = z.infer<typeof PhysicalInputSeatConsentScopeSchema>;

/** The longest a seat consent lasts before the person is asked again. */
export const physicalInputSeatMaxLeaseMs = 15 * 60 * 1_000;

export const PhysicalInputSeatConsentSchema = z
  .strictObject({
    scope: PhysicalInputSeatConsentScopeSchema,
    /** The `desktopAppKey` the consent names, for `app` and `window`. */
    appKey: z.string().min(1).max(1_100).optional(),
    windowId: WindowIdSchema.optional(),
    grantedAt: IsoDateTimeSchema,
    expiresAt: IsoDateTimeSchema,
  })
  .superRefine((consent, context) => {
    if (consent.scope !== "display" && consent.appKey === undefined)
      context.addIssue({
        code: "custom",
        message: "An app or window consent names its app",
        path: ["appKey"],
      });
    if ((consent.scope === "window") !== (consent.windowId !== undefined))
      context.addIssue({
        code: "custom",
        message: "Exactly a window consent names its window",
        path: ["windowId"],
      });
    if (Date.parse(consent.expiresAt) <= Date.parse(consent.grantedAt))
      context.addIssue({ code: "custom", message: "A consent expires after it is granted" });
    if (Date.parse(consent.expiresAt) - Date.parse(consent.grantedAt) > physicalInputSeatMaxLeaseMs)
      context.addIssue({
        code: "custom",
        message: `A seat consent lasts at most ${physicalInputSeatMaxLeaseMs} ms`,
        path: ["expiresAt"],
      });
  });
export type PhysicalInputSeatConsent = z.infer<typeof PhysicalInputSeatConsentSchema>;

export const PhysicalInputSeatReasonSchema = z.enum([
  "person-input",
  "session-locked",
  "expired",
  "released",
  "revoked-by-owner",
  "holder-ended",
]);
export type PhysicalInputSeatReason = z.infer<typeof PhysicalInputSeatReasonSchema>;

export const PhysicalInputSeatLeaseSchema = z
  .strictObject({
    leaseId: z.uuid().nullable(),
    /** The graphical session this seat belongs to (a Windows session id, a logind session). */
    graphicalSessionId: z.string().min(1).max(128),
    state: PhysicalInputSeatStateSchema,
    holder: z
      .strictObject({ sessionId: ComputerUseSessionIdSchema, runId: RunIdSchema.nullable() })
      .nullable(),
    consent: PhysicalInputSeatConsentSchema.nullable(),
    since: IsoDateTimeSchema,
    reason: PhysicalInputSeatReasonSchema.optional(),
  })
  .superRefine((seat, context) => {
    const held = seat.state === "held";
    if (held !== (seat.holder !== null) || held !== (seat.consent !== null))
      context.addIssue({
        code: "custom",
        message: "Exactly a held seat has a holder and a consent",
        path: ["holder"],
      });
    if (held !== (seat.leaseId !== null))
      context.addIssue({
        code: "custom",
        message: "Exactly a held seat has a lease id",
        path: ["leaseId"],
      });
  });
export type PhysicalInputSeatLease = z.infer<typeof PhysicalInputSeatLeaseSchema>;

/** Forward-tolerant Host response view of a Physical Input Seat lease. */
export const PhysicalInputSeatConsentViewSchema = z.object(PhysicalInputSeatConsentSchema.shape);

export const PhysicalInputSeatHolderViewSchema = z.object({
  sessionId: ComputerUseSessionIdSchema,
  runId: RunIdSchema.nullable(),
});

export const PhysicalInputSeatLeaseViewSchema = z.object({
  ...PhysicalInputSeatLeaseSchema.shape,
  holder: PhysicalInputSeatHolderViewSchema.nullable(),
  consent: PhysicalInputSeatConsentViewSchema.nullable(),
});
