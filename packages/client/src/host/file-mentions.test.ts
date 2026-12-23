import { classifyHref } from "@opensteer/core";
import { expect, it } from "vitest";
import { collectComposerTokens, hrefIcon } from "../references/index.js";
import { fileMention } from "./file-mentions.js";

it("writes any name as one file link the message box reads back", () => {
  for (const path of [
    "src/app.ts",
    "Makefile",
    "docs/My notes (v2) [draft].md",
    "a:b.ts",
    "50%#?.txt",
    "資料/報告.md",
  ]) {
    const markdown = fileMention({ kind: "file", path });
    const [token] = collectComposerTokens(`See ${markdown} please`);
    expect(token).toMatchObject({ kind: "file", source: markdown });
    expect(token?.label).toBe(path.slice(path.lastIndexOf("/") + 1));
    expect(classifyHref(token!.href)).toMatchObject({ file: { path: `./${path}` } });
  }
});

it("names a folder as a folder", () => {
  expect(fileMention({ kind: "directory", path: "src/app" })).toBe("[app/](./src/app/)");
  expect(hrefIcon("./src/app/")).toBe("folder");
});
