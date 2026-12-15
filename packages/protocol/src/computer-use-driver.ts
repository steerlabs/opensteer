/**
 * Driver Protocol v12: the OS-neutral contract between Opensteer desktop and a
 * native computer-use driver.
 *
 * Protocol 11 is the signed Swift helper's protocol and stays exactly as it is
 * (`computer-use.ts`); a Mac keeps speaking it. Protocol 12 is what the Windows
 * and Linux drivers (`opensteer-computer-use[.exe]`) speak, and what Desktop
 * translates a Mac helper's protocol-11 answers into, so everything above the
 * driver reads one honest description of the computer:
 *
 * - which **backend** drives it (`macos`, `windows`, `linux-x11`,
 *   `linux-wayland`);
 * - what it can **capture** (a window, a display) and whether that needs the
 *   person's consent;
 * - how it delivers **input**: into one background window without touching the
 *   person's pointer (`background-window`, macOS only), or through the
 *   person's own shared mouse and keyboard (`shared-desktop`), which is one
 *   physical seat and therefore needs a {@link PhysicalInputSeatLease};
 * - the **desktop session** state (locked, secure desktop, disconnected);
 * - **permission remedies** as structured codes rather than sentences to be
 *   string-matched;
 * - the **geometry** that maps screenshot pixels to desktop coordinates.
 *
 * The transport is unchanged: one JSON envelope per frame, prefixed by its
 * 4-byte big-endian length, at most 4 MiB, and the binary H.264/JPEG media
 * pipe of `@opensteer/media/wire` (version 1) beside it.
 * `packages/protocol/fixtures/computer-use-v12-wire.json` holds canonical
 * frames, byte for byte, for the native drivers' own tests.
 */
