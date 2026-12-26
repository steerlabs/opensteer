import { expect, it } from "vitest";
import { withoutPaths } from "./without-paths.js";

const mac = ["/Users/anna", "/var/folders/k2/T"];
const windows = ["C:\\Users\\Anna Übel", "C:\\Users\\ANNABE~1\\AppData\\Local\\Temp"];

it.each([
  [mac, "Could not resolve /Users/anna/Library/x/index.ts:3:1", "Could not resolve index.ts:3:1"],
  [mac, "at file:///Users/anna/Library/x/index.ts:3:1", "at index.ts:3:1"],
  [mac, "ENOENT: open '/opt/opensteer/a/b.js'", "ENOENT: open 'b.js'"],
  [mac, 'No export in "src/crm.ts" of https://crm.acme.com/a/b', null],
  // Every way in which Windows, Node and a bundler write the same path.
  [windows, "resolve C:\\Users\\Anna Übel\\AppData\\x\\index.ts:3:1", "resolve index.ts:3:1"],
  [windows, "resolve C:/Users/Anna Übel/AppData/x/index.ts:3:1", "resolve index.ts:3:1"],
  [windows, "open 'c:\\users\\anna übel\\AppData\\x\\index.ts'", "open 'index.ts'"],
  [windows, "at file:///C:/Users/Anna%20%C3%9Cbel/AppData/index.ts:3:1", "at index.ts:3:1"],
  [windows, "open '\\\\?\\C:\\Users\\Anna Übel\\AppData\\index.ts'", "open 'index.ts'"],
  [windows, '{"path":"C:\\\\Users\\\\Anna Übel\\\\AppData\\\\index.ts"}', '{"path":"index.ts"}'],
  [windows, "in C:\\Users\\ANNABE~1\\AppData\\Local\\Temp\\a\\index.ts", "in index.ts"],
  [windows, "at file:///D:/builds/acme/index.ts:1", "at index.ts:1"],
  [windows, "the folder C:\\Users\\Anna Übel is full", "the folder  is full"],
])("tells of a file and not of the way to it (%#)", (own, message, told) => {
  expect(withoutPaths(message, own)).toBe(told ?? message);
});
