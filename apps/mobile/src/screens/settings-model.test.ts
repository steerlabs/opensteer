import { describe, expect, it } from "vitest";
import type { PushRegistrationState } from "../notifications/push-registration.js";
import {
  accountSettingsModel,
  notificationSettingsModel,
  passwordsSettingsModel,
} from "./settings-model.js";

const preferences = { approvalsEnabled: true, runOutcomesEnabled: false };

describe("settings presentation", () => {
  it.each([
    ["signed-out", null],
    ["permission-undetermined", "request-permission"],
    ["permission-denied", "open-settings"],
    ["push-not-configured", null],
    ["device-limit", "retry-notifications"],
    ["registered", null],
    ["unavailable", "retry-notifications"],
  ] as const)("maps %s to its actionable repair", (status, action) => {
    const state: PushRegistrationState =
      status === "unavailable"
        ? { detail: "The Account did not answer.", preferences, status }
        : { preferences, status };
    expect(notificationSettingsModel(state, false)?.action?.kind ?? null).toBe(action);
  });

  it("shows nothing about an Account or notifications in a build without an Account service", () => {
    expect(
      notificationSettingsModel({ preferences, status: "no-account-service" }, false),
    ).toBeNull();
    expect(
      accountSettingsModel(
        { available: false, detail: null, identity: null, status: "signed-out" },
        false,
      ),
    ).toBeNull();
  });

  it("says nothing more about notifications once they reach this phone", () => {
    expect(notificationSettingsModel({ preferences, status: "registered" }, false)).toMatchObject({
      action: null,
      detail: null,
      preferences,
    });
  });
});

/*
 * How the phone's Passwords row could mislead: offering to set up passwords, which happens
 * only on a Mac, or naming one Mac as if it kept every password.
 */
describe("Passwords in settings", () => {
  it("says each Mac keeps its own, naming no single Mac", () => {
    const model = passwordsSettingsModel();
    expect(model.detail).toBe("Kept on each Mac");
    expect(model.body).toContain("Each Mac keeps its own saved logins and cards");
    expect(model.body).toContain("A Cloud Computer has none");
    expect(model.facts).toContain(
      "In Opensteer’s browser on a Mac, tap a sign-in field to fill your own saved login. That Mac types it; it never comes to this phone.",
    );
  });
});
