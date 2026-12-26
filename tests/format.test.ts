import { expect, it } from "vitest";
import { formatPaths } from "../scripts/format.js";

const changed = ["apps/host/src/main.ts", "docs/readme.md"];
const paths = (options: Partial<Parameters<typeof formatPaths>[0]>) =>
  formatPaths({
    named: [],
    ci: false,
    changed: () => changed,
    checkable: (files) => files,
    ...options,
  });

it("reads the files a branch changed that are still there", () => {
  expect(paths({})).toEqual(changed);
  expect(paths({ checkable: (files) => files.slice(1) })).toEqual(["docs/readme.md"]);
  expect(paths({ changed: () => [] })).toEqual([]);
});
it("reads named paths instead", () => {
  expect(paths({ named: ["apps/web"], ci: true })).toEqual(["apps/web"]);
});
it("reads every file in CI, without a base, and when more files changed than a command can name", () => {
  expect(paths({ ci: true })).toEqual(["."]);
  expect(paths({ changed: () => undefined })).toEqual(["."]);
  // 28,599 characters with a space between them, but more than Windows takes once each is quoted.
  const many = Array.from({ length: 2_200 }, (_, index) => `file ${index + 1_000}.ts`);
  expect(paths({ changed: () => many })).toEqual(["."]);
});
it.each([".prettierrc.json", ".prettierignore", "package.json", "pnpm-lock.yaml"])(
  "reads every file when %s changed, also when it was deleted",
  (file) => {
    expect(paths({ changed: () => [...changed, file], checkable: () => changed })).toEqual(["."]);
  },
);
