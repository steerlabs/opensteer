import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computerAppIdentityKey,
  desktopAppKey,
  desktopAppKeyFromStorageKey,
  desktopAppStorageKey,
  parseDesktopAppKey,
  parseStoredDesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import {
  DriverCapabilitiesSchema,
  DriverEnvelopeSchema,
  DriverErrorSchema,
  DriverEventSchema,
  DriverMethodSchema,
  DriverRequestSchema,
  PhysicalInputSeatLeaseSchema,
  computerUseDriverProtocolVersion,
  decodeDriverFrame,
  desktopSessionStateToMac,
  driverHelloFromLegacyHello,
  driverParams,
  driverRequiresInputSeat,
  driverResults,
  encodeDriverFrame,
  geometryDesktopPointToScreenshot,
  geometryScreenshotPointToDesktop,
  legacyPermissionRemedyCode,
  legacyPermissionsFromRemedies,
  macLegacyDriverCapabilities,
  permissionRemedyLegacyRemedy,
  type DriverGeometry,
} from "./computer-use-driver.js";
import {
  computerUseV12WireFixture,
  v12WireCapabilities,
  v12WireEvents,
  v12WireIdentities,
  v12WireParams,
  v12WireResults,
} from "./computer-use-driver-wire.test-support.js";
import { NativeWindowTargetSchema } from "./display-stream.js";
import {
  ComputerUseHelloResultSchema,
  ComputerUseHelperErrorSchema,
  ComputerUseHelperEventSchema,
  ComputerUseHelperMethodSchema,
  ComputerUseHelperRequestSchema,
  computerUseHelperProtocolVersion,
  computerUseHelperResults,
} from "./computer-use.js";

/**
 * The helper's side of the wire, as the helper itself encodes it.
 *
 * `helper-wire.json` is written by the Swift package's own test from its real
 * result types, so this test is the two ends of the socket agreeing: the Swift
 * side that the file is what it sends, this side that every entry is what the
 * schemas accept. A shape change on either end fails exactly one of the two.
 */
const fixturePath = path.resolve(
  import.meta.dirname,
  "../../../apps/desktop/native/computer-use/Tests/Fixtures/helper-wire.json",
);
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  readonly error: unknown;
  readonly events: Readonly<Record<string, unknown>>;
  readonly requests: Readonly<Record<string, unknown>>;
  readonly results: Readonly<Record<string, unknown>>;
};

const regenerateHint =
  "For an intentional helper wire contract change, regenerate helper-wire.json with: " +
  "(cd apps/desktop && OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --package-path native/computer-use --filter HelperWireFixtureTests)";

describe("helper wire fixture", () => {
  it("covers every method the helper answers", () => {
    const methods = ComputerUseHelperMethodSchema.options;
    expect(Object.keys(fixture.results).sort(), regenerateHint).toEqual([...methods].sort());
  });

  it.each(Object.entries(fixture.results))("%s result matches its schema", (method, result) => {
    const schema = computerUseHelperResults[method as keyof typeof computerUseHelperResults];
    const parsed = schema.safeParse(result);
    expect(parsed.error?.issues ?? [], `${method} (${regenerateHint})`).toEqual([]);
  });

  it("speaks the protocol version this package declares", () => {
    const hello = ComputerUseHelloResultSchema.parse(fixture.results.hello);
    expect(hello.protocolVersion, regenerateHint).toBe(computerUseHelperProtocolVersion);
    expect(hello.minProtocolVersion, regenerateHint).toBe(11);
    expect(hello.routes?.windowGroups, regenerateHint).toBe(true);
  });

  it("parses every request the helper reads, each under its own method", () => {
    expect(Object.keys(fixture.requests).sort()).toEqual([
      "data.invoke",
      "data.request",
      "display.attach",
      "display.demand",
      "display.input",
      "display.input-reset",
      "display.refresh",
      "display.resolve",
      "display.start",
      "display.stop",
      "imessage.poll",
      "imessage.send",
      "permissions.request",
      "session.act",
      "session.bind",
      "session.bindExisting",
      "session.observe",
      "session.open",
      "session.windows",
      "session.windowsExisting",
      "view.open",
      "view.windows",
      "window.resolve",
    ]);
    for (const [method, request] of Object.entries(fixture.requests)) {
      const parsed = ComputerUseHelperRequestSchema.safeParse(request);
      expect(parsed.error?.issues ?? []).toEqual([]);
      expect(parsed.data?.method).toBe(method);
    }
    const act = ComputerUseHelperRequestSchema.parse(fixture.requests["session.act"]);
    if (act.method !== "session.act") throw new Error("expected session.act");
    expect(act.timeoutMs).toEqual(expect.any(Number));
    expect(act.params.app.access).toBe("read-write");
    expect(act.params.actions[0]).toMatchObject({ target: { index: 4 }, type: "type" });
  });

  it("covers every event, and each matches the event schema", () => {
    expect(Object.keys(fixture.events).sort()).toEqual([
      "display.owner-input",
      "display.source-changed",
      "display.source-ended",
      "display.state",
      "session.stopped",
    ]);
    // The fixture keeps each event's params under its name; the envelope on
    // the wire is `{event, params}`.
    for (const [event, params] of Object.entries(fixture.events)) {
      const parsed = ComputerUseHelperEventSchema.safeParse({ event, params });
      expect(parsed.error?.issues ?? []).toEqual([]);
    }
  });

  it("uses the error envelope", () => {
    const parsed = ComputerUseHelperErrorSchema.safeParse(fixture.error);
    expect(parsed.error?.issues ?? []).toEqual([]);
  });
});

