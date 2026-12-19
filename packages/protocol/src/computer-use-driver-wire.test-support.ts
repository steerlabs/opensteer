/**
 * The canonical Driver Protocol v12 frames: one request and one result for
 * every method, every event, an error, and the framing and media facts the
 * native drivers must match byte for byte.
 *
 * `packages/protocol/fixtures/computer-use-v12-wire.json` is generated from
 * this file and checked against it by `computer-use-helper-wire.test.ts`; the
 * Rust `computer-use-rs` driver reads the same file in its own tests, so a
 * shape change on either end fails exactly one side. Regenerate it with:
 *
 *   OPENSTEER_WRITE_V12_WIRE_FIXTURE=1 pnpm exec vitest run packages/protocol/src/computer-use-helper-wire.test.ts
 */
import {
  computerUseDriverFrameHeaderBytes,
  computerUseDriverLegacyProtocolVersion,
  computerUseDriverMaxFrameBytes,
  computerUseDriverMediaWireVersion,
  computerUseDriverProtocolVersion,
  encodeDriverFrame,
  noAppleCapabilities,
  type DriverCapabilities,
  type DriverMethod,
} from "./computer-use-driver.js";

const session = "cus_00000000-0000-4000-8000-000000000001";
const run = "run_00000000-0000-4000-8000-000000000002";
const window = "win_00000000-0000-4000-8000-000000000003";
const stream = "dsp_00000000-0000-4000-8000-000000000004";
const binding = "00000000-0000-4000-8000-000000000005";
const lease = "00000000-0000-4000-8000-000000000006";
const attachment = "00000000-0000-4000-8000-000000000007";
const view = "cvw_00000000-0000-4000-8000-000000000008";
const capturedAt = "2026-12-14T09:00:00.000Z";
const grantedAt = "2026-12-14T09:00:00.000Z";
const expiresAt = "2026-12-14T09:10:00.000Z";

