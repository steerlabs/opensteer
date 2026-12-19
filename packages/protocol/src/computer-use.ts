import {
  iphoneRunnerMethodSchema,
  iphoneRunnerParams,
  iphoneRunnerEventSchema,
} from "./iphone-bridge.js";
import { WindowIdSchema, TabIdSchema, DeviceIdSchema, RunnerIdSchema } from "@opensteer/core";
import { ComputerViewSchema } from "./computer-view.js";
import { DeviceRefusalContextSchema } from "./devices.js";
import {
  macWindowVideoParams,
  macWindowVideoResults,
  MacWindowVideoStateSchema,
  MacOwnerInputEventSchema,
  MacWindowVideoSourceEventSchema,
  MacOwnerInputVersionSchema,
  MacVideoProfileSchema,
} from "./mac-window-video.js";
import { ComputerViewHelperRequestSchema } from "./computer-view-requests.js";
import { ComputerViewNativeResultSchema } from "./computer-view.js";
import {
  IsoDateTimeSchema,
  RunIdSchema,
  WorkOwnerViewSchema,
  type MacPermission,
} from "@opensteer/core";
import {
  ComputerAppIdentitySchema,
  ComputerAppIdentityViewSchema,
  ComputerUseAppApprovalSchema,
  DesktopAppIdentitySchema,
  PortableDesktopAppIdentityViewSchema,
  computerAppIdentityKey,
  type ComputerAppIdentity,
  type DesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import { IntegrationAccessSchema } from "@opensteer/integration-core/access";
import { z } from "zod";
import { PointCropSchema } from "./point.js";
import {
  LoginActContextSchema,
  LoginReceiverKeySchema,
  LoginTextSchema,
  PasswordSignInAuthorityCommandSchema,
  PasswordSignInAuthorityEventSchema,
  PasswordSignInAuthorityResultSchema,
  SealedLoginTextSchema,
  validateSealedLoginActionBindings,
} from "./password-sign-in.js";

import { ComputerUseSessionIdSchema, type ComputerUseSessionId } from "./computer-use-id.js";
import {
  DesktopSessionStateSchema,
  PermissionRemedyCodeSchema,
  PhysicalInputSeatLeaseViewSchema,
} from "./computer-use-desktop.js";
export { ComputerUseSessionIdSchema, type ComputerUseSessionId } from "./computer-use-id.js";

/** Nothing was sent to the Mac before the request's deadline passed. */
export const computerUseOutOfTimeSentence =
  "The request ran out of time before it reached the Mac.";

/** Sessions are internal, minted by the Host and never resumed, so one maker. */
export function mintComputerUseSessionId(): ComputerUseSessionId {
  return ComputerUseSessionIdSchema.parse(`cus_${globalThis.crypto.randomUUID()}`);
}

export {
  ComputerAppIdentitySchema,
  ComputerAppIdentityViewSchema,
  computerAppIdentityKey,
  type ComputerAppIdentity,
};

/**
 * How much of an app an agent may do, in the one vocabulary every computer app
 * already uses: `read` is "Can see", `read-write` is "Can see and control".
 * There is deliberately no parallel enum — a second spelling of the same two
 * levels would let a connection and a grant disagree about one of them.
 */
export const ComputerUseAccessSchema = IntegrationAccessSchema;
export type ComputerUseAccess = z.infer<typeof ComputerUseAccessSchema>;

/**
 * Whether operating this app reaches past the app itself.
 *
 * Browsers, Finder, Mail, System Settings and editors with built-in terminals
 * are allowed, but each is a door
 * to everything the person is signed in to, so the approval names it rather
 * than reading like any other app.
 */
export const ComputerUseRiskSchema = z.enum(["standard", "elevated"]);
export type ComputerUseRisk = z.infer<typeof ComputerUseRiskSchema>;

export const ComputerUsePermissionStateSchema = z.enum(["granted", "denied"]);
export type ComputerUsePermissionState = z.infer<typeof ComputerUsePermissionStateSchema>;

/**
 * The two macOS grants the helper holds, each named as macOS names it.
 *
 * They are separate because they gate separate work — Screen Recording is what
 * observing needs, Accessibility what acting needs — and a Mac holding one of
 * them is half set up rather than unavailable.
 */
export const ComputerUsePermissionsSchema = z.strictObject({
  accessibility: ComputerUsePermissionStateSchema,
  screenRecording: ComputerUsePermissionStateSchema,
});
export const ComputerUsePermissionsViewSchema = z.object(ComputerUsePermissionsSchema.shape);
export type ComputerUsePermissions = z.infer<typeof ComputerUsePermissionsSchema>;

/** At most 64 KiB of base64, which is the picker's icon budget per app. */
export const computerUseIconMaxBase64Length = 64 * 1_024;
/**
 * The two halves of one observation's budget, in the unit each is written in.
 *
 * The tree's budget is set by the smallest tool-output limit of the engines an
 * agent runs on, not by the frame: an engine that cuts a longer result drops
 * elements from the middle or the picture after the text, and the model then
 * acts on a tree it cannot tell is incomplete. It is measured in UTF-8 bytes,
 * the unit the helper that wrote it counts in.
 *
 * The screenshot's pixel budget is the largest picture every current vision
 * model reads without resizing it first. A resized picture moves every point
 * a model reads off it, so a point target would land beside what it chose.
 */
export const computerUseTreeMaxBytes = 32_000;
export const computerUseScreenshotMaxBase64Length = 600_000;
export const computerUseScreenshotMaxLongSide = 1_440;
export const computerUseScreenshotMaxPixels = 1_150_000;
/** The elements one observation may name, which bounds every element index. */
export const computerUseMaxElements = 1_500;
/** Installed apps one picker listing carries. */
export const computerUseMaxInstalledApps = 100;
/** Apps one session may hold on one Mac. */
export const computerUseMaxSessionApps = 8;

const Base64Schema = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/u);

/**
 * A window-relative point in macOS points.
 *
 * Bounded rather than merely numeric: a point becomes a synthetic event
 * stamped with the target window, so a value the helper cannot place inside
 * that window is refused here rather than posted somewhere unintended.
 */
const PointSchema = z.number().min(-100_000).max(100_000);

/** An element index, which is only ever read from one cited observation. */
const ElementIndexSchema = z
  .number()
  .int()
  .nonnegative()
  .max(computerUseMaxElements - 1);

/** Opaque helper identities, bound to one session and process incarnation. */
export const ComputerUseWindowRefSchema = z.string().min(1).max(128);
export const ComputerUseSnapshotSchema = z.string().min(1).max(64);
/** Android retains its existing observation contract. Mac operations use snapshots. */
export const ComputerUseObservationIdSchema = z.string().min(1).max(64);
export const computerUseMaxWindows = 64;

export const computerUseToolRequiredSentence =
  "Use computer_use to see and operate apps and phones.";
export const computerUseWindowClosedSentence = "That window is closed.";
export const computerUseObserveAgainSentence = "Observe this window again.";
export const computerUseObserveFirstSentence = "Observe this window first.";
export const computerUseBlockedWindowSentence = (title: string, id: number): string =>
  `"${title}" (window ${id}) blocks this app; use that window.`;
export const computerUseUpdateMacSentence = (name: string): string =>
  `Update Opensteer on ${name} to let agents use its apps.`;
/** A Runner's own words never name its computer; the Host adds which Mac it is. */
export const computerUseUpdateSentence = "Update Opensteer to let agents use its apps.";

export const ComputerUseInstalledAppSchema = z.strictObject({
  iconPng: Base64Schema.max(computerUseIconMaxBase64Length).optional(),
  /** A Mac app as protocol 11 spells it, or a Windows or Linux app from a v12 driver. */
  identity: DesktopAppIdentitySchema,
  running: z.boolean(),
});
export type ComputerUseInstalledApp = z.infer<typeof ComputerUseInstalledAppSchema>;

/**
 * What one Mac says about one app before anybody approves it.
 *
 * `allowed` is the helper's deny-list verdict and `reason` the sentence that
 * goes with it, so a refused app explains itself in the picker rather than
 * failing later. `running` is a fact of the moment, never part of the identity.
 */
export const ComputerUseResolvedAppSchema = z.strictObject({
  allowed: z.boolean(),
  identity: DesktopAppIdentitySchema,
  path: z.string().min(1).max(4_096),
  reason: z.string().min(1).max(1_000).nullable(),
  risk: ComputerUseRiskSchema,
  running: z.boolean(),
});
export type ComputerUseResolvedApp = z.infer<typeof ComputerUseResolvedAppSchema>;

