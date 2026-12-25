import { describe, expect, it } from "vitest";
import { accountDisplayName, addressBefore, nextAccountName } from "./account-name.js";

describe("nextAccountName", () => {
  it("takes the engine's own name first, then the lowest free number", () => {
    expect(nextAccountName("Codex", [])).toBe("Codex");
    expect(nextAccountName("Codex", ["Codex"])).toBe("Codex 2");
    expect(nextAccountName("Codex", ["Codex", "Codex 3"])).toBe("Codex 2");
    expect(nextAccountName("Codex", ["Work", "Codex 2"])).toBe("Codex");
  });
});

it.each([
  ["Work", "me@example.com", "Work"],
  ["Codex", "me@example.com", "me@example.com"],
  ["Codex 2", "me@example.com", "me@example.com"],
  ["Codex 2a", "me@example.com", "Codex 2a"],
  ["Codex 2", undefined, "Codex 2"],
])("displays %s with label %s as %s", (name, accountLabel, expected) => {
  expect(accountDisplayName({ name, engineName: "Codex", accountLabel })).toBe(expected);
});

it("says whose account it was until that address is signed in here", () => {
  const before = { wasSignedInAs: "me@example.test" };
  const words = "Before the move: me@example.test";
  expect(addressBefore(before, null)).toBe(words);
  expect(addressBefore(before, { accountLabel: "other@example.test" })).toBe(words);
  expect(addressBefore(before, { accountLabel: "me@example.test" })).toBeNull();
  // Signed in, as nobody says whom: nothing speaks against it.
  expect(addressBefore(before, {})).toBeNull();
  expect(addressBefore({}, null)).toBeNull();
});