export const v12WireIdentities = {
  macos: { platform: "macos", bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
  windowsDesktop: {
    platform: "windows",
    kind: "desktop",
    appUserModelId: null,
    packageFamily: null,
    executableIdentity: "c:\\program files\\notepad++\\notepad++.exe",
    publisherIdentity: "CN=Notepad++, O=Notepad++, C=FR",
    displayName: "Notepad++",
  },
  windowsPackaged: {
    platform: "windows",
    kind: "packaged",
    appUserModelId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
    packageFamily: "Microsoft.WindowsCalculator_8wekyb3d8bbwe",
    executableIdentity: "CalculatorApp.exe",
    publisherIdentity: "CN=Microsoft Corporation, O=Microsoft Corporation, C=US",
    displayName: "Calculator",
  },
  linux: {
    platform: "linux",
    desktopId: "org.gnome.TextEditor.desktop",
    packageIdentity: "flatpak:org.gnome.TextEditor",
    executableIdentity: "/app/bin/gnome-text-editor",
    displayName: "Text Editor",
  },
} as const;

export const v12WireCapabilities = {
  windows: {
    backend: "windows",
    capture: { scopes: ["window", "display"], occludedWindows: true, video: true, consent: "none" },
    input: {
      scope: "shared-desktop",
      backgroundControl: false,
      sharedDesktopInput: true,
      elevatedTargets: false,
    },
    accessibilityTree: true,
    apps: { installed: true, launch: true },
    ownerInput: true,
    ownerViews: true,
    apple: { ...noAppleCapabilities },
  },
  linuxWayland: {
    backend: "linux-wayland",
    capture: {
      scopes: ["window", "display"],
      occludedWindows: false,
      video: true,
      consent: "per-session",
    },
    input: {
      scope: "shared-desktop",
      backgroundControl: false,
      sharedDesktopInput: true,
      elevatedTargets: false,
    },
    accessibilityTree: true,
    apps: { installed: true, launch: true },
    ownerInput: false,
    ownerViews: true,
    apple: { ...noAppleCapabilities },
  },
  linuxX11ViewOnly: {
    backend: "linux-x11",
    capture: {
      scopes: ["window", "display"],
      occludedWindows: false,
      video: true,
      consent: "none",
    },
    input: {
      scope: "none",
      backgroundControl: false,
      sharedDesktopInput: false,
      elevatedTargets: false,
    },
    accessibilityTree: false,
    apps: { installed: true, launch: true },
    ownerInput: false,
    ownerViews: true,
    apple: { ...noAppleCapabilities },
  },
} as const satisfies Readonly<Record<string, DriverCapabilities>>;

const sessionApp = { access: "read-write", identity: v12WireIdentities.windowsDesktop } as const;
const frame = { x: 120, y: 80, width: 960, height: 640 } as const;
const windowInfo = {
  windowId: window,
  title: "new 1 - Notepad++",
  minimized: false,
  onScreen: true,
  focused: true,
  main: true,
  ref: "w1",
  modal: false,
  current: true,
  frame,
} as const;
const heldSeat = {
  leaseId: lease,
  graphicalSessionId: "windows:1",
  state: "held",
  holder: { sessionId: session, runId: run },
  consent: {
    scope: "app",
    appKey: "windows:desktop:c:\\program files\\notepad++\\notepad++.exe",
    grantedAt,
    expiresAt,
  },
  since: grantedAt,
} as const;
const freeSeat = {
  leaseId: null,
  graphicalSessionId: "windows:1",
  state: "free",
  holder: null,
  consent: null,
  since: expiresAt,
  reason: "released",
} as const;
const elevatedRemedy = {
  code: "windows-elevated-target",
  blocks: ["input"],
  detail: "This app runs as administrator, so Opensteer can see it but cannot operate it.",
  requestable: false,
} as const;
const portalRemedy = {
  code: "linux-portal-remote-desktop",
  blocks: ["input"],
  detail: "Allow remote control in the desktop's sharing prompt to let Opensteer operate apps.",
  requestable: true,
} as const;
const nativeWindow = { kind: "native-window", platform: "windows", bindingId: binding } as const;
const taskSource = {
  kind: "task-session",
  sessionId: session,
  appKey: "windows:desktop:notepad++",
};
const ownerSource = { kind: "owner-view", viewId: view, generation: 1 } as const;

/** One canonical params value for every v12 method, keyed by method. */
export const v12WireParams = {
  hello: {
    protocolVersion: computerUseDriverProtocolVersion,
    minProtocolVersion: computerUseDriverProtocolVersion,
    clientVersion: "0.1.219",
    ownerInputVersion: 2,
    videoProfile: 1,
  },
  "helper.exit": {},
  "permissions.get": {},
  "permissions.request": { remedy: "linux-portal-remote-desktop" },
  "apps.installed": { query: "note", limit: 50, offset: 0, icons: false },
  "app.resolve": { app: "Notepad++" },
  "session.open": { sessionId: session, runId: run, threadTitle: "Tidy the notes" },
  "session.close": { sessionId: session },
  "session.windows": { sessionId: session, app: sessionApp },
  "session.bind": { sessionId: session, app: sessionApp, windowId: window },
  "session.observe": {
    sessionId: session,
    app: sessionApp,
    window: "w1",
    includeScreenshot: false,
  },
  "session.act": {
    sessionId: session,
    app: sessionApp,
    window: "w1",
    snapshot: "s1",
    actions: [
      { button: "left", count: 1, target: { index: 3 }, type: "click" },
      { target: { index: 4 }, text: "Venue shortlist", type: "type" },
      { keys: "ctrl+s", type: "key" },
    ],
    seatLeaseId: lease,
  },
  "window.resolve": { app: v12WireIdentities.linux },
  "view.windows": { app: v12WireIdentities.windowsPackaged },
  "display.resolve": { source: taskSource, ownerInputVersion: 2 },
  "display.start": {
    streamId: stream,
    target: nativeWindow,
    sources: [taskSource],
    maxLongSide: 1280,
    maxFps: 30,
    maxBitrate: 2_500_000,
  },
  "display.demand": { streamId: stream, revision: 2, sources: [taskSource] },
  "display.refresh": { streamId: stream },
  "display.stop": { streamId: stream },
  "display.attach": { token: attachment },
  "display.input": {
    streamId: stream,
    source: ownerSource,
    geometry: 1,
    sequence: 7,
    events: [{ kind: "pointer", phase: "down", x: 0.5, y: 0.25, t: 12 }],
  },
  "display.input-reset": { streamId: stream, source: ownerSource },
  "seat.state": {},
  "seat.acquire": {
    sessionId: session,
    runId: run,
    consent: {
      scope: "app",
      appKey: "windows:desktop:c:\\program files\\notepad++\\notepad++.exe",
    },
    ttlMs: 600_000,
  },
  "seat.release": { leaseId: lease },
} as const satisfies Readonly<Record<DriverMethod, unknown>>;

/** One canonical result for every v12 method, keyed by method. */
export const v12WireResults = {
  hello: {
    protocolVersion: computerUseDriverProtocolVersion,
    minProtocolVersion: computerUseDriverProtocolVersion,
    helperVersion: "0.1.0",
    capabilities: v12WireCapabilities.windows,
    remedies: [elevatedRemedy],
    session: "interactive",
    graphicalSessionId: "windows:1",
    seat: freeSeat,
    ownerInputVersion: 2,
    videoProfile: 1,
  },
  "helper.exit": { exiting: true },
  "permissions.get": {
    capabilities: v12WireCapabilities.linuxWayland,
    remedies: [portalRemedy],
    session: "interactive",
  },
  "permissions.request": {
    capabilities: v12WireCapabilities.linuxWayland,
    remedies: [],
    session: "interactive",
  },
  "apps.installed": {
    apps: [
      { identity: v12WireIdentities.windowsDesktop, running: true },
      { identity: v12WireIdentities.windowsPackaged, running: false },
    ],
    total: 2,
  },
  "app.resolve": {
    app: {
      allowed: true,
      identity: v12WireIdentities.windowsDesktop,
      path: "C:\\Program Files\\Notepad++\\notepad++.exe",
      reason: null,
      risk: "standard",
      running: true,
    },
  },
  "session.open": { sessionId: session },
  "session.close": {},
  "session.windows": { windows: [windowInfo] },
  "session.bind": { window: windowInfo },
  "session.observe": {
    observation: {
      app: v12WireIdentities.windowsDesktop,
      capturedAt,
      elementCount: 2,
      focusChanged: false,
      geometry: { width: 960, height: 640 },
      snapshot: "s1",
      windows: [windowInfo],
      blockedBy: [],
      alone: true,
      screenshot: null,
      tree: '[0] window "new 1 - Notepad++" (0,0 960×640)\n[1] document "" (0,40 960×600) focused',
      truncated: false,
      window: { ref: "w1", windowId: window, frame, scale: 1, title: "new 1 - Notepad++" },
      transform: {
        coordinateSpace: "pixels",
        origin: { x: 120, y: 80 },
        scale: 1.25,
        screenshot: { width: 960, height: 640 },
        osScale: 1.25,
        displayId: "\\\\.\\DISPLAY1",
      },
    },
  },
  "session.act": {
    error: null,
    performed: [
      'Clicked "Text area"',
      'Typed "Venue shortlist" into "Text area"',
      "Pressed Ctrl+S",
    ],
  },
  "window.resolve": {
    windowId: window,
    app: v12WireIdentities.linux,
    title: "Untitled Document 1",
    unavailableReason: null,
  },
  "view.windows": { windows: [{ windowId: window, title: "Calculator", minimized: false }] },
  "display.resolve": { target: nativeWindow, windowId: window },
  "display.start": { attachmentToken: attachment },
  "display.demand": {},
  "display.refresh": {},
  "display.stop": {},
  "display.attach": {},
  "display.input": { sequence: 7, outcome: "dispatched" },
  "display.input-reset": {},
  "seat.state": { seat: freeSeat },
  "seat.acquire": { seat: heldSeat },
  "seat.release": { seat: freeSeat },
} as const satisfies Readonly<Record<DriverMethod, unknown>>;

export const v12WireEvents = {
  "display.state": {
    event: "display.state",
    params: { streamId: stream, state: "live", generation: 1, width: 1280, height: 852 },
  },
  "display.source-ended": {
    event: "display.source-ended",
    params: { streamId: stream, source: taskSource, reason: "session-ended" },
  },
  "display.source-changed": {
    event: "display.source-changed",
    params: { streamId: stream, source: taskSource, reason: "owner-ended" },
  },
  "display.owner-input": {
    event: "display.owner-input",
    params: {
      streamId: stream,
      source: ownerSource,
      message: { type: "display.input.result", sequence: 7, outcome: "dispatched" },
    },
  },
  "session.stopped": {
    event: "session.stopped",
    params: { reason: "seat-lost", sessionId: session },
  },
  "desktop.session": { event: "desktop.session", params: { session: "secure-desktop" } },
  "permissions.changed": { event: "permissions.changed", params: { remedies: [portalRemedy] } },
  "seat.changed": {
    event: "seat.changed",
    params: {
      seat: {
        leaseId: null,
        graphicalSessionId: "windows:1",
        state: "yielded",
        holder: null,
        consent: null,
        since: expiresAt,
        reason: "person-input",
      },
    },
  },
} as const;

export const v12WireError = {
  id: 9,
  error: {
    code: "permission-required",
    message: "This app runs as administrator, so Opensteer can see it but cannot operate it.",
    remedy: elevatedRemedy,
  },
} as const;

export interface V12WireFrame {
  readonly name: string;
  readonly kind: "request" | "response" | "event" | "error";
  readonly method?: string;
  readonly json: unknown;
  /** The whole frame, length prefix included, as lowercase hex. */
  readonly hex: string;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Every canonical frame, in a stable order. */
export function v12WireFrames(): V12WireFrame[] {
  const frames: V12WireFrame[] = [];
  const methods = Object.keys(v12WireParams) as DriverMethod[];
  methods.forEach((method, index) => {
    const request = {
      id: index + 1,
      ...(method === "session.act" ? { timeoutMs: 30_000 } : {}),
      method,
      params: v12WireParams[method],
    };
    frames.push({
      name: `request ${method}`,
      kind: "request",
      method,
      json: request,
      hex: hex(encodeDriverFrame(request)),
    });
    const response = { id: index + 1, result: v12WireResults[method] };
    frames.push({
      name: `response ${method}`,
      kind: "response",
      method,
      json: response,
      hex: hex(encodeDriverFrame(response)),
    });
  });
  for (const [name, event] of Object.entries(v12WireEvents))
    frames.push({
      name: `event ${name}`,
      kind: "event",
      json: event,
      hex: hex(encodeDriverFrame(event)),
    });
  frames.push({
    name: "error permission-required",
    kind: "error",
    json: v12WireError,
    hex: hex(encodeDriverFrame(v12WireError)),
  });
  return frames;
}

/** The whole fixture file, exactly as it is written. */
export function computerUseV12WireFixture() {
  return {
    note: "Canonical Driver Protocol v12 frames. Generated by packages/protocol/src/computer-use-driver-wire.test-support.ts; native drivers must not rewrite this file. Key order is canonical: a driver that serializes the same values in the same field order reproduces `hex` exactly.",
    protocolVersion: computerUseDriverProtocolVersion,
    legacyProtocolVersion: computerUseDriverLegacyProtocolVersion,
    framing: {
      lengthPrefixBytes: computerUseDriverFrameHeaderBytes,
      byteOrder: "big-endian",
      maxFrameBytes: computerUseDriverMaxFrameBytes,
      body: "UTF-8 JSON, one envelope per frame",
    },
    media: {
      wireVersion: computerUseDriverMediaWireVersion,
      frameHeaderBytes: 40,
      note: "Binary H.264/JPEG records of @opensteer/media/wire, unchanged from protocol 11.",
    },
    transports: {
      macos: "Unix socket of the signed Swift helper, its own protocol, adapted to v12 by Desktop",
      windows: "\\\\.\\pipe\\opensteer-computer-use-<hash>, per-user, protocol 12",
      linux: "$XDG_RUNTIME_DIR/opensteer/computer-use.sock, protocol 12",
    },
    frames: v12WireFrames(),
  };
}
