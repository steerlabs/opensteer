import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("bounds the iOS settings wait on Expo's shared queue and ignores late answers", () => {
  const requester = readFileSync(
    new URL(
      "../apps/mobile/node_modules/expo-notifications/ios/ExpoNotifications/Permissions/ExpoNotificationsPermissionsRequester.swift",
      import.meta.url,
    ),
    "utf8",
  );
  expect(requester).toContain("semaphore.wait(timeout:");
  expect(requester).toContain("guard !finished else { return }");
  expect(requester).toMatch(
    /finished = true\s+.*\s+guard outcome == .success else \{\s+return \["status": EXPermissionStatusDenied.rawValue\]/u,
  );
});