/**
 * The app one call targets: what the Host resolved from the connection, and
 * the access it resolved from the effective grant. Every observe and act
 * carries it, so the helper enforces the target of each call rather than a
 * list declared when the session opened.
 */
export const ComputerUseSessionAppSchema = z.strictObject({
  access: ComputerUseAccessSchema,
  /**
   * A Mac app exactly as protocol 11 spells it, or a tagged Windows or Linux app for a v12
   * driver. Desktop refuses a Windows or Linux identity before it could reach a Mac helper,
   * so the Swift wire never carries one.
   */
  identity: DesktopAppIdentitySchema,
});
export type ComputerUseSessionApp = z.infer<typeof ComputerUseSessionAppSchema>;

/**
 * Where an action lands: an element from the cited observation, or a point in
 * the screenshot. Both use screenshot pixels, with the origin at its top-left.
 */
export const ComputerUseTargetSchema = z.union([
  z.strictObject({ index: ElementIndexSchema }),
  z.strictObject({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }),
]);
export type ComputerUseTarget = z.infer<typeof ComputerUseTargetSchema>;

/**
 * How far one scroll goes: steps of the device's own scrolling, three lines each in a Mac app and
 * one bounded swipe each on a phone. A refusal says so, so a model can correct the number.
 */
const scrollAmountWords =
  "a scroll's amount is how many steps it scrolls (three lines each in a Mac app, one swipe each on a phone), a whole number from 1 to 20";
export const ScrollAmountSchema = z
  .number(scrollAmountWords)
  .int(scrollAmountWords)
  .min(1, scrollAmountWords)
  .max(20, scrollAmountWords);

const computerUseActionVariants = [
  z.strictObject({
    button: z.enum(["left", "right", "middle"]).default("left"),
    count: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
    target: ComputerUseTargetSchema,
    type: z.literal("click"),
  }),
  /**
   * Without a target, text goes to whatever the app has focused after the
   * earlier actions in the batch. With one, the helper focuses that element
   * first, which is the only dependable way to type into an app that is not
   * frontmost.
   */
  z.strictObject({
    target: ComputerUseTargetSchema.optional(),
    text: z.union([
      z
        .string()
        .min(1)
        .max(20_000)
        .refine(
          (value) => !value.startsWith("crd_"),
          "Saved card references can only be used with fillCard in a Browser Session.",
        ),
      LoginTextSchema,
    ]),
    type: z.literal("type"),
  }),
  z.strictObject({ keys: z.string().min(1).max(64), type: z.literal("key") }),
  z.strictObject({
    index: ElementIndexSchema,
    type: z.literal("setValue"),
    value: z.string().max(100_000),
  }),
  z.strictObject({
    amount: ScrollAmountSchema,
    direction: z.enum(["up", "down", "left", "right"]),
    target: ComputerUseTargetSchema,
    type: z.literal("scroll"),
  }),
] as const;
export const ComputerUseActionSchema = z.discriminatedUnion("type", computerUseActionVariants);
export type ComputerUseAction = z.infer<typeof ComputerUseActionSchema>;

const [clickAction, typeAction, ...otherActions] = computerUseActionVariants;
export const ComputerUseDispatchActionSchema = z.discriminatedUnion("type", [
  clickAction,
  typeAction.extend({ text: z.union([typeAction.shape.text.options[0], SealedLoginTextSchema]) }),
  ...otherActions,
]);
export type ComputerUseDispatchAction = z.infer<typeof ComputerUseDispatchActionSchema>;

/**
 * One batch, performed in order and stopped at the first failure.
 *
 * The cap is the batch a person can follow on the preview and a model can
 * reason about having written; longer work is more batches.
 */
export const computerUseMaxActions = 32;
export const ComputerUseActionsSchema = z
  .array(ComputerUseActionSchema)
  .min(1)
  .max(computerUseMaxActions);
export const ComputerUseDispatchActionsSchema = z
  .array(ComputerUseDispatchActionSchema)
  .min(1)
  .max(computerUseMaxActions);

const ComputerUseWindowFrameSchema = z.strictObject({
  height: PointSchema,
  width: PointSchema,
  x: PointSchema,
  y: PointSchema,
});

/** A window the person's picker offers; where it stands is optional for apps inside the API window. */
export const OwnerWindowInfoSchema = z.strictObject({
  windowId: WindowIdSchema,
  title: z.string().max(1_024),
  minimized: z.boolean().optional(),
  onScreen: z.boolean().optional(),
});
export type OwnerWindowInfo = z.infer<typeof OwnerWindowInfoSchema>;
const windowStateSchema = OwnerWindowInfoSchema.extend({
  focused: z.boolean(),
  main: z.boolean(),
  minimized: z.boolean(),
  onScreen: z.boolean(),
});
export const WindowInfoSchema = windowStateSchema.extend({
  ref: ComputerUseWindowRefSchema,
  modal: z.boolean(),
  current: z.boolean(),
  frame: ComputerUseWindowFrameSchema,
});
export type WindowInfo = z.infer<typeof WindowInfoSchema>;

export const ComputerUseWindowSchema = z.strictObject({
  ref: ComputerUseWindowRefSchema,
  windowId: WindowIdSchema,
  frame: ComputerUseWindowFrameSchema,
  /** Pixels per window point after resizing. */
  scale: z.number().min(0.1).max(8),
  title: z.string().max(1_024),
});
export type ComputerUseWindow = z.infer<typeof ComputerUseWindowSchema>;

/**
 * The bound window and its OS-associated surfaces, never sibling documents.
 *
 * Tree frames and action targets use these screenshot pixels.
 */
export const ComputerUseScreenshotSchema = z
  .strictObject({
    base64: Base64Schema.max(computerUseScreenshotMaxBase64Length),
    height: z.number().int().positive().max(computerUseScreenshotMaxLongSide),
    mime: z.literal("image/jpeg"),
    width: z.number().int().positive().max(computerUseScreenshotMaxLongSide),
  })
  .refine((screenshot) => screenshot.width * screenshot.height <= computerUseScreenshotMaxPixels, {
    message: `A screenshot must be at most ${computerUseScreenshotMaxPixels} pixels`,
  });
export type ComputerUseScreenshot = z.infer<typeof ComputerUseScreenshotSchema>;

/** A full snapshot of one bound window; indices are reassigned on each observation. */
export const ComputerUseObservationSchema = z
  .strictObject({
    /** A Mac app exactly as protocol 11 spells it; a Windows or Linux app from a v12 driver. */
    app: DesktopAppIdentitySchema,
    capturedAt: IsoDateTimeSchema,
    elementCount: z.number().int().nonnegative().max(computerUseMaxElements),
    focusChanged: z.boolean(),
    geometry: z.strictObject({
      width: z.number().int().positive().max(10_000),
      height: z.number().int().positive().max(10_000),
    }),
    snapshot: ComputerUseSnapshotSchema,
    windows: z.array(WindowInfoSchema).max(computerUseMaxWindows),
    blockedBy: z
      .array(
        z.strictObject({
          windowId: WindowIdSchema,
          title: z.string().max(1_024),
          kind: z.enum(["dialog", "menu"]),
        }),
      )
      .max(8),
    alone: z.boolean(),
    screenshot: ComputerUseScreenshotSchema.nullable(),
    tree: z.string().max(computerUseTreeMaxBytes),
    /** Whether the element cap cut the tree, which the tree also states. */
    truncated: z.boolean(),
    window: ComputerUseWindowSchema,
  })
  .superRefine((observation, context) => {
    // Measured in the unit the helper counts in: a tree this side accepted as
    // 200,000 "characters" could be 600,000 bytes there, and the frame it
    // travels in is budgeted in bytes.
    if (utf8ByteLength(observation.tree) > computerUseTreeMaxBytes) {
      context.addIssue({
        code: "custom",
        message: `An observation tree must be at most ${computerUseTreeMaxBytes} bytes of UTF-8`,
        path: ["tree"],
      });
    }
  });
export type ComputerUseObservation = z.infer<typeof ComputerUseObservationSchema>;

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Every refusal computer use has, each a sentence a person or a model can act
 * on. `outcome-unknown` is the one that is never retried: an action whose
 * answer was lost may already have happened in the app.
 */
