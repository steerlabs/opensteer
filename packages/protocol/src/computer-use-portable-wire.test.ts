import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ComputerAppIdentityViewSchema } from "@opensteer/integration-core";
import { desktopAppKey, desktopAppStorageKey } from "@opensteer/integration-core/computer-app";
import {
  ComputerUseSessionSummarySchema,
  MachineComputerUseSchema,
  boundedComputerUseSessionAppKey,
  computerUseSessionAppKey,
  computerUseSessionAppKeyMaxLength,
  computerUseSessionApps,
  computerUseMaxSessionApps,
} from "./computer-use.js";
import {
  DriverErrorSchema,
  DriverEventSchema,
  DriverRequestSchema,
  driverErrorCode,
  driverParams,
  driverStreamsOwnerViews,
  driverStreamsWindowVideo,
} from "./computer-use-driver.js";
import {
  v12WireIdentities,
  v12WireParams,
  v12WireResults,
} from "./computer-use-driver-wire.test-support.js";

/**
 * A computer-use session summary exactly as a client released before Windows and Linux support
 * read it (14064d1b82): Mac apps only, app keys at most 255 characters.
 */
const previousMacClientSummarySchema = z
  .object({
    actionCount: z.number().int().nonnegative(),
    actingAppKeys: z.array(z.string().min(1).max(255)).max(computerUseMaxSessionApps).default([]),
    apps: z.array(ComputerAppIdentityViewSchema).max(computerUseMaxSessionApps),
    windows: z
      .array(
        z.object({ appKey: z.string().min(1).max(255), windowId: z.string(), title: z.string() }),
      )
      .optional(),
    display: z.boolean(),
  })
  .refine((session) => session.display === (session.apps.length === 0));

const base = {
  actionCount: 3,
  openedAt: "2026-12-10T10:00:00.000Z",
  owner: { kind: "task", threadId: "thr_00000000-0000-4000-8000-000000000001" },
  runId: "run_00000000-0000-4000-8000-000000000002",
  sessionId: "cus_00000000-0000-4000-8000-000000000003",
  threadTitle: "Tidy the notes",
} as const;
const windowId = "win_00000000-0000-4000-8000-000000000004";
const mac = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };

describe("a live computer-use session summary on every platform", () => {
  it("keeps a Mac session byte-for-byte what a previous Mac client reads", () => {
    const session = {
      ...base,
      apps: [mac],
      actingAppKeys: ["com.apple.notes"],
      windows: [{ appKey: "com.apple.notes", windowId, title: "Groceries" }],
      display: false,
    };
    const parsed = ComputerUseSessionSummarySchema.parse(session);
    expect(parsed).not.toHaveProperty("desktopApps");
    expect(computerUseSessionApps(parsed)).toEqual([mac]);
    expect(previousMacClientSummarySchema.safeParse(parsed).success).toBe(true);
  });

  for (const [platform, identity] of [
    ["Windows", v12WireIdentities.windowsDesktop],
    ["Windows (packaged)", v12WireIdentities.windowsPackaged],
    ["Linux", v12WireIdentities.linux],
  ] as const)
    it(`carries a ${platform} app in desktopApps, never in the Mac-only apps`, () => {
      const appKey = desktopAppStorageKey(identity);
      const session = {
        ...base,
        apps: [],
        desktopApps: [identity],
        actingAppKeys: [appKey],
        windows: [{ appKey, windowId, title: "Untitled" }],
        display: false,
      };
      const parsed = ComputerUseSessionSummarySchema.parse(session);
      expect(parsed.apps).toEqual([]);
      expect(parsed.desktopApps).toEqual([identity]);
      expect(computerUseSessionApps(parsed)).toEqual([identity]);
      // Put in `apps`, a portable identity is something no Mac client could read.
      expect(
        ComputerUseSessionSummarySchema.safeParse({ ...session, apps: [identity], desktopApps: [] })
          .success,
      ).toBe(false);
      // An empty Mac list with a portable app is not a whole-display session.
      expect(ComputerUseSessionSummarySchema.safeParse({ ...session, display: true }).success).toBe(
        false,
      );
    });

  it("names a Windows app whose key passes 255 characters by a bounded key every client reads", () => {
    const identity = {
      ...v12WireIdentities.windowsDesktop,
      executableIdentity: `c:\\program files\\${"a".repeat(400)}\\tool.exe`,
    };
    const stored = desktopAppKey(identity);
    expect(stored.length).toBeGreaterThan(255);
    const appKey = computerUseSessionAppKey(identity);
    expect(appKey.length).toBeLessThanOrEqual(computerUseSessionAppKeyMaxLength);
    // The same identity always gives the same key, and the key keeps the stored key's start.
    expect(computerUseSessionAppKey({ ...identity })).toBe(appKey);
    expect(appKey.startsWith(stored.slice(0, 200))).toBe(true);
    // Another app sharing that long start still gets a key of its own.
    expect(
      computerUseSessionAppKey({
        ...identity,
        executableIdentity: identity.executableIdentity.replace("tool.exe", "other.exe"),
      }),
    ).not.toBe(appKey);
    const session = {
      ...base,
      apps: [],
      desktopApps: [identity],
      actingAppKeys: [appKey],
      windows: [{ appKey, windowId, title: "Tool" }],
      display: false,
    };
    expect(ComputerUseSessionSummarySchema.parse(session).actingAppKeys).toEqual([appKey]);
    // The wire is what released clients read: a raw stored key past 255 is never sent.
    expect(
      ComputerUseSessionSummarySchema.safeParse({ ...session, actingAppKeys: [stored] }).success,
    ).toBe(false);
    // A key that fits is its stored key, so every Mac key is unchanged.
    expect(computerUseSessionAppKey(v12WireIdentities.windowsDesktop)).toBe(
      desktopAppStorageKey(v12WireIdentities.windowsDesktop),
    );
    expect(computerUseSessionAppKey(mac)).toBe("com.apple.notes");
    expect(boundedComputerUseSessionAppKey("x".repeat(255))).toBe("x".repeat(255));
  });

  it("bounds a session's apps across both lists", () => {
    const linux = (index: number) => ({
      ...v12WireIdentities.linux,
      desktopId: `org.example.App${index}.desktop`,
    });
    const tooMany = Array.from({ length: computerUseMaxSessionApps }, (_, index) => linux(index));
    expect(
      ComputerUseSessionSummarySchema.safeParse({
        ...base,
        apps: [mac],
        desktopApps: tooMany,
        display: false,
      }).success,
    ).toBe(false);
  });

  it("tells a Windows or Linux computer's capabilities apart, and drops ones it cannot read", () => {
    const desktop = {
      view: "ready",
      act: "permission-required",
      remedyCodes: ["linux-portal-remote-desktop"],
      sharedDesktopInput: true,
      capabilities: { tree: true, screenshots: true, video: false, ownerViews: false },
    };
    const machine = {
      appApproval: "ask",
      detail: null,
      permissions: null,
      sessions: [],
      state: "ready",
      desktop,
    };
    expect(MachineComputerUseSchema.parse(machine).desktop?.capabilities).toEqual(
      desktop.capabilities,
    );
    // A capability block a newer Host shapes differently never drops the desktop block.
    expect(
      MachineComputerUseSchema.parse({ ...machine, desktop: { ...desktop, capabilities: "all" } })
        .desktop,
    ).toMatchObject({ view: "ready", remedyCodes: ["linux-portal-remote-desktop"] });
  });
});

