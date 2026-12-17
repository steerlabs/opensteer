import { DeviceIdSchema, RunnerIdSchema } from "@opensteer/core";
import {
  DeviceMachineSummarySchema,
  type DeviceAvailability,
  type DeviceMachineSummary,
  type PhoneScreenAccess,
} from "@opensteer/protocol";
import { mockAgentPhoneRunnerId } from "./mock-integration-fixtures.js";
import { mockIphoneRunnerId } from "./mock-places.js";
import { mockIphoneScreenDriverId } from "./mock-screen-devices.js";

/**
 * One physical phone as a Home that serves unified phones lists it: the Opensteer app signed in
 * on it, its screen control (Android's own Opensteer Screen Control, or the Mac an iPhone goes
 * through), or both, on the one row.
 */
export interface MockPhone {
  readonly id: string;
  readonly name: string;
  readonly platform: "android" | "ios";
  /** The runner of the Opensteer app signed in on it. */
  readonly app: string | null;
  readonly screen: {
    readonly runnerId: string;
    readonly runnerName: string;
    readonly access: PhoneScreenAccess;
  } | null;
  /** "Let agents use this phone"; on unless said. */
  readonly use?: boolean;
}

const ready: DeviceAvailability = { state: "ready", reason: null };

/** The phone's row, projected as the Home sends it. */
export function mockPhone(phone: MockPhone): DeviceMachineSummary {
  const android = phone.platform === "android";
  const use = phone.use ?? true;
  const apps = phone.screen !== null && phone.screen.access !== null;
  const control: DeviceAvailability = !use
    ? { state: "disabled", reason: { kind: "access-off" } }
    : !apps
      ? { state: "unavailable", reason: { kind: "approval-required" } }
      : ready;
  const app = phone.app
    ? {
        role: "self" as const,
        runnerId: phone.app,
        runnerName: phone.name,
        generation: 1,
        attached: true,
      }
    : null;
  const screen = phone.screen
    ? {
        role: "screen" as const,
        runnerId: phone.screen.runnerId,
        runnerName: phone.screen.runnerName,
        generation: 1,
        attached: true,
      }
    : null;
  return DeviceMachineSummarySchema.parse({
    id: phone.id,
    name: phone.name,
    kind: "phone",
    selfRunnerId: phone.app,
    device: { form: "phone", platform: phone.platform, ...(app ? { app: "opensteer" } : {}) },
    drivers: [app, screen].filter((driver) => driver !== null),
    capabilities: [
      ...(app
        ? [
            {
              id: "browser",
              name: "Browser",
              allowed: true,
              revocable: true,
              ...(use ? ready : { state: "disabled", reason: { kind: "access-off" } }),
            },
          ]
        : []),
      ...(phone.screen
        ? [
            {
              id: "apps",
              name: "Screen",
              allowed: apps,
              revocable: apps,
              ...(phone.screen.access ? { level: phone.screen.access } : {}),
              ...control,
            },
          ]
        : []),
    ],
    phoneDisplay:
      screen && phone.screen
        ? {
            definitionId: android ? "android-phone" : "iphone-screen",
            driver: screen,
            ...(android
              ? {}
              : {
                  drivers: [
                    {
                      runnerId: screen.runnerId,
                      runnerName: screen.runnerName,
                      generation: 1,
                      attached: true,
                      active: true,
                      online: true,
                      transport: "usb",
                      availability: control,
                    },
                  ],
                }),
            control,
            view: use ? ready : control,
            input:
              phone.screen.access === "read"
                ? { state: "disabled", reason: { kind: "approval-required" } }
                : control,
            setup: android
              ? { location: "android-usb" }
              : {
                  location: "driver-mac",
                  driverRunnerId: screen.runnerId,
                  driverRunnerName: screen.runnerName,
                },
            navigationButtons: android
              ? [
                  { id: "back", label: "Back" },
                  { id: "home", label: "Home" },
                  { id: "recents", label: "Recents" },
                ]
              : [{ id: "home", label: "Home" }],
            actions: ["tap", "longPress", "swipe", "drag", "type", "clear", "navigate", "launch"],
            wake: android,
            lock: android ? true : null,
          }
        : null,
    access: {
      activeSessions: [],
      ownerReachAvailable: false,
      revision: 1,
      policy: {
        use,
        apps,
        browser: app !== null,
        commands: false,
        forwarding: false,
        reach: "nobody",
        shares: [],
      },
    },
    apps: phone.screen
      ? [
          {
            definitionId: android ? "android-phone" : "iphone-screen",
            operations: ["observe", "act", "release"].map((operation) => ({
              operation,
              state: "ready",
              detail: null,
              remedy: null,
            })),
          },
        ]
      : null,
    computerUse: phone.screen
      ? {
          appApproval: "ask",
          detail: null,
          permissions: null,
          sessions: [],
          ownerViews: [],
          state: "ready",
          displayStreamSupported: true,
          ownerViewVersion: 1,
        }
      : null,
    // Only the app runs work on the phone itself; its screen control is a driver.
    allowedModules: app ? ["browser"] : [],
    modules: app ? { browser: { checkedAt: null, detail: null, readiness: "ready" } } : {},
    enrollmentId: null,
    expiresAt: null,
    detail: null,
    fullDiskAccess: null,
    runtimeVersion: null,
    status: "online",
    ownership: "mine",
    revocable: true,
    lastSeenAt: null,
  });
}

/** The Opensteer app on Pixel 7, beside the screen control that came first. */
export const mockPixelAppRunnerId = RunnerIdSchema.parse(
  "rnr_c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1",
);
export const mockGalaxyRunnerId = RunnerIdSchema.parse("rnr_a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1");
export const mockLabPixelDeviceId = DeviceIdSchema.parse(
  "dev_b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2",
);
export const mockLabPixelScreenRunnerId = RunnerIdSchema.parse(
  "rnr_b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3",
);

/**
 * Every kind of phone a person has: an Android phone with the app and its screen (Pixel 7, which
 * keeps the id its screen control had), one with only the app, one with only its screen, and an
 * iPhone with the app whose screen goes through a Mac.
 */
export const mockUnifiedPhones: readonly MockPhone[] = [
  {
    id: mockAgentPhoneRunnerId,
    name: "Pixel 7",
    platform: "android",
    app: mockPixelAppRunnerId,
    screen: { runnerId: mockAgentPhoneRunnerId, runnerName: "Pixel 7", access: "read-write" },
  },
  {
    id: mockGalaxyRunnerId,
    name: "Sam’s Galaxy",
    platform: "android",
    app: mockGalaxyRunnerId,
    screen: null,
  },
  {
    id: mockLabPixelDeviceId,
    name: "Lab Pixel",
    platform: "android",
    app: null,
    screen: { runnerId: mockLabPixelScreenRunnerId, runnerName: "Lab Pixel", access: "read" },
  },
  {
    id: mockIphoneRunnerId,
    name: "Alex's iPhone",
    platform: "ios",
    app: mockIphoneRunnerId,
    screen: {
      runnerId: mockIphoneScreenDriverId,
      runnerName: "Alex’s MacBook Pro",
      access: "read-write",
    },
  },
];