export const ComputerUseErrorCodeSchema = z.enum([
  "device-access-off",
  "device-offline",
  "permission-required",
  "app-not-allowed",
  "app-not-found",
  "app-not-running",
  "no-session",
  "busy",
  /**
   * Read only: a previous-release phone or Mac helper refused an act during
   * Take over. Nothing current produces it; shared input never refuses an agent
   * because a person is using the device.
   */
  "owner-in-control",
  "stale-observation",
  "stopped-by-user",
  "unsupported",
  "failed",
  "outcome-unknown",
  // A persisted iMessage attempt is unconfirmed. Repeating its delivery key
  // cannot establish the outcome; a lost bridge answer remains outcome-unknown.
  "delivery-unconfirmed",
  "incompatible-version",
]);
export type ComputerUseErrorCode = z.infer<typeof ComputerUseErrorCodeSchema>;

/** The refusal body every computer-use surface prints, so it is a sentence. */
export const ComputerUseErrorSchema = z.strictObject({
  error: z.strictObject({
    code: ComputerUseErrorCodeSchema,
    machineId: DeviceRefusalContextSchema.shape.machineId.optional(),
    capability: DeviceRefusalContextSchema.shape.capability.optional(),
    message: z.string().min(1).max(1_000),
  }),
});
export type ComputerUseError = z.infer<typeof ComputerUseErrorSchema>;

/**
 * What the Host asks a Mac to do, which is not what a model may ask for.
 *
 * Only `observe` and `act` have tool rows;
 * the other operations are Host bookkeeping. They reach the Mac on the same
 * frame, and the helper enforces the difference.
 */
export const ComputerUseOperationSchema = z.enum([
  "permissions",
  "installed_apps",
  "resolve_app",
  "windows",
  "bind",
  "observe",
  "act",
  "close",
]);
export type ComputerUseOperation = z.infer<typeof ComputerUseOperationSchema>;

export const ComputerUseWindowsParamsSchema = z.strictObject({
  noLaunch: z.literal(true).optional(),
});
export type ComputerUseWindowsParams = z.infer<typeof ComputerUseWindowsParamsSchema>;
export const ComputerUseBindParamsSchema = z.strictObject({
  noLaunch: z.literal(true).optional(),
  windowId: WindowIdSchema.nullable(),
});
export type ComputerUseBindParams = z.infer<typeof ComputerUseBindParamsSchema>;
export const ComputerUseObserveParamsSchema = z.strictObject({
  window: ComputerUseWindowRefSchema,
});
export type ComputerUseObserveParams = z.infer<typeof ComputerUseObserveParamsSchema>;

/** The Host chooses whether the selected engine and model can receive pixels. */
export const ComputerUseDispatchObserveParamsSchema = ComputerUseObserveParamsSchema.extend({
  includeScreenshot: z.boolean(),
});
export type ComputerUseDispatchObserveParams = z.infer<
  typeof ComputerUseDispatchObserveParamsSchema
>;

export const ComputerUseActParamsSchema = z.strictObject({
  window: ComputerUseWindowRefSchema,
  snapshot: ComputerUseSnapshotSchema.nullable(),
  actions: ComputerUseActionsSchema,
});
export type ComputerUseActParams = z.infer<typeof ComputerUseActParamsSchema>;

export const ComputerUseDispatchActParamsSchema = ComputerUseActParamsSchema.extend({
  actions: ComputerUseDispatchActionsSchema,
  loginContext: LoginActContextSchema.optional(),
}).superRefine(validateSealedLoginActionBindings);
export type ComputerUseDispatchActParams = z.infer<typeof ComputerUseDispatchActParamsSchema>;

export const ComputerUseWindowsResultSchema = z.strictObject({
  windows: z.array(WindowInfoSchema).max(computerUseMaxWindows),
});
export type ComputerUseWindowsResult = z.infer<typeof ComputerUseWindowsResultSchema>;
export const ComputerUseBindResultSchema = z.strictObject({ window: WindowInfoSchema });
export type ComputerUseBindResult = z.infer<typeof ComputerUseBindResultSchema>;
export const ComputerUseViewWindowsParamsSchema = z.strictObject({
  app: ComputerAppIdentitySchema,
});
export const ComputerUseViewWindowsResultSchema = z.strictObject({
  windows: z.array(OwnerWindowInfoSchema).max(computerUseMaxWindows),
});
export type ComputerUseViewWindowsResult = z.infer<typeof ComputerUseViewWindowsResultSchema>;
export const ComputerUseObservationResultSchema = z.strictObject({
  observation: ComputerUseObservationSchema,
});
export type ComputerUseObservationResult = z.infer<typeof ComputerUseObservationResultSchema>;

/**
 * What one completed action did, in words a person and a model both read:
 * a past-tense verb and the element as the person sees it — `Clicked "Save"`,
 * `Typed "Venue shortlist" into "Title"`, `Pressed ⌘S`. Text typed into a
 * secure field is never repeated, only counted.
 */
export const computerUsePerformedMaxLength = 160;
export const ComputerUsePerformedSchema = z.string().min(1).max(computerUsePerformedMaxLength);

/** Receipts travel even when a batch stops; acting never observes. */
export const ComputerUseActResultSchema = z
  .strictObject({
    error: ComputerUseErrorSchema.shape.error.nullable(),
    /** One entry per fully completed action, in order. */
    performed: z.array(ComputerUsePerformedSchema).max(computerUseMaxActions),
  })
  .refine((result) => result.error?.code !== "stale-observation" || result.performed.length === 0, {
    message: "A stale observation refuses the batch before any action runs",
    path: ["performed"],
  });
export type ComputerUseActResult = z.infer<typeof ComputerUseActResultSchema>;

/**
 * The longest app key a session summary, presence patch or task Watch carries, as every released
 * client reads it. A Mac app's lowercased bundle id and almost every Windows or Linux stored key
 * fit; a longer Windows or Linux key travels in its bounded form, `computerUseSessionAppKey`.
 */
export const computerUseSessionAppKeyMaxLength = 255;
const SessionAppKeySchema = z.string().min(1).max(computerUseSessionAppKeyMaxLength);

/**
 * The key a live session names an app by on the wire: its stored key when that fits, which is
 * every Mac key, else a stable bounded form of it that any client can compute from the identity
 * in `desktopApps`. Only names an app inside one session; it is never an authority.
 */
export function computerUseSessionAppKey(app: DesktopAppIdentity): string {
  return boundedComputerUseSessionAppKey(computerAppIdentityKey(app));
}

/** A stored app key, bounded for the wire as `computerUseSessionAppKey` says. */
export function boundedComputerUseSessionAppKey(key: string): string {
  if (key.length <= computerUseSessionAppKeyMaxLength) return key;
  const digest = `${fnv1a32(key, 0x811c9dc5)}${fnv1a32(key, 0x050c5d1f)}`;
  let end = computerUseSessionAppKeyMaxLength - digest.length - 1;
  // Never cut a surrogate pair in half.
  const last = key.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${key.slice(0, end)}#${digest}`;
}

