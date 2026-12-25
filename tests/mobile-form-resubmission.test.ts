import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("cancels WebKit form replays before distinguishing a live document from recovery", () => {
  const operations = readFileSync(
    new URL(
      "../apps/mobile/modules/phone-browser/ios/Native/PhoneBrowserOperations.swift",
      import.meta.url,
    ),
    "utf8",
  );
  const policy = operations.split("if action.navigationType == .formResubmitted")[1]!;
  const cancel = policy.indexOf("decisionHandler(.cancel)");
  expect(cancel).toBeGreaterThanOrEqual(0);
  expect(policy.indexOf("tab.documentId.isEmpty")).toBeGreaterThan(cancel);
});
