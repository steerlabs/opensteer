import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkStableApi } from "./ci-stable-api.mjs";

void test("the released API record names the latest published Stable, selected numerically, with no insider fallback", () => {
  const root = mkdtempSync(path.join(tmpdir(), "stable-api-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  const authority = path.join(root, "packages/deployment-authority/src/authority.ts");
  const write = (current, minimum) =>
    writeFileSync(
      authority,
      `export const hostApiVersion = ${current};\n` +
        (minimum === undefined ? "" : `export const minimumHostApiVersion = ${minimum};\n`),
    );
  const stable = (tag, minimum, current) => [
    { release: `Stable desktop (${tag})`, minimum, current },
    { release: "Beta desktop (v0.1.999-insider)", minimum: 90, current: 90 },
  ];
  try {
    git("init", "-b", "main");
    git("config", "user.name", "CI Test");
    git("config", "user.email", "ci@opensteer.invalid");
    git("config", "commit.gpgsign", "false");
    mkdirSync(path.dirname(authority), { recursive: true });
    write(57);
    git("add", ".");
    git("commit", "-m", "Stable 3");
    git("tag", "--no-sign", "desktop-v0.1.9");
    write(58);
    git("commit", "-am", "Stable 4");
    git("tag", "--no-sign", "desktop-v0.1.10");
    write(90, 90);
    git("commit", "-am", "new insider");
    git("tag", "--no-sign", "v0.1.999-insider");
    git("tag", "--no-sign", "desktop-v0.1.999-insider");
    // 0.1.10 sorts after 0.1.9, and a Stable from before the window serves one exact version.
    assert.deepEqual(checkStableApi(root, stable("desktop-v0.1.10", 58, 58)), {
      release: "Stable desktop (desktop-v0.1.10)",
      minimum: 58,
      current: 58,
    });
    assert.throws(
      () => checkStableApi(root, stable("desktop-v0.1.9", 57, 57)),
      /desktop-v0.1.10 is the live Stable desktop and serves API 58–58/,
    );
    // The tag's own source decides, not the tree being checked.
    write(91, 91);
    assert.throws(() => checkStableApi(root, stable("desktop-v0.1.10", 58, 91)), /API 58–58/);
    write(67, 66);
    git("commit", "-am", "Stable with a window");
    git("tag", "--no-sign", "desktop-v0.1.808");
    write(91, 91);
    assert.deepEqual(checkStableApi(root, stable("desktop-v0.1.808", 66, 67)).minimum, 66);
    // Publishing a new Stable makes the old record wrong until it is updated.
    git("commit", "-am", "next Stable");
    git("tag", "--no-sign", "desktop-v0.1.910");
    assert.throws(
      () => checkStableApi(root, stable("desktop-v0.1.808", 66, 67)),
      /desktop-v0.1.910 is the live Stable desktop and serves API 91–91/,
    );
    assert.equal(checkStableApi(root, stable("desktop-v0.1.910", 91, 91)).current, 91);
    // Exactly one Stable desktop entry.
    assert.throws(() => checkStableApi(root, []), /found \[\]/);
    assert.throws(
      () =>
        checkStableApi(root, [
          ...stable("desktop-v0.1.910", 91, 91),
          ...stable("desktop-v0.1.808", 66, 67),
        ]),
      /Record it/,
    );
    git("tag", "-d", "desktop-v0.1.9", "desktop-v0.1.808", "desktop-v0.1.910");
    writeFileSync(authority, "export const hostApiVersion = unknown;\n");
    git("commit", "-am", "unreadable");
    git("tag", "-f", "--no-sign", "desktop-v0.1.10");
    assert.throws(() => checkStableApi(root, []), /Cannot read/);
    git("tag", "-d", "desktop-v0.1.10");
    assert.throws(() => checkStableApi(root, []), /No published Stable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