function fnv1a32(text: string, basis: number): string {
  let hash = basis;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * A live session as a computer's page and a Thread show it.
 *
 * A session holds either apps on a computer or a phone's whole display, never
 * both: `display` says which, and a display session names no app.
 *
 * `apps` is exactly the Mac identities every client already reads (bundle id and
 * team required); a Windows or Linux app, which has neither, travels beside it in
 * the additive `desktopApps`, present only when the session holds one.
 *
 * It is a `z.object` rather than a strict one because it reaches clients
 * inside `MachineSummary`, where every level stays forward tolerant.
 */
export const ComputerUseSessionSummarySchema = z
  .object({
    actionCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    actingDisplay: z.boolean().optional(),
    /** Who last acted in it, when that is not its owner (a subagent acting for its task). */
    actor: WorkOwnerViewSchema.nullable().optional(),
    /** Apps with accepted activity inside the acting window; presence patches keep it current. */
    actingAppKeys: z.array(SessionAppKeySchema).max(computerUseMaxSessionApps).default([]),
    apps: z.array(ComputerAppIdentityViewSchema).max(computerUseMaxSessionApps),
    /** The Windows and Linux apps it holds; absent on a Mac's session and every older Host's. */
    desktopApps: z
      .array(PortableDesktopAppIdentityViewSchema)
      .max(computerUseMaxSessionApps)
      .optional(),
    windows: z
      .array(
        z.object({
          appKey: SessionAppKeySchema,
          windowId: WindowIdSchema,
          title: z.string().max(1_024),
        }),
      )
      .max(computerUseMaxSessionApps)
      .optional(),
    display: z.boolean(),
    openedAt: IsoDateTimeSchema,
    /** The task or connected agent the session works for. */
    owner: WorkOwnerViewSchema,
    /** The task's Run; null for a connected agent, which works with no Run. */
    runId: RunIdSchema.nullable(),
    sessionId: ComputerUseSessionIdSchema,
    /** The task's title; null for a connected agent, whose label clients read from its connection. */
    threadTitle: z.string().max(240).nullable(),
  })
  .refine(
    (session) =>
      session.display === (session.apps.length + (session.desktopApps?.length ?? 0) === 0),
    {
      message: "A session holds apps or the whole display, never both and never neither",
      path: ["apps"],
    },
  )
  .refine(
    (session) =>
      session.apps.length + (session.desktopApps?.length ?? 0) <= computerUseMaxSessionApps,
    { message: `A session holds at most ${computerUseMaxSessionApps} apps`, path: ["desktopApps"] },
  );
export type ComputerUseSessionSummary = z.infer<typeof ComputerUseSessionSummarySchema>;

/** Every app a live session holds, on any OS: its Mac `apps`, then its Windows and Linux ones. */
export function computerUseSessionApps(
  session: Pick<ComputerUseSessionSummary, "apps" | "desktopApps">,
): readonly (
  | ComputerUseSessionSummary["apps"][number]
  | NonNullable<ComputerUseSessionSummary["desktopApps"]>[number]
)[] {
  return [...session.apps, ...(session.desktopApps ?? [])];
}

/** Live UI readiness only. This is never a permission or an input authorization. */
export const MacSessionStateSchema = z.enum([
  "interactive",
  "locked",
  /** The screen is locked, but this Mac has explicitly enabled turn-scoped Locked Use. */
  "locked-available",
  "inactive",
  "unknown",
]);
export type MacSessionState = z.infer<typeof MacSessionStateSchema>;

export function macSessionProblem(state: MacSessionState | undefined): string | null {
  switch (state) {
    case "locked":
      return "The screen on this Mac is locked. The owner can unlock it to allow app control.";
    case "locked-available":
      return null;
    case "inactive":
      return "This Mac session is inactive. Ask the person to return to it.";
    case "unknown":
      return "Waiting for the Mac to confirm its desktop is available.";
    default:
      return null;
  }
}

export const ComputerUseMachineStateSchema = z.enum([
  "unavailable",
  "permission-required",
  "ready",
]);
export type ComputerUseMachineState = z.infer<typeof ComputerUseMachineStateSchema>;

/**
 * What one computer's row says about computer use. `permissions` is null for
 * every Mac that has not reported them and for every machine with no helper at
 * all, which is not the same as both grants being denied.
 */
export const MachineComputerUseSchema = z.object({
  macSession: MacSessionStateSchema.optional(),
  ownerViewVersion: z.number().int().positive().max(1000).optional(),
  ownerViews: z
    .array(z.lazy(() => ComputerViewSchema))
    .max(64)
    .optional(),
  detail: z.string().nullable(),
  permissions: ComputerUsePermissionsViewSchema.nullable(),
  /** The signed integrations descriptor advertises live display streaming. */
  displayStreamSupported: z.boolean().default(false),
  appApproval: ComputerUseAppApprovalSchema.nullable(),
  /**
   * The approval key the Host accepts this Mac's answers with, or null when
   * none is registered: then no approval can be given until the owner opens
   * this Mac's page in Opensteer on that Mac, which registers the desktop's
   * key. This projection is required by Host API epoch 15.
   */

  sessions: z.array(ComputerUseSessionSummarySchema),
  state: ComputerUseMachineStateSchema,
  /**
   * A Windows or Linux computer's computer use, per operation: a desktop that can be seen
   * but not operated is `view: "ready"` with `act` naming what it needs. `state` stays the
   * summary older clients read. Absent on a Mac, whose helper both sees and acts.
   */
  desktop: z
    .object({
      view: ComputerUseMachineStateSchema,
      act: ComputerUseMachineStateSchema,
      /** Structured remedies, never read from a sentence. */
      remedyCodes: z.array(PermissionRemedyCodeSchema).max(16),
      session: DesktopSessionStateSchema.optional(),
      /** Acting takes the person's one pointer and keyboard; the seat says who holds them. */
      inputSeat: PhysicalInputSeatLeaseViewSchema.optional(),
      sharedDesktopInput: z.boolean(),
      /**
       * What agents get there, as the Host serves it: tree access, task screenshots, task
       * video and owner views. Absent until the computer's driver has described itself.
       */
      capabilities: z
        .object({
          tree: z.boolean(),
          screenshots: z.boolean(),
          video: z.boolean(),
          ownerViews: z.boolean(),
        })
        .optional()
        .catch(undefined),
    })
    // A remedy or session a newer Host names drops this block, never the machines list.
    .optional()
    .catch(undefined),
});
export type MachineComputerUse = z.infer<typeof MachineComputerUseSchema>;

/**
 * The helper IPC protocol: desktop main to `Opensteer Computer Use`, over a
 * Unix socket framed by a 4-byte big-endian length. The Swift side reads these
 * names and fields as its own contract, so this file decides them.
 *
 * Protocol 13 is 11 without the Apple data and iMessage methods, which moved to
 * `Opensteer Apple Data`. 12 is the Windows and Linux drivers' number
 * (`computer-use-driver.ts`), so the Mac helper never says it.
 */
export const computerUseHelperProtocolVersion = 13;
export const computerUseHelperMaxFrameBytes = 4 * 1_024 * 1_024;

export const ComputerUseHelperMethodSchema = z.enum([
  "hello",
  "window.resolve",
  "display.input",
  "display.input-reset",
  "display.resolve",
  "display.start",
  "display.demand",
  "display.refresh",
  "display.stop",
  "display.attach",
  "view.windows",
  "view.open",
  "view.renew",
  "view.close",
  "view.activate",
  "permissions.get",
  "point.pick",
  "permissions.request",
  "apps.installed",
  "app.resolve",
  "session.open",
  "session.close",
  "session.windows",
  "session.windowsExisting",
  "session.bind",
  "session.bindExisting",
  "session.observe",
  "session.act",
  "helper.exit",
]);
export type ComputerUseHelperMethod = z.infer<typeof ComputerUseHelperMethodSchema>;

const EmptyParamsSchema = z.strictObject({});

/**
 * A read of the grants. `fresh` is the Home's look for a task that waits on one: the desktop asks the
 * helper again instead of answering from what it last said. The helper itself is never sent it.
 */
const ReadGrantsParamsSchema = z.strictObject({ fresh: z.literal(true).optional() });

/**
 * The exact local graphical login that a Locked Use lease belongs to.
 * Desktop carries this opaque native identity only for fail-closed cleanup;
 * it is never sufficient to grant use or initiate an unlock.
 */
export const ComputerUseLockedConsoleSchema = z.strictObject({
  loginId: z.number().int().nonnegative().max(0xffff_ffff),
  userId: z.number().int().nonnegative().max(0xffff_ffff),
});
export type ComputerUseLockedConsole = z.infer<typeof ComputerUseLockedConsoleSchema>;

export const ComputerUseHelloParamsSchema = z.strictObject({
  loginText: z.literal(1).optional(),
  lockedUseVersion: z.literal(1).optional(),
  ownerInputVersion: MacOwnerInputVersionSchema,
  videoProfile: MacVideoProfileSchema,
  ownerViewVersion: z.literal(3).optional(),
  clientVersion: z.string().min(1).max(64),
  protocolVersion: z.number().int().positive().max(1_000),
});

/**
 * The helper's version answer. It states a range rather than one number: one
 * installed helper serves both Stable and Beta, so a newer Beta refreshing the
 * canonical copy must not disable the Stable app talking to it. Outside the
 * range the answer is `incompatible-version`: the desktop then installs its own
 * helper when that is newer, and the person updates Opensteer when it is not.
 */
export const ComputerUseHelloResultSchema = z.strictObject({
  loginText: LoginReceiverKeySchema.optional(),
  /** Whether a new Locked Use turn can start on this login without a manual unlock. */
  lockedUseAvailable: z.boolean().optional(),
  /** Save the exact login before a locked open can reach the helper, even if its reply is lost. */
  lockedUseConsole: ComputerUseLockedConsoleSchema.optional(),
  /** Present only when offered and the helper has qualified every native Locked Use component. */
  lockedUseVersion: z.literal(1).optional(),
  ownerInputVersion: MacOwnerInputVersionSchema,
  videoProfile: MacVideoProfileSchema,
  ownerViewVersion: z.number().int().positive().max(1000).optional(),
  helperVersion: z.string().min(1).max(64),
  minProtocolVersion: z.number().int().positive().max(1_000),
  permissions: ComputerUsePermissionsSchema,
  protocolVersion: z.number().int().positive().max(1_000),
  /**
   * Which delivery routes this helper build has. Read tolerantly: an older helper
   * states fewer routes, or none, and must still parse so it can be refused as
   * incompatible rather than failing the handshake.
   */
  routes: z
    .object({ windowLocation: z.boolean(), windowGroups: z.boolean().optional() })
    .optional(),
});

/**
 * `helper.exit`, which this app sends as it quits: the helper ends this
 * connection as if it had dropped, then exits unless another Opensteer app on
 * this Mac still holds a connection to it. Desktop main's own business, like
 * `hello`: no Runner can send it. New in protocol 11.
 */
export const ComputerUseHelperExitResultSchema = z.strictObject({ exiting: z.boolean() });

export const ComputerUsePermissionsResultSchema = z.strictObject({
  /** Desktop bridge advertisement derived from its authenticated helper handshake. */
  computerUseVersion: z.literal(2).optional(),
  ownerInputVersion: MacOwnerInputVersionSchema,
  videoProfile: MacVideoProfileSchema,
  ownerViewVersion: z.number().int().positive().max(1000).optional(),
  permissions: ComputerUsePermissionsSchema,
});

export const ComputerUsePermissionPaneSchema = z.enum(["accessibility", "screen-recording"]);
export type ComputerUsePermissionPane = z.infer<typeof ComputerUsePermissionPaneSchema>;

/** One explicit local consent action; never request both macOS grants together. */
export const ComputerUsePermissionsRequestParamsSchema = z.strictObject({
  pane: ComputerUsePermissionPaneSchema,
});

/**
 * The macOS grants the helper holds for apps it serves. `automation` is its
 * Automation permission for Messages; `full-disk-access` is its own Full Disk
 * Access, which only System Settings grants.
 */
export const ComputerUseDataGrantSchema = z.enum([
  "automation",
  "calendars",
  "contacts",
  "full-disk-access",
  "reminders",
]);
export type ComputerUseDataGrant = z.infer<typeof ComputerUseDataGrantSchema>;

/**
 * `requestable` means macOS asks when the person at this Mac asks it to:
 * never asked, or — for Calendars and Reminders — allowed to add but not to
 * read. `denied` means only System Settings can change it. `unknown` means
 * macOS will not say yet — Automation while Messages is not running — and
 * the helper settles it, without asking, before it acts.
 */
export const ComputerUseDataGrantStateSchema = z.enum([
  "granted",
  "requestable",
  "denied",
  "unknown",
]);
export type ComputerUseDataGrantState = z.infer<typeof ComputerUseDataGrantStateSchema>;

export const ComputerUseDataGrantsSchema = z.strictObject({
  automation: ComputerUseDataGrantStateSchema,
  calendars: ComputerUseDataGrantStateSchema,
  contacts: ComputerUseDataGrantStateSchema,
  "full-disk-access": ComputerUseDataGrantStateSchema,
  reminders: ComputerUseDataGrantStateSchema,
});
export type ComputerUseDataGrants = z.infer<typeof ComputerUseDataGrantsSchema>;

/**
 * The permission each grant is, as every surface names it. Opensteer Apple Data's own Full Disk
 * Access is what reading Messages takes, and is never the one files and commands use.
 */
export const computerUseDataGrantPermission = {
  automation: "automation",
  calendars: "calendars",
  contacts: "contacts",
  "full-disk-access": "messages",
  reminders: "reminders",
} as const satisfies Readonly<Record<ComputerUseDataGrant, MacPermission>>;

/**
 * The apps the helper serves, each with the grants its reads and
 * changes need. The Runner offers exactly these as helper-backed computer
 * apps, and the helper's tool lists are generated from exactly these catalog
 * definitions, so the two cannot disagree about which apps exist.
 */
export const computerUseDataApps = {
  "apple-calendar": { read: ["calendars"], write: ["calendars"] },
  "apple-contacts": { read: ["contacts"], write: ["contacts"] },
  "apple-messages": { read: ["full-disk-access", "contacts"], write: ["automation"] },
  "apple-reminders": { read: ["reminders"], write: ["reminders"] },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly read: readonly [ComputerUseDataGrant, ...ComputerUseDataGrant[]];
      readonly write: readonly [ComputerUseDataGrant, ...ComputerUseDataGrant[]];
    }
  >
>;
export type ComputerUseDataAppId = keyof typeof computerUseDataApps;
/** Additional native data providers; these do not use Mac helper grants. */
export const iphoneDataAppIds = ["iphone-location", "iphone-photos"] as const;
export const ComputerUseDataAppIdSchema = z.enum([
  "apple-calendar",
  "apple-contacts",
  "apple-messages",
  "apple-reminders",
] as const satisfies readonly ComputerUseDataAppId[]);

/** `data.status` and `data.request` both answer with every grant, as it stands now. */
export const ComputerUseDataStatusResultSchema = z.strictObject({
  grants: ComputerUseDataGrantsSchema,
});

/**
 * `data.status` on the bridge, for a Runner that opted in: whether this desktop has an Opensteer
 * Apple Data that can serve `plugins.mcp`. A missing grant does not withdraw it; the tool says so.
 */
export const ComputerUseBridgeDataStatusResultSchema = z.strictObject({
  ...ComputerUseDataStatusResultSchema.shape,
  pluginsMcp: z.literal(1).optional(),
});

/** One explicit local consent action for one grant. */
export const ComputerUseDataRequestParamsSchema = z.strictObject({
  grant: ComputerUseDataGrantSchema,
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

/** `imessage.account`: the account, and the newest row a new channel starts after. */
export const ComputerUseIMessageAccountResultSchema = z.strictObject({
  account: IMessageAccountSchema.nullable(),
  end: IMessagePositionSchema.nullable(),
});

/**
 * `imessage.poll`: the rows after `after`, as far as Messages has written them
 * whole. `owner` is the channel asking: it takes or renews that channel's claim
 * on the Apple account, which another channel on this Mac cannot share.
 */
export const ComputerUseIMessagePollParamsSchema = z.strictObject({
  accountId: IMessageAccountSchema.shape.id,
  after: IMessagePositionSchema,
  limit: z.number().int().min(1).max(500),
  owner: z.string().min(1).max(128),
});

export const IMessageRowSchema = z.strictObject({
  guid: z.string().max(256),
  /** Null for a row that is not a person texting the bot one to one over iMessage. */
  message: z
    .strictObject({
      handle: z.string().min(1).max(320),
      sentAt: z.iso.datetime({ offset: true }),
      text: z
        .string()
        .min(1)
        .max(64 * 1_024),
    })
    .nullable(),
  rowId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type IMessageRow = z.infer<typeof IMessageRowSchema>;

export const ComputerUseIMessagePollResultSchema = z.strictObject({
  account: z.enum(["current", "changed", "signed-out"]),
  claim: z.enum(["held", "busy"]),
  cursor: z.enum(["valid", "deleted", "rebuilt"]),
  rows: z.array(IMessageRowSchema).max(500),
});
export type ComputerUseIMessagePollResult = z.infer<typeof ComputerUseIMessagePollResultSchema>;

/** `imessage.send`: one reply, from the bound account; `key` makes it happen once. */
export const ComputerUseIMessageSendParamsSchema = z.strictObject({
  accountId: IMessageAccountSchema.shape.id,
  key: z.string().min(1).max(128),
  owner: z.string().min(1).max(128),
  text: z.string().min(1).max(4_000),
  to: z.string().min(1).max(320),
});

export const ComputerUseIMessageSendResultSchema = z.strictObject({
  key: z.string().min(1).max(128),
  sentAt: z.iso.datetime({ offset: true }),
});

export const ComputerUseInstalledAppsParamsSchema = z.strictObject({
  query: z.string().default(""),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().nonnegative().default(0),
  icons: z.boolean().default(false),
});
export type ComputerUseInstalledAppsParams = z.infer<typeof ComputerUseInstalledAppsParamsSchema>;

export const ComputerUseInstalledAppsResultSchema = z.strictObject({
  apps: z.array(ComputerUseInstalledAppSchema).max(computerUseMaxInstalledApps),
  total: z.number().int().nonnegative(),
});

/** Name, path, or bundle identifier — whatever the person or the Host has. */
export const ComputerUseResolveAppParamsSchema = z.strictObject({
  app: z.string().min(1).max(4_096),
});

export const ComputerUseResolveAppResultSchema = z.strictObject({
  app: ComputerUseResolvedAppSchema,
});

/**
 * Opening a session is bookkeeping only: it names the session and the task the
 * person sees on the pill. The helper keeps no approval list and no declared
 * app set; each observe and act carries the app and access it may touch.
 */
export const ComputerUseSessionOpenParamsSchema = z.strictObject({
  /** Host Run eligibility. Desktop still requires its own opt-in and a qualified helper. */
  allowLockedUse: z.literal(true).optional(),
  /** Requests cleanup metadata without changing older clients' strict replies. */
  cleanupVersion: z.literal(1).optional(),
  runId: RunIdSchema.optional(),
  threadTitle: z.string().max(240).nullable(),
  sessionId: ComputerUseSessionIdSchema,
});

export const ComputerUseSessionOpenResultSchema = z
  .strictObject({
    /** Present only with cleanupVersion 1 when this session owns a Locked Use lease. */
    lockedUse: z.literal(true).optional(),
    /** Required with lockedUse so a replacement helper can prove the same console secure. */
    lockedUseConsole: ComputerUseLockedConsoleSchema.optional(),
    sessionId: ComputerUseSessionIdSchema,
  })
  .superRefine((value, context) => {
    if ((value.lockedUse === true) !== (value.lockedUseConsole !== undefined))
      context.addIssue({
        code: "custom",
        message: "lockedUse and lockedUseConsole must be present together",
      });
  });

export const ComputerUseSessionParamsSchema = z
  .strictObject({
    /** Requests an explicit native cleanup receipt. */
    cleanupVersion: z.literal(1).optional(),
    /** Fail closed: absence alone is not proof that the console was secured. */
    requireSecureRelock: z.literal(true).optional(),
    /** Exact original graphical login; required for successor secure relock. */
    lockedUseConsole: ComputerUseLockedConsoleSchema.optional(),
    sessionId: ComputerUseSessionIdSchema,
  })
  .superRefine((value, context) => {
    if (
      (value.requireSecureRelock === true) !== (value.lockedUseConsole !== undefined) ||
      (value.requireSecureRelock && value.cleanupVersion !== 1)
    )
      context.addIssue({
        code: "custom",
        message: "Secure relock requires cleanupVersion 1 and the original lockedUseConsole",
      });
  });

export const ComputerUseSessionCloseResultSchema = z.union([
  EmptyParamsSchema,
  z.strictObject({ cleanupConfirmed: z.literal(true) }),
]);

export const ComputerUseSessionWindowsParamsSchema = ComputerUseWindowsParamsSchema.omit({
  noLaunch: true,
}).extend({
  app: ComputerUseSessionAppSchema,
  sessionId: ComputerUseSessionIdSchema,
});
export const ComputerUseSessionBindParamsSchema = ComputerUseBindParamsSchema.omit({
  noLaunch: true,
}).extend({
  app: ComputerUseSessionAppSchema,
  sessionId: ComputerUseSessionIdSchema,
});
export const ComputerUseSessionObserveParamsSchema = ComputerUseDispatchObserveParamsSchema.extend({
  app: ComputerUseSessionAppSchema,
  sessionId: ComputerUseSessionIdSchema,
});
export const ComputerUseSessionActParamsSchema = ComputerUseDispatchActParamsSchema.safeExtend({
  app: ComputerUseSessionAppSchema,
  sessionId: ComputerUseSessionIdSchema,
});

const helperRequestIdSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * The time left for one request, counted from when it is received.
 *
 * It is the Host's one deadline carried down every hop, so each hop can tell
 * work that never started from work whose answer was lost: a request still
 * queued when its time runs out is refused as not done, and one already
 * running stops between actions and reports what it completed. Only a hop
 * whose own wait outlives the deadline plus a grace ends anything, and then
 * only that request's session.
 */
export const computerUseMaxTimeoutMs = 120_000;
const ComputerUseTimeoutMsSchema = z.number().int().positive().max(computerUseMaxTimeoutMs);

export const ComputerUseWindowResolveParamsSchema = z.union([
  z.strictObject({ windowId: WindowIdSchema }),
  z.strictObject({ app: ComputerAppIdentitySchema }),
]);
export const ComputerUseWindowResolveResultSchema = z.object({
  windowId: WindowIdSchema.nullable(),
  app: ComputerAppIdentitySchema.nullable(),
  title: z.string().max(1024).nullable(),
  unavailableReason: z.string().nullable(),
});
export const ComputerUseHelperRequestSchema = z.discriminatedUnion("method", [
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("window.resolve"),
    params: ComputerUseWindowResolveParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.input"),
    params: z.lazy(() => macWindowVideoParams["display.input"]),
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.input-reset"),
    params: z.lazy(() => macWindowVideoParams["display.input-reset"]),
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.resolve"),
    params: z.lazy(() => macWindowVideoParams["display.resolve"]),
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.start"),
    params: z.lazy(() => macWindowVideoParams["display.start"]),
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.demand"),
    params: z.lazy(() => macWindowVideoParams["display.demand"]),
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.refresh"),
    params: z.lazy(() => macWindowVideoParams["display.refresh"]),
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.stop"),
    params: z.lazy(() => macWindowVideoParams["display.stop"]),
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("display.attach"),
    params: z.lazy(() => macWindowVideoParams["display.attach"]),
  }),

  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("view.windows"),
    params: ComputerUseViewWindowsParamsSchema,
  }),
  ...ComputerViewHelperRequestSchema.options,
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("hello"),
    params: ComputerUseHelloParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("permissions.get"),
    params: ReadGrantsParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("point.pick"),
    params: EmptyParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("permissions.request"),
    params: ComputerUsePermissionsRequestParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("apps.installed"),
    params: ComputerUseInstalledAppsParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("app.resolve"),
    params: ComputerUseResolveAppParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.open"),
    params: ComputerUseSessionOpenParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.close"),
    params: ComputerUseSessionParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.windows"),
    params: ComputerUseSessionWindowsParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.windowsExisting"),
    params: ComputerUseSessionWindowsParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.bind"),
    params: ComputerUseSessionBindParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.bindExisting"),
    params: ComputerUseSessionBindParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.observe"),
    params: ComputerUseSessionObserveParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("session.act"),
    params: ComputerUseSessionActParamsSchema,
  }),
]);
export type ComputerUseHelperRequest = z.infer<typeof ComputerUseHelperRequestSchema>;

