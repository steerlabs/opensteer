import { appSlug } from "@opensteer/plugin-engine-sdk/core";
import { expect, test } from "vitest";
import { freeAppName } from "./plugin-namespaces.js";
import { pluginNamespace } from "./provider-names.js";

test("a new app whose address is taken is made under the next free one", () => {
  const taken = new Set(["notes", "notes-2", "search-tools"]);
  const none = new Set<string>();
  // A free address keeps the name exactly as it was asked for.
  expect(freeAppName("Ledger", taken, none)).toBe("Ledger");
  // The same name, and a different name with the same address, both move to the next free one.
  expect(freeAppName("Notes", taken, none)).toBe("Notes 3");
  expect(freeAppName("notes!", taken, none)).toBe("notes! 3");
  expect(freeAppName("Notes", new Set(["notes"]), none)).toBe("Notes 2");
  // A name too long for its address to hold the number is named by the address itself.
  const long = "a".repeat(80);
  const numbered = freeAppName(long, new Set(["a".repeat(63)]), none);
  expect(numbered).toBe(`${"a".repeat(61)}-2`);
  expect(numbered).toHaveLength(63);
});

test("a new app never takes a namespace another plugin holds in the Home registry", () => {
  const none = new Set<string>();
  // A plugin the Home runs holds its namespace with no engine app behind it.
  expect(freeAppName("Notes", none, new Set(["notes"]))).toBe("Notes 2");
  expect(freeAppName("Notes", new Set(["notes-2"]), new Set(["notes", "notes-3"]))).toBe("Notes 4");
  // An address the engine names by a hashed namespace is compared by that namespace.
  expect(freeAppName("Plugin Notes", none, new Set(["plugin-notes"]))).toBe("Plugin Notes");
  expect(
    freeAppName("Plugin Notes", none, new Set([pluginNamespace(appSlug("Plugin Notes"))])),
  ).toBe("Plugin Notes 2");
});
