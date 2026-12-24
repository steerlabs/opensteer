import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { unreleasablePlugins } from "./release-plugins.mjs";

const sha256 = "a".repeat(64);
const mac = (id, launch = {}) => ({
  entry: { id },
  document: {
    server: {
      launch: {
        bundleId: `com.opensteer.plugin.${id}`,
        url: `https://catalog.opensteer.com/blobs/${sha256}.zip`,
        sha256,
        ...launch,
      },
    },
  },
});
const suggestions = { entry: { id: "suggestions" }, document: { files: [] } };

test("releases only built Mac plugins and a Host that knows the catalog's key", () => {
  const plugins = [suggestions, mac("apple-messages")];
  assert.deepEqual(unreleasablePlugins({ plugins }, ["key"]), []);
  const problems = unreleasablePlugins(
    { plugins: [...plugins, { ...mac("apple-notes"), fixture: true }] },
    [],
  );
  assert.equal(problems.length, 2);
  assert.match(problems[0], /apple-notes:/u);
  assert.match(problems[1], /catalog-keys\.json is empty/u);
});

test("refuses a development build, another plugin's app and one served from elsewhere", () => {
  for (const launch of [
    { bundleId: "com.opensteer.plugin.apple-calendar-dev" },
    { bundleId: "com.opensteer.plugin.apple-contacts" },
    { url: `http://127.0.0.1:8080/blobs/${sha256}.zip` },
    { url: `https://catalog.opensteer.com/blobs/${"b".repeat(64)}.zip` },
  ]) {
    const plugins = [suggestions, mac("apple-calendar", launch), mac("apple-messages")];
    const problems = unreleasablePlugins({ plugins }, ["key"]);
    assert.equal(problems.length, 1, JSON.stringify(launch));
    assert.match(problems[0], /the released app of apple-calendar:/u);
  }
});

test("knows a released app as the lock's own script writes one", () => {
  const lock = JSON.parse(
    readFileSync(new URL("../../plugins/defaults.lock.json", import.meta.url), "utf8"),
  );
  const plugins = lock.plugins.map(({ entry, document }) => ({ entry, document }));
  assert.deepEqual(unreleasablePlugins({ plugins }, ["key"]), []);
});