describe("driver protocol 12 additions shared with the Rust driver", () => {
  it("binds without launching only when noLaunch says so, and leaves every older bind as it was", () => {
    const bind = v12WireParams["session.bind"];
    expect(driverParams["session.bind"].parse(bind)).toEqual(bind);
    expect(driverParams["session.bind"].parse({ ...bind, noLaunch: true })).toEqual({
      ...bind,
      noLaunch: true,
    });
    expect(
      DriverRequestSchema.safeParse({
        id: 4,
        method: "session.bind",
        params: { ...bind, noLaunch: "yes" },
      }).success,
    ).toBe(false);
  });

  it("reads a session the driver expired idle", () => {
    const event = {
      event: "session.stopped",
      params: { reason: "idle", sessionId: base.sessionId },
    };
    expect(DriverEventSchema.parse(event)).toEqual(event);
  });

  it("accepts driver-internal seat-busy errors and maps them to busy", () => {
    const parsed = DriverErrorSchema.parse({
      id: 7,
      error: { code: "seat-busy", message: "Another task is using the input seat." },
    });
    expect(parsed.error.code).toBe("seat-busy");
    expect(driverErrorCode(parsed.error)).toBe("busy");
  });

  it("does not advertise task-window video for a Wayland owner-views-only media pipe", () => {
    const waylandHello = {
      ...v12WireResults.hello,
      capabilities: {
        ...v12WireResults.hello.capabilities,
        backend: "linux-wayland" as const,
        capture: {
          scopes: ["display" as const],
          occludedWindows: false,
          video: false,
          consent: "per-session" as const,
        },
        ownerViews: true,
      },
      media: { wireVersion: 1 as const, codecs: ["h264" as const, "jpeg" as const] },
    };
    const x11Hello = {
      ...waylandHello,
      capabilities: {
        ...waylandHello.capabilities,
        backend: "linux-x11" as const,
        capture: {
          scopes: ["window" as const, "display" as const],
          occludedWindows: true,
          video: true,
          consent: "none" as const,
        },
      },
    };
    expect(driverStreamsWindowVideo(waylandHello)).toBe(false);
    expect(driverStreamsOwnerViews(waylandHello)).toBe(true);
    expect(
      driverStreamsOwnerViews({ ...waylandHello, media: { wireVersion: 1, codecs: ["jpeg"] } }),
    ).toBe(false);
    expect(driverStreamsWindowVideo(x11Hello)).toBe(true);
    expect(driverStreamsOwnerViews(x11Hello)).toBe(true);
  });
});
