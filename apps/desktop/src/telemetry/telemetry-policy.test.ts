import { describe, expect, it } from "vitest";
import { resolveDesktopTelemetryPolicy } from "./telemetry-policy.js";

const accountUrl = new URL("https://accounts.opensteer.com");

describe("resolveDesktopTelemetryPolicy", () => {
  it("enables telemetry eligibility only for packaged macOS builds with an Account origin", () => {
    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl,
        environment: {},
        packaged: true,
        platform: "darwin",
      }),
    ).toEqual({ available: true, envDisabledBy: null });

    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl,
        environment: {},
        packaged: false,
        platform: "darwin",
      }),
    ).toEqual({ available: false, envDisabledBy: null });

    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl,
        environment: {},
        packaged: true,
        platform: "win32",
      }),
    ).toEqual({ available: false, envDisabledBy: null });

    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl: null,
        environment: {},
        packaged: true,
        platform: "darwin",
      }),
    ).toEqual({ available: false, envDisabledBy: null });

    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl,
        environment: { OPENSTEER_DESKTOP_MODE: "test" },
        packaged: true,
        platform: "darwin",
      }),
    ).toEqual({ available: false, envDisabledBy: null });

    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl,
        environment: { CI: "true" },
        packaged: true,
        platform: "darwin",
      }),
    ).toEqual({ available: false, envDisabledBy: null });

    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl,
        environment: {},
        packaged: true,
        platform: "darwin",
        testGuest: true,
      }),
    ).toEqual({ available: false, envDisabledBy: null });
  });

  it("honors DO_NOT_TRACK, OPENSTEER_TELEMETRY, and OPENSTEER_TELEMETRY_ENABLED opt-outs", () => {
    for (const value of ["1", "true", "TRUE", "yes"]) {
      expect(
        resolveDesktopTelemetryPolicy({
          accountUrl,
          environment: { DO_NOT_TRACK: value },
          packaged: true,
          platform: "darwin",
        }).envDisabledBy,
      ).toBe("DO_NOT_TRACK");
    }

    for (const value of ["0", "false", "FALSE", "off", "no"]) {
      expect(
        resolveDesktopTelemetryPolicy({
          accountUrl,
          environment: { OPENSTEER_TELEMETRY: value },
          packaged: true,
          platform: "darwin",
        }).envDisabledBy,
      ).toBe("OPENSTEER_TELEMETRY");

      expect(
        resolveDesktopTelemetryPolicy({
          accountUrl,
          environment: { OPENSTEER_TELEMETRY_ENABLED: value },
          packaged: true,
          platform: "darwin",
        }).envDisabledBy,
      ).toBe("OPENSTEER_TELEMETRY_ENABLED");
    }

    expect(
      resolveDesktopTelemetryPolicy({
        accountUrl,
        environment: { DO_NOT_TRACK: "0", OPENSTEER_TELEMETRY: "1" },
        packaged: true,
        platform: "darwin",
      }).envDisabledBy,
    ).toBeNull();
  });
});