/**
 * Driver Protocol v12, the Windows and Linux drivers' wire. The canonical
 * frames live in `packages/protocol/fixtures/computer-use-v12-wire.json`,
 * generated from `computer-use-driver-wire.test-support.ts`; the Rust driver
 * reproduces every frame's bytes from its own types against the same file.
 */
const v12FixturePath = path.resolve(import.meta.dirname, "../fixtures/computer-use-v12-wire.json");
const v12Regenerate = "OPENSTEER_WRITE_V12_WIRE_FIXTURE";

describe("driver protocol v12 wire", () => {
  it("keeps the canonical fixture file byte-for-byte", () => {
    const expected = `${JSON.stringify(computerUseV12WireFixture(), null, 2)}\n`;
    if (process.env[v12Regenerate] === "1") writeFileSync(v12FixturePath, expected);
    expect(
      readFileSync(v12FixturePath, "utf8"),
      `Regenerate with ${v12Regenerate}=1 pnpm exec vitest run packages/protocol/src/computer-use-helper-wire.test.ts`,
    ).toBe(expected);
  });

  it("states one params and one result sample for every method", () => {
    expect(Object.keys(v12WireParams).sort()).toEqual([...DriverMethodSchema.options].sort());
    expect(Object.keys(v12WireResults).sort()).toEqual([...DriverMethodSchema.options].sort());
  });

  it.each(DriverMethodSchema.options)("%s params and result parse to themselves", (method) => {
    expect(driverParams[method].parse(v12WireParams[method])).toEqual(v12WireParams[method]);
    expect(driverResults[method].parse(v12WireResults[method])).toEqual(v12WireResults[method]);
  });

  it("parses every frame of the fixture under the envelope and round-trips its bytes", () => {
    const fixture = JSON.parse(readFileSync(v12FixturePath, "utf8")) as ReturnType<
      typeof computerUseV12WireFixture
    >;
    expect(fixture.protocolVersion).toBe(computerUseDriverProtocolVersion);
    expect(fixture.legacyProtocolVersion).toBe(computerUseHelperProtocolVersion);
    for (const frame of fixture.frames) {
      const bytes = Uint8Array.from(Buffer.from(frame.hex, "hex"));
      const decoded = decodeDriverFrame(bytes);
      expect(decoded, frame.name).toEqual(frame.json);
      expect(DriverEnvelopeSchema.safeParse(decoded).success, frame.name).toBe(true);
      expect(Buffer.from(encodeDriverFrame(decoded)).toString("hex"), frame.name).toBe(frame.hex);
      // The length prefix is big-endian and counts the UTF-8 body alone.
      expect(new DataView(bytes.buffer).getUint32(0, false)).toBe(bytes.byteLength - 4);
      if (frame.kind === "request")
        expect(DriverRequestSchema.safeParse(decoded).success, frame.name).toBe(true);
      if (frame.kind === "event")
        expect(DriverEventSchema.safeParse(decoded).success, frame.name).toBe(true);
      if (frame.kind === "error")
        expect(DriverErrorSchema.safeParse(decoded).success, frame.name).toBe(true);
    }
    expect(Object.keys(v12WireEvents).sort()).toEqual(
      DriverEventSchema.options.map((option) => option.shape.event.value).sort(),
    );
  });

  it("refuses a frame whose length does not match, or that exceeds 4 MiB", () => {
    const frame = encodeDriverFrame({ id: 1, result: {} });
    expect(() => decodeDriverFrame(frame.subarray(0, frame.byteLength - 1))).toThrow();
    const oversized = new Uint8Array(4);
    new DataView(oversized.buffer).setUint32(0, 4 * 1_024 * 1_024 + 1, false);
    expect(() => decodeDriverFrame(oversized)).toThrow(/exceeds/u);
    expect(() => encodeDriverFrame({ text: "x".repeat(4 * 1_024 * 1_024) })).toThrow(/exceeds/u);
  });

  it("never lets a Windows or Linux driver advertise Apple features or background input", () => {
    for (const capabilities of Object.values(v12WireCapabilities)) {
      expect(DriverCapabilitiesSchema.safeParse(capabilities).success).toBe(true);
      for (const apple of [
        "protectedLoginText",
        "passwordSignIn",
        "cardUse",
        "iphoneBridge",
        "lockedUse",
        "appleData",
      ] as const)
        expect(
          DriverCapabilitiesSchema.safeParse({
            ...capabilities,
            apple: { ...capabilities.apple, [apple]: true },
          }).success,
          `${capabilities.backend} ${apple}`,
        ).toBe(false);
      expect(
        DriverCapabilitiesSchema.safeParse({
          ...capabilities,
          input: { ...capabilities.input, scope: "background-window", backgroundControl: true },
        }).success,
      ).toBe(false);
    }
    expect(driverRequiresInputSeat(v12WireCapabilities.windows)).toBe(true);
    expect(driverRequiresInputSeat(v12WireCapabilities.linuxX11ViewOnly)).toBe(false);
    expect(driverRequiresInputSeat(macLegacyDriverCapabilities({}))).toBe(false);
  });

  it("states a protocol-11 Mac hello as v12 without changing anything the Mac said", () => {
    const hello = driverHelloFromLegacyHello({
      protocolVersion: 11,
      minProtocolVersion: 11,
      helperVersion: "1.2.3",
      permissions: { accessibility: "denied", screenRecording: "granted" },
      ownerInputVersion: 2,
      videoProfile: 1,
      lockedUseVersion: 1,
    });
    expect(hello.capabilities.backend).toBe("macos");
    expect(hello.capabilities.input).toMatchObject({
      scope: "background-window",
      backgroundControl: true,
      sharedDesktopInput: false,
    });
    expect(hello.capabilities.apple.lockedUse).toBe(true);
    expect(hello.capabilities.apple.protectedLoginText).toBe(false);
    expect(hello.remedies.map((remedy) => remedy.code)).toEqual(["macos-accessibility"]);
    expect(legacyPermissionsFromRemedies(hello.remedies)).toEqual({
      accessibility: "denied",
      screenRecording: "granted",
    });
    expect(permissionRemedyLegacyRemedy("macos-accessibility")).toBe("accessibility");
    expect(permissionRemedyLegacyRemedy("windows-elevated-target")).toBeNull();
  });

  it("reads an older Mac peer's sentence as the structured remedy it meant", () => {
    expect(legacyPermissionRemedyCode("Turn on macOS Screen Recording for Opensteer.")).toBe(
      "macos-screen-recording",
    );
    expect(legacyPermissionRemedyCode("Turn on macOS Accessibility for Opensteer.")).toBe(
      "macos-accessibility",
    );
    expect(legacyPermissionRemedyCode("Grant Full Disk Access.")).toBe("macos-full-disk-access");
    expect(legacyPermissionRemedyCode("Nothing about permissions.")).toBeNull();
    // A capture-only remedy leaves input readable for viewing, and vice versa.
    expect(
      legacyPermissionsFromRemedies([
        {
          code: "linux-portal-remote-desktop",
          blocks: ["input"],
          detail: "Allow remote control.",
          requestable: true,
        },
      ]),
    ).toEqual({ accessibility: "denied", screenRecording: "granted" });
  });

  it("maps screenshot pixels through the geometry transform and back", () => {
    const geometry: DriverGeometry = {
      coordinateSpace: "pixels",
      origin: { x: -1920, y: 40 },
      scale: 1.5,
      screenshot: { width: 1280, height: 800 },
    };
    const desktop = geometryScreenshotPointToDesktop(geometry, { x: 100, y: 10 });
    expect(desktop).toEqual({ x: -1770, y: 55 });
    expect(geometryDesktopPointToScreenshot(geometry, desktop)).toEqual({ x: 100, y: 10 });
  });

  it("keeps mac-window targets valid beside Windows and Linux ones", () => {
    const binding = "00000000-0000-4000-8000-000000000005";
    expect(NativeWindowTargetSchema.parse({ kind: "mac-window", bindingId: binding })).toEqual({
      kind: "mac-window",
      bindingId: binding,
    });
    expect(
      NativeWindowTargetSchema.safeParse({
        kind: "native-window",
        platform: "linux",
        bindingId: binding,
      }).success,
    ).toBe(true);
    expect(
      NativeWindowTargetSchema.safeParse({
        kind: "native-window",
        platform: "macos",
        bindingId: binding,
      }).success,
    ).toBe(false);
  });

  it("reads a seat lease only in its consistent states", () => {
    const heldSeat = v12WireResults["seat.acquire"].seat;
    expect(PhysicalInputSeatLeaseSchema.safeParse(heldSeat).success).toBe(true);
    expect(PhysicalInputSeatLeaseSchema.safeParse({ ...heldSeat, holder: null }).success).toBe(
      false,
    );
    expect(
      PhysicalInputSeatLeaseSchema.safeParse({
        ...heldSeat,
        consent: { ...heldSeat.consent, expiresAt: "2026-12-14T10:00:00.000Z" },
      }).success,
    ).toBe(false);
    expect(desktopSessionStateToMac("secure-desktop")).toBe("locked");
    expect(desktopSessionStateToMac("disconnected")).toBe("inactive");
  });

  it("keys every desktop identity without borrowing bundleId, and every Mac key as before", () => {
    const mac = { bundleId: "com.Apple.Notes", displayName: "Notes", teamId: null };
    expect(computerAppIdentityKey(mac)).toBe("com.apple.notes");
    expect(desktopAppStorageKey({ ...mac, platform: "macos" })).toBe("com.apple.notes");
    expect(desktopAppKey(mac)).toBe("macos:com.apple.notes");
    expect(desktopAppKeyFromStorageKey("com.apple.notes")).toBe("macos:com.apple.notes");
    expect(desktopAppKey(v12WireIdentities.windowsDesktop)).toBe(
      "windows:desktop:c:\\program files\\notepad++\\notepad++.exe",
    );
    expect(desktopAppKey(v12WireIdentities.windowsPackaged)).toBe(
      "windows:packaged:microsoft.windowscalculator_8wekyb3d8bbwe!app",
    );
    expect(desktopAppKey(v12WireIdentities.linux)).toBe("linux:org.gnome.TextEditor.desktop");
    expect(desktopAppStorageKey(v12WireIdentities.linux)).toBe(
      "linux:org.gnome.TextEditor.desktop",
    );
    expect(desktopAppKeyFromStorageKey("linux:org.gnome.TextEditor.desktop")).toBe(
      "linux:org.gnome.TextEditor.desktop",
    );
    expect(parseDesktopAppKey("windows:desktop:x")).toEqual({
      platform: "windows",
      id: "desktop:x",
    });
    expect(parseDesktopAppKey("windows:x")).toBeNull();
    // Stored columns: the legacy Mac shape stays untagged, a tagged Mac one is folded into it.
    expect(parseStoredDesktopAppIdentity(mac)).toEqual(mac);
    expect(parseStoredDesktopAppIdentity({ ...mac, platform: "macos" })).toEqual(mac);
    expect(parseStoredDesktopAppIdentity(v12WireIdentities.windowsDesktop)).toEqual(
      v12WireIdentities.windowsDesktop,
    );
    expect(parseStoredDesktopAppIdentity({ platform: "windows", displayName: "x" })).toBeNull();
    expect(
      parseStoredDesktopAppIdentity({
        platform: "windows",
        kind: "packaged",
        appUserModelId: null,
        packageFamily: null,
        executableIdentity: "x.exe",
        publisherIdentity: null,
        displayName: "X",
      }),
    ).toBeNull();
  });
});
