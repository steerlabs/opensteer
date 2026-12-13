import { OpensteerError } from "@opensteer/core";
import { describe, expect, test } from "vitest";
import { hostCompileInput, hostSourceFiles, isHostSource } from "./host-source.js";

const withApps = (apps: unknown) => [
  { path: "package.json", content: JSON.stringify({ name: "p", dependencies: { apps } }) },
  { path: "index.ts", content: "export const app = 1;" },
];

describe("isHostSource", () => {
  test.each([
    ["^2.0.0", true],
    ["2.0.0", true],
    ["~2.1.0", true],
    [">=2", true],
    ["v3.0.0", true],
    ["2.0.0-opensteer.1", true],
    ["10.0.0", true],
    ["^1.4.0", false],
    ["1.9.9", false],
    ["0.2.0", false],
    ["workspace:*", false],
    ["latest", false],
    ["", false],
  ])("apps %j is new-format: %s", (range, expected) => {
    expect(isHostSource(withApps(range))).toBe(expected);
  });

  test("anything but a string range takes the engine's path", () => {
    expect(isHostSource(withApps(2))).toBe(false);
    expect(isHostSource(withApps({ version: "2.0.0" }))).toBe(false);
  });

  test("a source without a readable package.json, or without apps, takes the engine's path", () => {
    expect(isHostSource([{ path: "index.ts", content: "" }])).toBe(false);
    expect(isHostSource([{ path: "package.json", content: "{not json" }])).toBe(false);
    expect(isHostSource([{ path: "package.json", content: "[]" }])).toBe(false);
    expect(
      isHostSource([
        { path: "package.json", content: JSON.stringify({ devDependencies: { apps: "^2.0.0" } }) },
      ]),
    ).toBe(false);
    expect(
      isHostSource([
        { path: "package.json", content: "eyJ9", encoding: "base64" as const },
        { path: "index.ts", content: "" },
      ]),
    ).toBe(false);
  });
});

describe("hostCompileInput", () => {
  test("carries text and binary files and the parsed package.json", () => {
    const files = [
      ...withApps("^2.0.0"),
      { path: "assets/logo.png", content: "iVBORw0KGgo=", encoding: "base64" as const },
    ];
    expect(hostCompileInput(files)).toEqual({
      files: {
        "package.json": files[0]!.content,
        "index.ts": "export const app = 1;",
        "assets/logo.png": { encoding: "base64", content: "iVBORw0KGgo=" },
      },
      packageJson: { name: "p", dependencies: { apps: "^2.0.0" } },
    });
  });

  test.each(["ui/index.html", "ui"])("refuses a ui/ folder (%s)", (path) => {
    const refused = (() => {
      try {
        hostCompileInput([...withApps("^2.0.0"), { path, content: "<html></html>" }]);
      } catch (error) {
        return error;
      }
      throw new Error("Expected a refusal");
    })();
    expect(refused).toBeInstanceOf(OpensteerError);
    expect((refused as OpensteerError).message).toBe(
      "A ui/ folder is not supported in this plugin format yet. Publish the page as a pages part beside the plugin.",
    );
  });

  test("a folder named like ui but not ui/ is an ordinary file", () => {
    expect(
      Object.keys(
        hostCompileInput([...withApps("^2.0.0"), { path: "uikit.ts", content: "" }]).files,
      ),
    ).toContain("uikit.ts");
  });
});

test("hostSourceFiles gives the stored source back as sorted files", () => {
  expect(
    hostSourceFiles({
      files: { "src/b.ts": "b", "a.ts": "a", "logo.png": { encoding: "base64", content: "AA==" } },
      packageJson: { name: "p" },
    }),
  ).toEqual([
    { path: "a.ts", content: "a" },
    { path: "logo.png", content: "AA==", encoding: "base64" },
    { path: "src/b.ts", content: "b" },
  ]);
});