/**
 * An answer carries no method, so the envelope cannot discriminate on one and
 * the caller parses `result` with the schema of the method it asked. This
 * table is the one place that pairing lives.
 */
export const computerUseHelperResults = {
  "window.resolve": ComputerUseWindowResolveResultSchema,
  "display.input": z.lazy(() => macWindowVideoResults["display.input"]),
  "display.input-reset": z.lazy(() => macWindowVideoResults["display.input-reset"]),
  "display.resolve": z.lazy(() => macWindowVideoResults["display.resolve"]),
  "display.start": z.lazy(() => macWindowVideoResults["display.start"]),
  "display.demand": z.lazy(() => macWindowVideoResults["display.demand"]),
  "display.refresh": z.lazy(() => macWindowVideoResults["display.refresh"]),
  "display.stop": z.lazy(() => macWindowVideoResults["display.stop"]),
  "display.attach": z.lazy(() => macWindowVideoResults["display.attach"]),
  "view.windows": ComputerUseViewWindowsResultSchema,
  "view.open": z.lazy(() => ComputerViewNativeResultSchema),
  "view.renew": z.lazy(() => ComputerViewNativeResultSchema),
  "view.close": z.lazy(() => ComputerViewNativeResultSchema),
  "view.activate": z.lazy(() => ComputerViewNativeResultSchema),
  "app.resolve": ComputerUseResolveAppResultSchema,
  "apps.installed": ComputerUseInstalledAppsResultSchema,
  hello: ComputerUseHelloResultSchema,
  "permissions.get": ComputerUsePermissionsResultSchema,
  "point.pick": z.strictObject({ crop: PointCropSchema.optional() }),
  "permissions.request": ComputerUsePermissionsResultSchema,
  "session.act": ComputerUseActResultSchema,
  "session.close": ComputerUseSessionCloseResultSchema,
  "session.windows": ComputerUseWindowsResultSchema,
  "session.windowsExisting": ComputerUseWindowsResultSchema,
  "session.bind": ComputerUseBindResultSchema,
  "session.bindExisting": ComputerUseBindResultSchema,
  "session.observe": ComputerUseObservationResultSchema,
  "session.open": ComputerUseSessionOpenResultSchema,
  "helper.exit": ComputerUseHelperExitResultSchema,
} satisfies Readonly<Record<ComputerUseHelperMethod, z.ZodType>>;

