import { expect, it } from "vitest";
import { pluginReceiptOutcome } from "./plugin-request-receipt.js";

it.each([
  ["Allowed on Unknown device", "Allowed"],
  ["Declined on Unknown device", "Declined"],
  ["Allowed on Web browser", "Allowed on Web browser"],
  ["Allowed on iPhone", "Allowed on iPhone"],
])("displays a plugin approval recorded as %s", (outcome, expected) => {
  expect(pluginReceiptOutcome({ requestKind: "plugin.approval", outcome })).toBe(expected);
});
