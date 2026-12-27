import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { accountWire, servingSource } from "./home-account.mjs";

test("new Home calls to Account have to join the release comparison", () => {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "apps/host/src", "packages", "deploy/home"],
    { encoding: "utf8" },
  ).split("\0");
  const missing = [];
  for (const file of files) {
    if (!/\.(?:[cm]?[jt]sx?|sh|py)$/u.test(file) || /\.test|test-support|\/tests?\//u.test(file))
      continue;
    if (
      accountWire.some((path) => file === path || file.startsWith(path + "/")) ||
      file === "deploy/home/common.sh"
    )
      continue;
    const source = readFileSync(file, "utf8");
    if (
      /\bask_account\b|\/v1\/(?:host|cloud-computers)\/|\/api\/auth\/jwks/u.test(source) ||
      (file.startsWith("apps/host/") &&
        /@opensteer\/control-plane-protocol|controlApiOrigin|accountOrigin|accounts\.opensteer\.com|personalAccountIssuer/u.test(
          source,
        ) &&
        /(?:\bfetch|\w+Fetch|https?\.request|new WebSocket)\s*\((?!`http:\/\/127\.0\.0\.1:)/u.test(
          source,
        ))
    )
      missing.push(file);
  }
  assert.deepEqual(missing, []);
});

test("one stale, mixed, missing or invalid Account answer defers the Home", async () => {
  const sha = "1".repeat(40);
  const answer = (source, status = 200) =>
    new Response('{"ok":true}', {
      status,
      headers: source ? { "Opensteer-Source-Revision": source } : {},
    });
  for (const [index, last] of [
    () => answer(sha),
    () => answer("2".repeat(40)),
    () => answer(),
    () => answer("unknown"),
    () => answer(sha, 503),
    () => {
      throw Error("lost");
    },
  ].entries()) {
    let calls = 0;
    const actual = await servingSource(
      async (url, init) => {
        assert.equal(new URL(url).origin, "https://accounts.opensteer.com");
        assert.equal(init.redirect, "error");
        return ++calls === 10 ? last() : answer(sha);
      },
      async () => {},
    );
    assert.equal(calls, 10);
    assert.equal(actual, index === 0 ? sha : undefined);
  }
});