/**
 * `Opensteer Apple Data`: desktop main to the Mac app that holds the Contacts,
 * Calendars, Reminders, Automation and Full Disk Access grants, over its own
 * Unix socket with Computer Use's framing. It has no hello: the bundle declares
 * this number and the app and its helper are one release.
 *
 * Protocol 2 is 1 without `data.invoke`: its plugins are reached only through `plugins.mcp`.
 * Protocol 3 adds `plugins.cancel`, which stops a `plugins.mcp` call before it starts a change.
 */
export const appleDataHelperProtocolVersion = 3;
export const appleDataHelperMaxFrameBytes = 4 * 1_024 * 1_024;

export const AppleDataHelperMethodSchema = z.enum([
  "data.status",
  "data.request",
  "imessage.account",
  "imessage.poll",
  "imessage.send",
  "plugins.mcp",
  "plugins.cancel",
  "helper.exit",
]);
export type AppleDataHelperMethod = z.infer<typeof AppleDataHelperMethodSchema>;

/**
 * One JSON-RPC message of a plugin the helper serves itself, as the Home sent
 * it: a `builtin` MCP session has no process on the Runner, only this.
 */
export const AppleDataPluginsMcpParamsSchema = z.strictObject({
  message: z.record(z.string(), z.json()),
  pluginId: z.string().min(1).max(64),
  /** A private directory the Runner made for this call. Never from model arguments. */
  scratchDirectory: z.string().min(1).max(4_096).optional(),
});
export type AppleDataPluginsMcpParams = z.infer<typeof AppleDataPluginsMcpParamsSchema>;