import { WindowIdSchema, RunIdSchema } from "@opensteer/core";
import {
  ComputerAppBundleIdSchema,
  ComputerAppTeamIdSchema,
  LinuxDesktopAppIdentitySchema,
  WindowsDesktopAppIdentitySchema,
  macAppIdentityOf,
  taggedDesktopAppIdentity,
  type ComputerAppIdentity,
  type DesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import { z } from "zod";
import {
  ComputerUseActResultSchema,
  ComputerUseActionsSchema,
  ComputerUseBindResultSchema,
  ComputerUseErrorCodeSchema,
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseObservationSchema,
  ComputerUsePermissionsResultSchema,
  ComputerUseResolveAppParamsSchema,
  ComputerUseRiskSchema,
  ComputerUseSessionIdSchema,
  ComputerUseSnapshotSchema,
  ComputerUseViewWindowsResultSchema,
  ComputerUseWindowRefSchema,
  ComputerUseWindowsResultSchema,
  ComputerUseAccessSchema,
  computerUseHelperMaxFrameBytes,
  computerUseHelperProtocolVersion,
  computerUseIconMaxBase64Length,
  computerUseMaxInstalledApps,
  computerUseMaxTimeoutMs,
  computerUseTreeMaxBytes,
  type ComputerUseErrorCode,
  type ComputerUsePermissions,
  type MacSessionState,
} from "./computer-use.js";
import {
  DisplayDemandSchema,
  DisplayMaxLongSideSchema,
  DisplayProducerSourceSchema,
  DisplayStreamIdSchema,
  MacDisplayWarmSchema,
  NativeWindowTargetSchema,
} from "./display-stream.js";
import {
  MacOwnerInputVersionSchema,
  MacVideoProfileSchema,
  MacWindowVideoSourceEventSchema,
  MacWindowVideoStateSchema,
  MacOwnerInputEventSchema,
  macWindowVideoParams,
  macWindowVideoResults,
} from "./mac-window-video.js";
import type { ComputerAppRemedy } from "./computer-apps.js";

import {
  DesktopSessionStateSchema,
  PermissionRemedyCodeSchema,
  PermissionRemedySchema,
  PhysicalInputSeatConsentScopeSchema,
  PhysicalInputSeatLeaseSchema,
  physicalInputSeatMaxLeaseMs,
  type DesktopCapabilitySummary,
  type DesktopSessionState,
  type PermissionRemedy,
  type PermissionRemedyBlock,
  type PermissionRemedyCode,
} from "./computer-use-desktop.js";
export * from "./computer-use-desktop.js";

/** The driver protocol this package declares. */
export const computerUseDriverProtocolVersion = 12;
/** The Mac helper's protocol, which Desktop adapts to v12 and never changes. */
export const computerUseDriverLegacyProtocolVersion = computerUseHelperProtocolVersion;
/** One envelope's budget, unchanged from protocol 11. */
export const computerUseDriverMaxFrameBytes = computerUseHelperMaxFrameBytes;
/** The length prefix: an unsigned 32-bit big-endian byte count of the JSON that follows. */
export const computerUseDriverFrameHeaderBytes = 4;
/** The binary media pipe beside the JSON socket (`@opensteer/media/wire`), unchanged. */
export const computerUseDriverMediaWireVersion = 1;

/**
 * The media pipe beside a Windows or Linux driver's JSON endpoint: a second
 * named pipe (`…-media`) or Unix socket (`computer-use-media.sock`).
 *
 * Every record is one `@opensteer/media/wire` version-1 record, prefixed by the
 * same 4-byte big-endian length the JSON endpoint uses, at most
 * {@link computerUseDriverMaxMediaRecordBytes}. One connection carries one
 * window video stream, attached by the token `display.start` answered:
 *
 * 1. Desktop sends `OPEN` on stream 0 with `{ requestId: <attachmentToken> }`.
 * 2. The driver answers `OPEN` on the stream handle it chose (1 or more) with
 *    the same `requestId`, or `CLOSE` on stream 0 with that `requestId` and a
 *    `reason` when the token is unknown, used or expired — then closes.
 * 3. The driver sends `FRAME` records (H.264 Annex B: every key frame carries
 *    its SPS; or JPEG) and may send `POSTER`, `CONFIG` and `STATE` on that
 *    handle. A record's epoch is the capture generation the driver's
 *    `display.state` events name: 1 for the first, growing with each new
 *    capture; sequences grow for the whole stream.
 * 4. Desktop credits each frame it relayed with `ACK` (handle, epoch,
 *    sequence), exactly once and in order, and may ask for a key frame with
 *    `KEYREQ`. A driver keeps at most a few unacknowledged frames in flight.
 * 5. Either side ends the stream by closing the connection; the driver may say
 *    why first with `CLOSE` on the handle.
 *
 * Nothing else travels here: control stays on the JSON endpoint.
 */
export const computerUseDriverMediaAttachStream = 0;
/** One length-prefixed media record's budget: a frame header and the largest payload. */
export const computerUseDriverMaxMediaRecordBytes = 40 + 4 * 1_024 * 1_024;

/** The codecs a driver's media pipe can stream. */
export const DriverMediaCodecSchema = z.enum(["h264", "jpeg"]);
export type DriverMediaCodec = z.infer<typeof DriverMediaCodecSchema>;

/**
 * What a driver's media pipe streams, said in its hello. Absent, or with no
 * codecs, the driver streams no live window video.
 */
export const DriverMediaSchema = z.strictObject({
  wireVersion: z.literal(computerUseDriverMediaWireVersion),
  codecs: z.array(DriverMediaCodecSchema).max(2),
});
export type DriverMedia = z.infer<typeof DriverMediaSchema>;

// ---------------------------------------------------------------------------
// Backends, scopes and session state
// ---------------------------------------------------------------------------

/**
 * What drives one computer. Linux is split by display server because the two
 * differ in what is possible at all: X11 can capture and inject directly,
 * Wayland only through xdg-desktop-portal with the person's consent.
 */
export const DriverBackendSchema = z.enum(["macos", "windows", "linux-x11", "linux-wayland"]);
export type DriverBackend = z.infer<typeof DriverBackendSchema>;

/** The desktop OS a backend runs on, in the platform vocabulary of `DesktopAppIdentity`. */
export function driverBackendPlatform(backend: DriverBackend): "macos" | "windows" | "linux" {
  return backend === "macos" ? "macos" : backend === "windows" ? "windows" : "linux";
}

/** The Node.js platform a backend runs on. */
export function driverBackendNodePlatform(backend: DriverBackend): "darwin" | "win32" | "linux" {
  return backend === "macos" ? "darwin" : backend === "windows" ? "win32" : "linux";
}

/** What one capture names: one window's pixels, or a whole display's. */
export const CaptureScopeSchema = z.enum(["window", "display"]);
export type CaptureScope = z.infer<typeof CaptureScopeSchema>;

/**
 * How a driver delivers an agent's input.
 *
 * - `background-window`: into one target window without moving the person's
 *   pointer or focus. Only macOS has it.
 * - `shared-desktop`: through the session's one pointer and keyboard
 *   (SendInput, XTest, the RemoteDesktop portal). The person sees the pointer
 *   move and loses focus while it acts, so it needs a {@link PhysicalInputSeatLease}.
 * - `none`: the driver can see but never act.
 */
export const InputScopeSchema = z.enum(["background-window", "shared-desktop", "none"]);
export type InputScope = z.infer<typeof InputScopeSchema>;

/** The Mac readiness value an older Host, Runner or client reads for a v12 session state. */
export function desktopSessionStateToMac(state: DesktopSessionState): MacSessionState {
  switch (state) {
    case "secure-desktop":
      return "locked";
    case "disconnected":
      return "inactive";
    default:
      return state;
  }
}

/** The sentence a person reads about a session that cannot be used right now, or null. */
export function desktopSessionProblem(
  state: DesktopSessionState | undefined,
  backend: DriverBackend = "macos",
): string | null {
  const computer = backend === "macos" ? "this Mac" : "this computer";
  switch (state) {
    case "locked":
      return `The screen on ${computer} is locked. The owner can unlock it to allow app control.`;
    case "secure-desktop":
      return "Windows is showing a secure screen (a sign-in or administrator prompt). The person at this computer has to answer it first.";
    case "disconnected":
      return "Nobody is signed in to this computer's desktop session right now.";
    case "inactive":
      return `The desktop session on ${computer} is inactive. Ask the person to return to it.`;
    case "unknown":
      return `Waiting for ${computer} to confirm its desktop is available.`;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Permission remedies
// ---------------------------------------------------------------------------

/** The catalog remedy an older Host or client reads, for the remedies it has a name for. */
export function permissionRemedyLegacyRemedy(code: PermissionRemedyCode): ComputerAppRemedy | null {
  switch (code) {
    case "macos-screen-recording":
      return "screen-recording";
    case "macos-accessibility":
      return "accessibility";
    case "macos-full-disk-access":
      return "full-disk-access";
    case "macos-automation":
      return "automation";
    default:
      return null;
  }
}

/** The structured code for a legacy catalog remedy. */
export function permissionRemedyCodeFromLegacy(
  remedy: ComputerAppRemedy,
): PermissionRemedyCode | null {
  switch (remedy) {
    case "screen-recording":
      return "macos-screen-recording";
    case "accessibility":
      return "macos-accessibility";
    case "full-disk-access":
      return "macos-full-disk-access";
    case "automation":
      return "macos-automation";
    default:
      return null;
  }
}

/**
 * The structured code an older Mac peer meant, read from its sentence. Only a
 * peer that predates remedy codes is read this way; a v12 driver always
 * states its code, and a code always wins over a sentence.
 */
export function legacyPermissionRemedyCode(
  message: string,
  operation?: string,
): PermissionRemedyCode | null {
  const lower = message.toLowerCase();
  const screen = lower.includes("screen recording");
  const accessibility = lower.includes("accessibility");
  if (screen && !accessibility) return "macos-screen-recording";
  if (lower.includes("full disk access")) return "macos-full-disk-access";
  if (lower.includes("automation")) return "macos-automation";
  if (screen && (operation === "observe" || operation === "windows"))
    return "macos-screen-recording";
  if (accessibility) return "macos-accessibility";
  return null;
}

/** What the old two-grant shape says about a v12 driver, for the readers that only know it. */
export function legacyPermissionsFromRemedies(
  remedies: readonly PermissionRemedy[],
): ComputerUsePermissions {
  const blocks = (part: PermissionRemedyBlock) =>
    remedies.some((remedy) => remedy.blocks.includes(part));
  return {
    // Seeing needs capture; Screen Recording is what a Mac calls the capture grant.
    screenRecording: blocks("capture") ? "denied" : "granted",
    // Acting needs input and the tree; Accessibility is what a Mac calls both.
    accessibility: blocks("input") || blocks("tree") ? "denied" : "granted",
  };
}

const macRemedies = {
  "macos-screen-recording": {
    blocks: ["capture"],
    detail: "Turn on macOS Screen Recording for Opensteer Computer Use.",
    requestable: true,
    settingsUri: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  },
  "macos-accessibility": {
    blocks: ["input", "tree"],
    detail: "Turn on macOS Accessibility for Opensteer Computer Use.",
    requestable: true,
    settingsUri: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  },
} as const satisfies Partial<Record<PermissionRemedyCode, Omit<PermissionRemedy, "code">>>;

/** The remedies a protocol-11 Mac helper's two grants mean. */
export function permissionRemediesFromLegacy(
  permissions: ComputerUsePermissions,
): PermissionRemedy[] {
  const remedies: PermissionRemedy[] = [];
  if (permissions.screenRecording !== "granted")
    remedies.push({
      code: "macos-screen-recording",
      ...macRemedies["macos-screen-recording"],
      blocks: [...macRemedies["macos-screen-recording"].blocks],
    });
  if (permissions.accessibility !== "granted")
    remedies.push({
      code: "macos-accessibility",
      ...macRemedies["macos-accessibility"],
      blocks: [...macRemedies["macos-accessibility"].blocks],
    });
  return remedies;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

const CoordinateSchema = z.number().min(-1_000_000).max(1_000_000);

/**
 * How screenshot pixels map to the desktop the driver injects into.
 *
 * `origin` is the desktop position of the screenshot's top-left, `scale` the
 * desktop units per screenshot pixel, in `coordinateSpace`: macOS points, or
 * the physical pixels of a per-monitor-DPI-aware Windows driver or an X11 or
 * Wayland compositor. `osScale` is the display's own scale factor (125% is
 * 1.25), stated so a person-facing overlay can match it; it never enters the
 * mapping.
 */
export const DriverGeometrySchema = z.strictObject({
  coordinateSpace: z.enum(["points", "pixels"]),
  origin: z.strictObject({ x: CoordinateSchema, y: CoordinateSchema }),
  scale: z.number().min(0.05).max(16),
  screenshot: z.strictObject({
    width: z.number().int().positive().max(16_384),
    height: z.number().int().positive().max(16_384),
  }),
  osScale: z.number().min(0.5).max(8).optional(),
  displayId: z.string().min(1).max(128).optional(),
});
export type DriverGeometry = z.infer<typeof DriverGeometrySchema>;

/** Where a screenshot pixel lands on the desktop, in the geometry's coordinate space. */
export function geometryScreenshotPointToDesktop(
  geometry: DriverGeometry,
  point: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number } {
  return {
    x: geometry.origin.x + point.x * geometry.scale,
    y: geometry.origin.y + point.y * geometry.scale,
  };
}

/** The screenshot pixel a desktop point shows, the inverse of the above. */
export function geometryDesktopPointToScreenshot(
  geometry: DriverGeometry,
  point: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number } {
  return {
    x: (point.x - geometry.origin.x) / geometry.scale,
    y: (point.y - geometry.origin.y) / geometry.scale,
  };
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * Features that exist only because a Mac and its Apple account provide them.
 * A Windows or Linux driver states every one false, and the schema refuses
 * anything else, so no Runner ever advertises them from a non-Apple bridge.
 */
export const DriverAppleCapabilitiesSchema = z.strictObject({
  protectedLoginText: z.boolean(),
  passwordSignIn: z.boolean(),
  cardUse: z.boolean(),
  iphoneBridge: z.boolean(),
  lockedUse: z.boolean(),
  appleData: z.boolean(),
});
export type DriverAppleCapabilities = z.infer<typeof DriverAppleCapabilitiesSchema>;
export const noAppleCapabilities: DriverAppleCapabilities = Object.freeze({
  protectedLoginText: false,
  passwordSignIn: false,
  cardUse: false,
  iphoneBridge: false,
  lockedUse: false,
  appleData: false,
});

export const DriverCapabilitiesSchema = z
  .strictObject({
    backend: DriverBackendSchema,
    capture: z.strictObject({
      scopes: z.array(CaptureScopeSchema).max(2),
      /** Whether a covered or minimized window still yields its own pixels. */
      occludedWindows: z.boolean(),
      /** Whether the binary media pipe streams live video. */
      video: z.boolean(),
      /** `per-session`: the OS asks the person once per driver session (a Wayland portal). */
      consent: z.enum(["none", "per-session", "per-capture"]),
    }),
    input: z.strictObject({
      scope: InputScopeSchema,
      /** Input reaches one window without moving the person's pointer or focus. */
      backgroundControl: z.boolean(),
      /** Input goes through the session's one shared pointer and keyboard. */
      sharedDesktopInput: z.boolean(),
      /** Whether input can reach a window running elevated (UIPI on Windows). */
      elevatedTargets: z.boolean(),
    }),
    accessibilityTree: z.boolean(),
    apps: z.strictObject({ installed: z.boolean(), launch: z.boolean() }),
    /** The person's own input relayed into a streamed window. */
    ownerInput: z.boolean(),
    ownerViews: z.boolean(),
    apple: DriverAppleCapabilitiesSchema,
  })
  .superRefine((capabilities, context) => {
    const issue = (message: string, path: (string | number)[]) =>
      context.addIssue({ code: "custom", message, path });
    if (capabilities.backend !== "macos") {
      for (const [name, value] of Object.entries(capabilities.apple))
        if (value) issue(`Only a Mac driver can offer ${name}`, ["apple", name]);
      if (capabilities.input.backgroundControl)
        issue("Only a Mac driver delivers input to a background window", [
          "input",
          "backgroundControl",
        ]);
    }
    const { scope, backgroundControl, sharedDesktopInput } = capabilities.input;
    if ((scope === "background-window") !== backgroundControl)
      issue("background-window input is exactly backgroundControl", ["input", "scope"]);
    if (scope === "shared-desktop" && !sharedDesktopInput)
      issue("shared-desktop input is sharedDesktopInput", ["input", "sharedDesktopInput"]);
    if (scope === "none" && (backgroundControl || sharedDesktopInput))
      issue("A driver without input offers neither input route", ["input", "scope"]);
  });
export type DriverCapabilities = z.infer<typeof DriverCapabilitiesSchema>;

/**
 * Whether acting needs the computer's one physical input seat: the driver can
 * only act through the person's shared pointer and keyboard.
 */
export function driverRequiresInputSeat(capabilities: Pick<DriverCapabilities, "input">): boolean {
  return capabilities.input.sharedDesktopInput && !capabilities.input.backgroundControl;
}

/** Whether a driver can see anything at all, which is enough for viewing and streaming. */
export function driverCanView(
  capabilities: Pick<DriverCapabilities, "capture">,
  remedies: readonly PermissionRemedy[],
): boolean {
  return (
    capabilities.capture.scopes.length > 0 &&
    !remedies.some((remedy) => remedy.blocks.includes("capture"))
  );
}

/** Whether a driver can act right now: an input route and no remedy blocking input. */
export function driverCanAct(
  capabilities: Pick<DriverCapabilities, "input">,
  remedies: readonly PermissionRemedy[],
): boolean {
  return (
    capabilities.input.scope !== "none" &&
    !remedies.some((remedy) => remedy.blocks.includes("input"))
  );
}

/**
 * What a protocol-11 Mac helper can do, stated as v12 capabilities: input into
 * background windows, window capture with occluded windows, and the Apple
 * features its handshake actually offered.
 */
export function macLegacyDriverCapabilities(hello: {
  readonly loginText?: unknown;
  readonly lockedUseVersion?: 1 | undefined;
  readonly ownerInputVersion?: 2 | undefined;
  readonly ownerViewVersion?: number | undefined;
  readonly videoProfile?: 1 | undefined;
}): DriverCapabilities {
  return {
    backend: "macos",
    capture: {
      scopes: ["window"],
      occludedWindows: true,
      video: true,
      consent: "none",
    },
    input: {
      scope: "background-window",
      backgroundControl: true,
      sharedDesktopInput: false,
      elevatedTargets: true,
    },
    accessibilityTree: true,
    apps: { installed: true, launch: true },
    ownerInput: hello.ownerInputVersion === 2,
    ownerViews: hello.ownerViewVersion !== undefined,
    apple: {
      protectedLoginText: hello.loginText !== undefined,
      passwordSignIn: true,
      cardUse: true,
      iphoneBridge: true,
      lockedUse: hello.lockedUseVersion === 1,
      appleData: true,
    },
  };
}

// ---------------------------------------------------------------------------
// Physical input seat lease
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------

/** On the v12 wire every identity is tagged, a Mac one included. */
export const DriverAppIdentitySchema = z.union([
  z.strictObject({
    platform: z.literal("macos"),
    bundleId: ComputerAppBundleIdSchema,
    displayName: z.string().min(1).max(255),
    teamId: ComputerAppTeamIdSchema.nullable(),
  }),
  WindowsDesktopAppIdentitySchema,
  LinuxDesktopAppIdentitySchema,
]);
export type DriverAppIdentity = z.infer<typeof DriverAppIdentitySchema>;

/** The tagged wire spelling of any stored desktop identity. */
export function driverAppIdentity(identity: DesktopAppIdentity): DriverAppIdentity {
  return taggedDesktopAppIdentity(identity);
}

/** The protocol-11 Mac identity for a v12 one, or null for a Windows or Linux app. */
export function legacyAppIdentityFromDriver(
  identity: DriverAppIdentity,
): ComputerAppIdentity | null {
  return macAppIdentityOf(identity);
}

export const DriverSessionAppSchema = z.strictObject({
  access: ComputerUseAccessSchema,
  identity: DriverAppIdentitySchema,
});
export type DriverSessionApp = z.infer<typeof DriverSessionAppSchema>;

const Base64Schema = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/u);

export const DriverInstalledAppSchema = z.strictObject({
  iconPng: Base64Schema.max(computerUseIconMaxBase64Length).optional(),
  identity: DriverAppIdentitySchema,
  running: z.boolean(),
});
export const DriverResolvedAppSchema = z.strictObject({
  allowed: z.boolean(),
  identity: DriverAppIdentitySchema,
  path: z.string().min(1).max(4_096),
  reason: z.string().min(1).max(1_000).nullable(),
  risk: ComputerUseRiskSchema,
  running: z.boolean(),
});

/** A v11 observation with a tagged identity and the geometry its pixels map through. */
export const DriverObservationSchema = z
  .strictObject({
    ...ComputerUseObservationSchema.shape,
    app: DriverAppIdentitySchema,
    transform: DriverGeometrySchema,
  })
  .superRefine((observation, context) => {
    if (new TextEncoder().encode(observation.tree).byteLength > computerUseTreeMaxBytes)
      context.addIssue({
        code: "custom",
        message: `An observation tree must be at most ${computerUseTreeMaxBytes} bytes of UTF-8`,
        path: ["tree"],
      });
  });
export type DriverObservation = z.infer<typeof DriverObservationSchema>;

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

/**
 * The v12 methods. Apple-only ones (`data.*`, `imessage.*`, `point.pick`,
 * locked use) are not here: a driver that is not a Mac never answers them,
 * and a Mac answers them on protocol 11.
 */
export const DriverMethodSchema = z.enum([
  "hello",
  "helper.exit",
  "permissions.get",
  "permissions.request",
  "apps.installed",
  "app.resolve",
  "session.open",
  "session.close",
  "session.windows",
  "session.bind",
  "session.observe",
  "session.act",
  "window.resolve",
  "view.windows",
  "display.resolve",
  "display.start",
  "display.demand",
  "display.refresh",
  "display.stop",
  "display.attach",
  "display.input",
  "display.input-reset",
  "seat.state",
  "seat.acquire",
  "seat.release",
]);
export type DriverMethod = z.infer<typeof DriverMethodSchema>;

export const DriverHelloParamsSchema = z.strictObject({
  protocolVersion: z.number().int().positive().max(1_000),
  minProtocolVersion: z.number().int().positive().max(1_000),
  clientVersion: z.string().min(1).max(64),
  ownerInputVersion: MacOwnerInputVersionSchema,
  videoProfile: MacVideoProfileSchema,
});
export type DriverHelloParams = z.infer<typeof DriverHelloParamsSchema>;

export const DriverHelloResultSchema = z.strictObject({
  protocolVersion: z.number().int().positive().max(1_000),
  minProtocolVersion: z.number().int().positive().max(1_000),
  helperVersion: z.string().min(1).max(64),
  capabilities: DriverCapabilitiesSchema,
  remedies: z.array(PermissionRemedySchema).max(16),
  session: DesktopSessionStateSchema,
  graphicalSessionId: z.string().min(1).max(128),
  seat: PhysicalInputSeatLeaseSchema.nullable(),
  ownerInputVersion: MacOwnerInputVersionSchema,
  videoProfile: MacVideoProfileSchema,
  /** The media pipe's codecs; absent from a driver that streams no video. */
  media: DriverMediaSchema.optional(),
});
export type DriverHelloResult = z.infer<typeof DriverHelloResultSchema>;

/**
 * Whether a driver's media pipe streams live task-window video the Runner's relay
 * can carry: an H.264 codec AND task-window capture enabled in the driver's
 * capabilities. A JPEG-only pipe has pictures but no decodable stream, and a
 * Wayland portal pipe with `ownerViews` but no task-window capture (`capture.video: false`
 * or no `"window"` scope) streams owner views only, never task-window video.
 */
export function driverStreamsWindowVideo(
  hello: Pick<DriverHelloResult, "media"> & {
    readonly capabilities?: Pick<DriverCapabilities, "capture"> | undefined;
  },
): boolean {
  if (hello.media?.codecs.includes("h264") !== true) return false;
  if (!hello.capabilities) return true;
  return hello.capabilities.capture.video && hello.capabilities.capture.scopes.includes("window");
}

/**
 * Whether a driver's media pipe streams owner-selected views (such as a Wayland
 * portal ScreenCast stream) even when per-task window capture is unavailable.
 */
export function driverStreamsOwnerViews(
  hello: Pick<DriverHelloResult, "media"> & {
    readonly capabilities?: Pick<DriverCapabilities, "ownerViews"> | undefined;
  },
): boolean {
  if (hello.media?.codecs.includes("h264") !== true) return false;
  return hello.capabilities?.ownerViews === true;
}

export const DriverPermissionsResultSchema = z.strictObject({
  capabilities: DriverCapabilitiesSchema,
  remedies: z.array(PermissionRemedySchema).max(16),
  session: DesktopSessionStateSchema,
});
export type DriverPermissionsResult = z.infer<typeof DriverPermissionsResultSchema>;

const sessionIdShape = { sessionId: ComputerUseSessionIdSchema } as const;

export const DriverSeatAcquireParamsSchema = z.strictObject({
  ...sessionIdShape,
  runId: RunIdSchema.nullable(),
  consent: z.strictObject({
    scope: PhysicalInputSeatConsentScopeSchema,
    appKey: z.string().min(1).max(1_100).optional(),
    windowId: WindowIdSchema.optional(),
  }),
  ttlMs: z.number().int().positive().max(physicalInputSeatMaxLeaseMs),
});

export const driverParams = {
  hello: DriverHelloParamsSchema,
  "helper.exit": z.strictObject({}),
  "permissions.get": z.strictObject({}),
  "permissions.request": z.strictObject({ remedy: PermissionRemedyCodeSchema }),
  "apps.installed": ComputerUseInstalledAppsParamsSchema,
  "app.resolve": ComputerUseResolveAppParamsSchema,
  "session.open": z.strictObject({
    ...sessionIdShape,
    runId: RunIdSchema.optional(),
    threadTitle: z.string().max(240).nullable(),
  }),
  "session.close": z.strictObject(sessionIdShape),
  "session.windows": z.strictObject({ ...sessionIdShape, app: DriverSessionAppSchema }),
  "session.bind": z.strictObject({
    ...sessionIdShape,
    app: DriverSessionAppSchema,
    windowId: WindowIdSchema.nullable(),
    /**
     * Bind only a window the app already has: never launch it. Read-only window
     * discovery (`session.bindExisting` on the bridge) always sends `true`; absent
     * reads as `false` (`#[serde(default)] no_launch`), so every existing frame is
     * unchanged.
     */
    noLaunch: z.boolean().optional(),
  }),
  "session.observe": z.strictObject({
    ...sessionIdShape,
    app: DriverSessionAppSchema,
    window: ComputerUseWindowRefSchema,
    includeScreenshot: z.boolean(),
  }),
  "session.act": z.strictObject({
    ...sessionIdShape,
    app: DriverSessionAppSchema,
    window: ComputerUseWindowRefSchema,
    snapshot: ComputerUseSnapshotSchema.nullable(),
    actions: ComputerUseActionsSchema,
    /** The held seat this input rides on; required by a driver that needs one. */
    seatLeaseId: z.uuid().optional(),
  }),
  "window.resolve": z.union([
    z.strictObject({ windowId: WindowIdSchema }),
    z.strictObject({ app: DriverAppIdentitySchema }),
  ]),
  "view.windows": z.strictObject({ app: DriverAppIdentitySchema }),
  "display.resolve": z.strictObject({
    source: DisplayProducerSourceSchema,
    ownerInputVersion: MacOwnerInputVersionSchema,
    expectedWindowId: WindowIdSchema.optional(),
  }),
  "display.start": z.strictObject({
    streamId: DisplayStreamIdSchema,
    target: NativeWindowTargetSchema,
    sources: DisplayDemandSchema,
    maxLongSide: DisplayMaxLongSideSchema,
    maxFps: z.number().int().min(1).max(60),
    maxBitrate: z.number().int().min(150_000).max(20_000_000).nullable().optional(),
  }),
  "display.demand": z.strictObject({
    streamId: DisplayStreamIdSchema,
    revision: z.number().int().nonnegative(),
    sources: DisplayDemandSchema,
    maxBitrate: z.number().int().min(150_000).max(20_000_000).nullable().optional(),
    warm: MacDisplayWarmSchema.optional(),
    maxLongSide: DisplayMaxLongSideSchema.optional(),
  }),
  "display.refresh": macWindowVideoParams["display.refresh"],
  "display.stop": macWindowVideoParams["display.stop"],
  "display.attach": macWindowVideoParams["display.attach"],
  "display.input": macWindowVideoParams["display.input"],
  "display.input-reset": macWindowVideoParams["display.input-reset"],
  "seat.state": z.strictObject({}),
  "seat.acquire": DriverSeatAcquireParamsSchema,
  "seat.release": z.strictObject({ leaseId: z.uuid() }),
} satisfies Readonly<Record<DriverMethod, z.ZodType>>;

export const driverResults = {
  hello: DriverHelloResultSchema,
  "helper.exit": z.strictObject({ exiting: z.boolean() }),
  "permissions.get": DriverPermissionsResultSchema,
  "permissions.request": DriverPermissionsResultSchema,
  "apps.installed": z.strictObject({
    apps: z.array(DriverInstalledAppSchema).max(computerUseMaxInstalledApps),
    total: z.number().int().nonnegative(),
  }),
  "app.resolve": z.strictObject({ app: DriverResolvedAppSchema }),
  "session.open": z.strictObject(sessionIdShape),
  "session.close": z.strictObject({}),
  "session.windows": ComputerUseWindowsResultSchema,
  "session.bind": ComputerUseBindResultSchema,
  "session.observe": z.strictObject({ observation: DriverObservationSchema }),
  "session.act": ComputerUseActResultSchema,
  "window.resolve": z.strictObject({
    windowId: WindowIdSchema.nullable(),
    app: DriverAppIdentitySchema.nullable(),
    title: z.string().max(1_024).nullable(),
    unavailableReason: z.string().max(1_000).nullable(),
  }),
  "view.windows": ComputerUseViewWindowsResultSchema,
  "display.resolve": z.strictObject({ target: NativeWindowTargetSchema, windowId: WindowIdSchema }),
  "display.start": macWindowVideoResults["display.start"],
  "display.demand": macWindowVideoResults["display.demand"],
  "display.refresh": macWindowVideoResults["display.refresh"],
  "display.stop": macWindowVideoResults["display.stop"],
  "display.attach": macWindowVideoResults["display.attach"],
  "display.input": macWindowVideoResults["display.input"],
  "display.input-reset": macWindowVideoResults["display.input-reset"],
  "seat.state": z.strictObject({ seat: PhysicalInputSeatLeaseSchema }),
  "seat.acquire": z.strictObject({ seat: PhysicalInputSeatLeaseSchema }),
  "seat.release": z.strictObject({ seat: PhysicalInputSeatLeaseSchema }),
} satisfies Readonly<Record<DriverMethod, z.ZodType>>;

const DriverRequestIdSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DriverTimeoutMsSchema = z.number().int().positive().max(computerUseMaxTimeoutMs);

/** One request, discriminated by its method so each carries its own params. */
export const DriverRequestSchema = z.discriminatedUnion(
  "method",
  DriverMethodSchema.options.map((method) =>
    z.strictObject({
      id: DriverRequestIdSchema,
      timeoutMs: DriverTimeoutMsSchema.optional(),
      method: z.literal(method),
      params: driverParams[method],
    }),
  ) as unknown as [
    z.ZodObject<{
      id: typeof DriverRequestIdSchema;
      timeoutMs: z.ZodOptional<typeof DriverTimeoutMsSchema>;
      method: z.ZodLiteral<DriverMethod>;
      params: z.ZodType;
    }>,
  ],
);
export interface DriverRequest<Method extends DriverMethod = DriverMethod> {
  readonly id: number;
  readonly timeoutMs?: number;
  readonly method: Method;
  readonly params: z.input<(typeof driverParams)[Method]>;
}

export const DriverResponseSchema = z.strictObject({ id: DriverRequestIdSchema, result: z.json() });
export type DriverResponse = z.infer<typeof DriverResponseSchema>;

/**
 * Error codes a v12 driver may return on its local control socket.
 *
 * `seat-busy` is driver-internal (another task holds the shared Physical Input
 * Seat); `driverErrorCode` folds it to `"busy"` before it leaves Desktop so
 * Hosts and older clients only ever see `ComputerUseErrorCode`.
 */
export const DriverErrorCodeSchema = z.union([ComputerUseErrorCodeSchema, z.literal("seat-busy")]);
export type DriverErrorCode = z.infer<typeof DriverErrorCodeSchema>;

export const DriverErrorSchema = z.strictObject({
  id: DriverRequestIdSchema,
  error: z.strictObject({
    code: DriverErrorCodeSchema,
    message: z.string().min(1).max(1_000),
    /** The structured reason a `permission-required` refusal names. */
    remedy: PermissionRemedySchema.optional(),
  }),
});
export type DriverError = z.infer<typeof DriverErrorSchema>;

export const DriverEventSchema = z.discriminatedUnion("event", [
  z.strictObject({ event: z.literal("display.state"), params: MacWindowVideoStateSchema }),
  z.strictObject({
    event: z.literal("display.source-ended"),
    params: MacWindowVideoSourceEventSchema,
  }),
  z.strictObject({
    event: z.literal("display.source-changed"),
    params: MacWindowVideoSourceEventSchema,
  }),
  z.strictObject({ event: z.literal("display.owner-input"), params: MacOwnerInputEventSchema }),
  z.strictObject({
    event: z.literal("session.stopped"),
    params: z.strictObject({
      /** `idle`: the driver expired a session nobody used, which the Host retires like any stop. */
      reason: z.enum(["user", "app-quit", "seat-lost", "idle"]),
      sessionId: ComputerUseSessionIdSchema,
    }),
  }),
  z.strictObject({
    event: z.literal("desktop.session"),
    params: z.strictObject({ session: DesktopSessionStateSchema }),
  }),
  z.strictObject({
    event: z.literal("permissions.changed"),
    params: z.strictObject({ remedies: z.array(PermissionRemedySchema).max(16) }),
  }),
  z.strictObject({
    event: z.literal("seat.changed"),
    params: z.strictObject({ seat: PhysicalInputSeatLeaseSchema }),
  }),
]);
export type DriverEvent = z.infer<typeof DriverEventSchema>;

/** Everything either end of a v12 socket may read. */
export const DriverEnvelopeSchema = z.union([
  DriverRequestSchema,
  DriverErrorSchema,
  DriverResponseSchema,
  DriverEventSchema,
]);

/** Whether a driver's hello speaks this package's protocol and nothing narrower. */
export function driverSpeaksThisProtocol(hello: {
  readonly protocolVersion: number;
  readonly minProtocolVersion: number;
}): boolean {
  return (
    hello.minProtocolVersion <= computerUseDriverProtocolVersion &&
    hello.protocolVersion >= computerUseDriverProtocolVersion
  );
}

/** The refusal code for a v12 error, never wider than the protocol's own codes. */
export function driverErrorCode(error: DriverError["error"]): ComputerUseErrorCode {
  return error.code === "seat-busy" ? "busy" : error.code;
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

/**
 * One frame exactly as either end writes it: a 4-byte big-endian length, then
 * that many bytes of UTF-8 JSON. Key order is the object's own, which is what
 * the canonical fixtures pin.
 */
export function encodeDriverFrame(value: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(value));
  if (body.byteLength > computerUseDriverMaxFrameBytes)
    throw new RangeError(`Computer use frame exceeds ${computerUseDriverMaxFrameBytes} bytes`);
  const frame = new Uint8Array(computerUseDriverFrameHeaderBytes + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, false);
  frame.set(body, computerUseDriverFrameHeaderBytes);
  return frame;
}

/** Reads exactly one frame; anything left over or missing is refused. */
export function decodeDriverFrame(frame: Uint8Array): unknown {
  if (frame.byteLength < computerUseDriverFrameHeaderBytes)
    throw new RangeError("A computer use frame needs its 4-byte length");
  const length = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, false);
  if (length > computerUseDriverMaxFrameBytes)
    throw new RangeError(`Computer use frame exceeds ${computerUseDriverMaxFrameBytes} bytes`);
  if (frame.byteLength !== computerUseDriverFrameHeaderBytes + length)
    throw new RangeError("A computer use frame's length does not match its body");
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      frame.subarray(computerUseDriverFrameHeaderBytes),
    ),
  ) as unknown;
}

// ---------------------------------------------------------------------------
// v11 adapter
// ---------------------------------------------------------------------------

/**
 * A protocol-11 Mac hello stated as a v12 hello, so everything above Desktop
 * reads one description whichever helper answered. Nothing is sent to the Mac
 * helper differently: this is a reading of what it already said.
 */
export function driverHelloFromLegacyHello(hello: {
  readonly protocolVersion: number;
  readonly minProtocolVersion: number;
  readonly helperVersion: string;
  readonly permissions: ComputerUsePermissions;
  readonly loginText?: unknown;
  readonly lockedUseVersion?: 1 | undefined;
  readonly ownerInputVersion?: 2 | undefined;
  readonly ownerViewVersion?: number | undefined;
  readonly videoProfile?: 1 | undefined;
}): DriverHelloResult {
  return {
    protocolVersion: hello.protocolVersion,
    minProtocolVersion: hello.minProtocolVersion,
    helperVersion: hello.helperVersion,
    capabilities: macLegacyDriverCapabilities(hello),
    remedies: permissionRemediesFromLegacy(hello.permissions),
    session: "unknown",
    graphicalSessionId: "macos-console",
    seat: null,
    ...(hello.ownerInputVersion === 2 ? { ownerInputVersion: 2 as const } : {}),
    ...(hello.videoProfile === 1 ? { videoProfile: 1 as const } : {}),
  };
}

/** A v12 observation as a protocol-11 reader takes it, for a Mac identity only. */
export function legacyObservationFromDriver(
  observation: DriverObservation,
): z.infer<typeof ComputerUseObservationSchema> | null {
  const app = legacyAppIdentityFromDriver(observation.app);
  if (app === null) return null;
  const { transform: _transform, app: _app, ...rest } = observation;
  return { ...rest, app };
}

// ---------------------------------------------------------------------------
// Bridge (Runner ↔ Desktop)
// ---------------------------------------------------------------------------

/**
 * A Runner's opt-in to hear its desktop's driver on `permissions.get`. Without
 * it the answer is byte for byte what a strict older Runner reads.
 */
export const computerUseBridgeDriverHeader = "x-opensteer-computer-use-driver";

/** A Windows or Linux driver's capabilities, as the summary a status entry carries. */
export function desktopCapabilitySummary(
  capabilities: DriverCapabilities,
): DesktopCapabilitySummary {
  return {
    tree: capabilities.accessibilityTree,
    screenshots: capabilities.capture.scopes.includes("window"),
    video: capabilities.capture.video,
    ownerViews: capabilities.ownerViews,
  };
}

/** The driver behind a desktop's bridge, as a Runner reads it. */
export const ComputerUseBridgeDriverSchema = z.strictObject({
  protocolVersion: z.number().int().positive().max(1_000),
  capabilities: DriverCapabilitiesSchema,
  remedies: z.array(PermissionRemedySchema).max(16),
  session: DesktopSessionStateSchema,
  seat: PhysicalInputSeatLeaseSchema.nullable(),
});
export type ComputerUseBridgeDriver = z.infer<typeof ComputerUseBridgeDriverSchema>;

/** `permissions.get` on the bridge, with the driver for a Runner that opted in. */
export const ComputerUseBridgePermissionsResultSchema = z.strictObject({
  ...ComputerUsePermissionsResultSchema.shape,
  driver: ComputerUseBridgeDriverSchema.optional(),
});