/** The reply, or null for a notification, which has none. */
export const AppleDataPluginsMcpResultSchema = z.strictObject({
  message: z.record(z.string(), z.json()).nullable(),
});

/**
 * Stops one `plugins.mcp` request of the same connection, named by its frame id: a call that has
 * not started a change never starts one. Each hop names the request by the id it was written with
 * on that hop's own connection.
 */
export const AppleDataPluginsCancelParamsSchema = z.strictObject({
  requestId: helperRequestIdSchema,
});

/**
 * `stopped`: nothing of that call can still change anything: it was stopped before a change, or
 * it has ended. False when a change is under way, or when this hop cannot tell.
 */
export const AppleDataPluginsCancelResultSchema = z.strictObject({ stopped: z.boolean() });

export const AppleDataHelperRequestSchema = z.discriminatedUnion("method", [
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("data.status"),
    params: ReadGrantsParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("data.request"),
    params: ComputerUseDataRequestParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("imessage.account"),
    params: EmptyParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("imessage.poll"),
    params: ComputerUseIMessagePollParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("imessage.send"),
    params: ComputerUseIMessageSendParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("plugins.mcp"),
    params: AppleDataPluginsMcpParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("plugins.cancel"),
    params: AppleDataPluginsCancelParamsSchema,
  }),
  z.strictObject({
    id: helperRequestIdSchema,
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
    method: z.literal("helper.exit"),
    params: EmptyParamsSchema,
  }),
]);
export type AppleDataHelperRequest = z.infer<typeof AppleDataHelperRequestSchema>;

/** As `computerUseHelperResults`, for the methods of `Opensteer Apple Data`. */
export const appleDataHelperResults = {
  "data.request": ComputerUseDataStatusResultSchema,
  "data.status": ComputerUseDataStatusResultSchema,
  "helper.exit": ComputerUseHelperExitResultSchema,
  "imessage.account": ComputerUseIMessageAccountResultSchema,
  "imessage.poll": ComputerUseIMessagePollResultSchema,
  "imessage.send": ComputerUseIMessageSendResultSchema,
  "plugins.mcp": AppleDataPluginsMcpResultSchema,
  "plugins.cancel": AppleDataPluginsCancelResultSchema,
} satisfies Readonly<Record<AppleDataHelperMethod, z.ZodType>>;

export const AppleDataHelperReplySchema = z.union([
  z.strictObject({ id: helperRequestIdSchema, result: z.json() }),
  z.strictObject({ id: helperRequestIdSchema, error: ComputerUseErrorSchema.shape.error }),
]);

export const ComputerUseHelperResponseSchema = z.strictObject({
  id: helperRequestIdSchema,
  result: z.json(),
});
export type ComputerUseHelperResponse = z.infer<typeof ComputerUseHelperResponseSchema>;

export const ComputerUseHelperErrorSchema = z
  .strictObject({
    error: ComputerUseErrorSchema.shape.error.extend({
      /** Native retained secure cleanup after refusing this request. */
      cleanupPending: z.literal(true).optional(),
      /** Original console identity for fail-closed successor cleanup. */
      lockedUseConsole: ComputerUseLockedConsoleSchema.optional(),
    }),
    id: helperRequestIdSchema,
  })
  .superRefine((value, context) => {
    if ((value.error.lockedUseConsole !== undefined) !== (value.error.cleanupPending === true))
      context.addIssue({
        code: "custom",
        message: "lockedUseConsole and cleanupPending must be present together",
      });
  });
export type ComputerUseHelperError = z.infer<typeof ComputerUseHelperErrorSchema>;

/** Why a session ended without anybody asking it to. */
export const ComputerUseStopReasonSchema = z.enum(["user", "app-quit"]);
export type ComputerUseStopReason = z.infer<typeof ComputerUseStopReasonSchema>;

const computerUseEventVariants = [
  z.strictObject({
    event: z.literal("display.state"),
    params: z.lazy(() => MacWindowVideoStateSchema),
  }),
  z.strictObject({
    event: z.literal("display.source-ended"),
    params: z.lazy(() => MacWindowVideoSourceEventSchema),
  }),
  z.strictObject({
    event: z.literal("display.source-changed"),
    params: z.lazy(() => MacWindowVideoSourceEventSchema),
  }),
  z.strictObject({
    event: z.literal("session.stopped"),
    params: z
      .strictObject({
        /** Native is still securing the exact ended session epoch. */
        cleanupPending: z.literal(true).optional(),
        /** Original console identity for fail-closed successor cleanup. */
        lockedUseConsole: ComputerUseLockedConsoleSchema.optional(),
        reason: ComputerUseStopReasonSchema,
        /** A local fence announced without a receipt from the helper. */
        unconfirmed: z.literal(true).optional(),
        /**
         * The Run the stopped session belonged to. A phone names it, because
         * its owner's Stop can reach the Host only on a later stream, after the
         * Host forgot the sessions of the one that dropped; a Mac's desktop
         * ends its sessions with that connection and leaves it out.
         */
        runId: RunIdSchema.optional(),
        sessionId: ComputerUseSessionIdSchema,
      })
      .superRefine((value, context) => {
        if ((value.lockedUseConsole !== undefined) !== (value.cleanupPending === true))
          context.addIssue({
            code: "custom",
            message: "lockedUseConsole and cleanupPending must be present together",
          });
      }),
  }),
  z.strictObject({
    event: z.literal("display.owner-input"),
    params: z.lazy(() => MacOwnerInputEventSchema),
  }),
] as const;
/** An additive helper event consumed only by Desktop, never relayed to the Host. */
export const ComputerUseLockedUseAvailabilityEnvelopeSchema = z.strictObject({
  event: z.literal("locked-use.availability"),
  params: z.strictObject({ available: z.boolean() }),
});
export type ComputerUseLockedUseAvailabilityEnvelope = z.infer<
  typeof ComputerUseLockedUseAvailabilityEnvelopeSchema
>;

export const ComputerUseHelperEventSchema = z.discriminatedUnion("event", computerUseEventVariants);
export type ComputerUseHelperEvent = z.infer<typeof ComputerUseHelperEventSchema>;

/** Everything either end of the socket may read, inside the frame budget. */
export const ComputerUseHelperEnvelopeSchema = z
  .union([
    ComputerUseHelperRequestSchema,
    ComputerUseHelperErrorSchema,
    ComputerUseHelperResponseSchema,
    ComputerUseHelperEventSchema,
  ])
  .refine(helperFrameFits, `Computer use frame exceeds ${computerUseHelperMaxFrameBytes} bytes`);
export type ComputerUseHelperEnvelope = z.infer<typeof ComputerUseHelperEnvelopeSchema>;

function helperFrameFits(value: unknown): boolean {
  return utf8ByteLength(JSON.stringify(value)) <= computerUseHelperMaxFrameBytes;
}

/**
 * The bridge protocol: the Runner's `integrations` handler to desktop main,
 * over a loopback WebSocket minted per slot. It carries both Mac helpers'
 * methods minus the handshake and `helper.exit`, which are desktop main's
 * business with each helper and never a Runner's.
 *
 * Authentication is `Authorization: Bearer <token>` on the upgrade. The token
 * is minted per slot and never enters the Runner's environment: desktop main
 * delivers it as `OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN` among the Runner's
 * private secrets — on the local Runner's parent port, or on the standard
 * input `OPENSTEER_SECRETS_FD` names — exactly as the browser bridge's token
 * travels, and the Runner holds it only in memory.
 */
export const computerUseBridgeMaxFrameBytes = 4 * 1_024 * 1_024;
/** Connection opt-in keeps readiness replies readable by previous strict Runners. */
export const computerUseBridgeVideoProfileHeader = "x-opensteer-mac-video-profile";
export const computerUseBridgeMacSessionHeader = "x-opensteer-mac-session";
export const computerUseBridgeOwnerInputHeader = "x-opensteer-mac-owner-input";
/** Asks `data.status` to say whether this desktop can serve `plugins.mcp`. */
export const computerUseBridgePluginsHeader = "x-opensteer-mac-plugins";
export const ComputerUseBridgeTokenSchema = z.string().min(32).max(4_096);

/**
 * Desktop main's own methods, which never reach the helper: the Runner relays
 * the Host's approval list and the outcome of an answer, and main acknowledges
 * each with `{}` at once — the person's answer comes back later as an event.
 */

/** The Apple Data helper's methods a Runner may name. */
export const AppleDataBridgeMethodSchema = AppleDataHelperMethodSchema.exclude(["helper.exit"]);
export type AppleDataBridgeMethod = z.infer<typeof AppleDataBridgeMethodSchema>;

export const ComputerUseBridgeMethodSchema = z.enum([
  ...ComputerUseHelperMethodSchema.exclude(["hello", "helper.exit", "point.pick"]).options,
  ...AppleDataBridgeMethodSchema.options,
  "passwords.control",
  "passwords.capabilities",
  ...iphoneRunnerMethodSchema.options,
]);
export type ComputerUseBridgeMethod = z.infer<typeof ComputerUseBridgeMethodSchema>;

/** Only the helper knows which of its tools change nothing, so every call may. */
const PluginToolCallSchema = z.object({ message: z.object({ method: z.literal("tools/call") }) });

/**
 * Whether a request may change something, and a lost, late or unreadable answer
 * must stay unknown. A phone observation can take an exclusive hold when the
 * Host has not yet confirmed that session.
 */
export function computerUseRequestMayHaveEffect(
  method: string,
  params: unknown,
  phoneHold = false,
): boolean {
  if (
    method === "windows" ||
    method === "bind" ||
    method === "session.windows" ||
    method === "session.bind"
  )
    return !(
      typeof params === "object" &&
      params !== null &&
      "noLaunch" in params &&
      params.noLaunch === true
    );
  if (
    (method === "observe" && phoneHold) ||
    method === "act" ||
    method === "click" ||
    method === "type" ||
    method === "key" ||
    method === "setValue" ||
    method === "scroll" ||
    method === "display.input" ||
    method === "display.input-reset" ||
    method === "session.act" ||
    method === "session.close" ||
    method === "iphone.perform" ||
    method === "iphone.unlock" ||
    method === "iphone.session.open" ||
    method === "iphone.session.close" ||
    method === "iphone.cancel" ||
    method === "imessage.send" ||
    method === "view.open" ||
    method === "view.activate"
  )
    return true;
  if (method === "window.resolve")
    return typeof params === "object" && params !== null && "app" in params;
  return method === "plugins.mcp" && PluginToolCallSchema.safeParse(params).success;
}

/** Each approval method's params and its acknowledgement. */

export const computerUseBridgePasswordsParams = {
  "passwords.control": PasswordSignInAuthorityCommandSchema,
  "passwords.capabilities": EmptyParamsSchema,
} as const;
export const computerUseBridgePasswordsResults = {
  "passwords.control": PasswordSignInAuthorityResultSchema,
  "passwords.capabilities": z.strictObject({
    receiver: LoginReceiverKeySchema.nullable(),
    authority: z
      .number()
      .int()
      .positive()
      .nullable()
      .transform((version) => (version === 2 ? (2 as const) : null)),
  }),
} as const;

const bridgeRequestIdSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const ComputerUseBridgeRequestSchema = z
  .strictObject({
    id: bridgeRequestIdSchema,
    kind: z.literal("request"),
    method: ComputerUseBridgeMethodSchema,
    params: z.json(),
    timeoutMs: ComputerUseTimeoutMsSchema.optional(),
  })
  .superRefine((request, context) => {
    const method = iphoneRunnerMethodSchema.safeParse(request.method);
    if (method.success && !iphoneRunnerParams[method.data].safeParse(request.params).success)
      context.addIssue({
        code: "custom",
        path: ["params"],
        message: "Invalid iPhone request parameters",
      });
  });
export type ComputerUseBridgeRequest = z.infer<typeof ComputerUseBridgeRequestSchema>;

/**
 * One answer, which is a result or a refusal and never both: two members
 * rather than two optional fields, so a frame carrying each of them cannot be
 * read as either.
 */
export const ComputerUseBridgeResponseSchema = z.union([
  z.strictObject({ id: bridgeRequestIdSchema, kind: z.literal("response"), result: z.json() }),
  z.strictObject({
    error: ComputerUseErrorSchema.shape.error,
    id: bridgeRequestIdSchema,
    kind: z.literal("response"),
  }),
]);
export type ComputerUseBridgeResponse = z.infer<typeof ComputerUseBridgeResponseSchema>;

/**
 * What desktop main tells its Runner unasked: a helper session stopped, an
 * approval answered, or the person at the Mac answered macOS about a grant,
 * so every app's readiness is read again now rather than on its next round.
 */
const MacComputerUseBridgeEventSchema = z.discriminatedUnion("event", [
  z.strictObject({
    kind: z.literal("event"),
    event: z.literal("mac.session"),
    state: MacSessionStateSchema,
  }),
  z.strictObject({
    event: z.literal("passwords.event"),
    kind: z.literal("event"),
    params: PasswordSignInAuthorityEventSchema,
  }),
  z.strictObject({ ...computerUseEventVariants[0].shape, kind: z.literal("event") }),
  z.strictObject({ ...computerUseEventVariants[1].shape, kind: z.literal("event") }),
  z.strictObject({ ...computerUseEventVariants[2].shape, kind: z.literal("event") }),
  z.strictObject({ ...computerUseEventVariants[3].shape, kind: z.literal("event") }),
  z.strictObject({ ...computerUseEventVariants[4].shape, kind: z.literal("event") }),
  z.strictObject({ event: z.literal("grants.changed"), kind: z.literal("event") }),
]);
export const ComputerUseBridgeEventSchema = z.union([
  MacComputerUseBridgeEventSchema,
  iphoneRunnerEventSchema,
]);
export type ComputerUseBridgeEvent = z.infer<typeof ComputerUseBridgeEventSchema>;

export const ComputerUseBridgeFrameSchema = z
  .union([
    ComputerUseBridgeRequestSchema,
    ComputerUseBridgeResponseSchema,
    ComputerUseBridgeEventSchema,
  ])
  .refine(
    bridgeFrameFits,
    `Computer use bridge frame exceeds ${computerUseBridgeMaxFrameBytes} bytes`,
  );
export type ComputerUseBridgeFrame = z.infer<typeof ComputerUseBridgeFrameSchema>;

function bridgeFrameFits(value: unknown): boolean {
  return utf8ByteLength(JSON.stringify(value)) <= computerUseBridgeMaxFrameBytes;
}

export const ComputerUseTabRequestSchema = z.strictObject({
  operation: z.literal("tab"),
  target: TabIdSchema,
  args: z.strictObject({}),
});
export const ComputerUseTabBindingSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("window"),
    connectionId: z.string().min(1).max(255),
    tabId: TabIdSchema,
    window: z.strictObject({
      windowId: WindowIdSchema,
      title: z.string().max(1024),
      ref: ComputerUseWindowRefSchema,
    }),
  }),
  z.strictObject({
    kind: z.literal("phone"),
    connectionId: z.string().min(1).max(255),
    tabId: TabIdSchema,
    name: z.string().max(200),
    computerId: z.union([DeviceIdSchema, RunnerIdSchema]),
  }),
]);
export type ComputerUseTabBinding = z.infer<typeof ComputerUseTabBindingSchema>;
