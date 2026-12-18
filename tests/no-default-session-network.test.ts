import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { isDesktopMainProcessPath } from "../tooling/oxlint-plugin-opensteer/index.mjs";

const rule = "no-default-session-network";

/** [label, source, allowed] for a desktop main-process file. */
const cases = [
  // The shipped bug: the Beta resolver read GitHub through the window's session.
  [
    "net.fetch",
    'import { net } from "electron"; export const f = (u: string) => net.fetch(u);',
    false,
  ],
  [
    "aliased net.fetch",
    'import { net as electronNet } from "electron"; export const r = electronNet.fetch("https://x.example");',
    false,
  ],
  [
    "namespace import",
    'import * as electron from "electron"; export const r = electron.net.fetch("https://x.example");',
    false,
  ],
  [
    "default import",
    'import electron from "electron"; export const r = electron.net.fetch("https://x.example");',
    false,
  ],
  [
    "net.fetch reference",
    'import { net } from "electron"; export const transport = net.fetch;',
    false,
  ],
  [
    "defaultSession.fetch",
    'import { session } from "electron"; export const r = session.defaultSession.fetch("https://x.example");',
    false,
  ],
  [
    "session-less net.request",
    'import { net } from "electron"; export const r = net.request("https://x.example");',
    false,
  ],
  [
    "net.request options without a session",
    'import { net } from "electron"; export const r = net.request({ url: "https://x.example" });',
    false,
  ],
  [
    "session-less net.WebSocket",
    'import { net } from "electron"; export const s = new net.WebSocket("wss://x.example");',
    false,
  ],
  // Naming the default session outright is no session of its own.
  [
    "net.request on the default session",
    'import { net, session } from "electron"; export const r = net.request({ url: "https://x.example", session: session.defaultSession });',
    false,
  ],
  [
    "net.WebSocket on the default session",
    'import { net, session } from "electron"; export const s = new net.WebSocket("wss://x.example", { session: session.defaultSession });',
    false,
  ],
  [
    "net.request on the default partition",
    'import { net } from "electron"; export const r = net.request({ url: "https://x.example", partition: "" });',
    false,
  ],
  [
    "the default session through a local",
    'import { net, session } from "electron"; const shared = session.defaultSession; export const r = net.request({ url: "https://x.example", session: shared });',
    false,
  ],
  [
    "the default session's fetch through a local",
    'import { session } from "electron"; const shared = session.defaultSession; export const r = shared.fetch("https://x.example");',
    false,
  ],

  // Allowed: a dedicated session, or no request at all.
  [
    "net.request on its own session",
    'import { net, session } from "electron"; export const r = net.request({ url: "https://x.example", session: session.fromPartition("own") });',
    true,
  ],
  [
    "net.request on its own partition",
    'import { net } from "electron"; export const r = net.request({ url: "https://x.example", partition: "own" });',
    true,
  ],
  [
    "net.WebSocket on its own session",
    'import { net, session } from "electron"; export const s = new net.WebSocket("wss://x.example", { session: session.fromPartition("own") });',
    true,
  ],
  [
    "a dedicated session's fetch",
    'import { session } from "electron"; export const r = session.fromPartition("own").fetch("https://x.example");',
    true,
  ],
  ["net.isOnline", 'import { net } from "electron"; export const online = net.isOnline();', true],
  [
    "a local net",
    'const net = { fetch: (u: string) => u }; export const r = net.fetch("https://x.example");',
    true,
  ],
  [
    "Node's net module",
    'import * as net from "node:net"; export const s = net.createServer();',
    true,
  ],
] as const;

it("refuses default-session requests in desktop main-process code through the shipped oxlint loader", () => {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-default-session-lint-"));
  try {
    const virtual: Record<string, string> = {};
    const files = cases.map(([, source], index) => {
      const file = join(directory, `case-${index}.ts`);
      writeFileSync(file, source);
      virtual[file] = resolve(`apps/desktop/src/app/example-${index}.ts`);
      return file;
    });
    const scopes = [
      ["apps/desktop/src/app/desktop-updater.ts", false],
      ["apps/desktop/src/main.ts", false],
      ["apps/desktop/src/app/desktop-updater.test.ts", true],
      ["apps/desktop/src/test-support/electron-contract-fake.ts", true],
      ["apps/desktop/scripts/electron-update-network-smoke.ts", true],
      ["apps/runner/src/main.ts", true],
    ] as const;
    const scopeFiles = scopes.map(([path], index) => {
      const file = join(directory, `scope-${index}.ts`);
      writeFileSync(
        file,
        'import { net } from "electron"; export const r = net.fetch("https://x");',
      );
      virtual[file] = resolve(path);
      return file;
    });
    const map = join(directory, "virtual.json");
    writeFileSync(map, JSON.stringify(virtual));
    // Lint each file as though it sat at its virtual path, since the rule is scoped by path.
    const wrapper = join(directory, "wrapper-plugin.mjs");
    writeFileSync(
      wrapper,
      [
        'import { readFileSync } from "node:fs";',
        `import plugin from ${JSON.stringify(pathToFileURL(resolve("tooling/oxlint-plugin-opensteer/index.mjs")).href)};`,
        `const map = JSON.parse(readFileSync(${JSON.stringify(map)}, "utf8"));`,
        `const inner = plugin.rules[${JSON.stringify(rule)}];`,
        "export default {",
        '  meta: { name: "opensteer" },',
        "  rules: {",
        `    ${JSON.stringify(rule)}: {`,
        "      meta: inner.meta,",
        "      create(context) {",
        "        const filename = map[context.filename] ?? context.filename;",
        "        return inner.create(Object.create(context, { filename: { value: filename } }));",
        "      },",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );
    const config = join(directory, ".oxlintrc.json");
    writeFileSync(
      config,
      JSON.stringify({
        jsPlugins: [{ name: "opensteer", specifier: wrapper }],
        rules: { [`opensteer/${rule}`]: "error" },
      }),
    );
    const result = spawnSync(
      resolve("node_modules/.bin/oxlint"),
      ["--config", config, "--format", "json", ...files, ...scopeFiles],
      { encoding: "utf8" },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    const diagnostics = JSON.parse(result.stdout).diagnostics as {
      filename: string;
      code: string;
    }[];
    const flagged = (file: string) =>
      diagnostics.some((d) => d.filename === file && d.code === `opensteer(${rule})`);
    cases.forEach(([label, , allowed], index) => {
      expect.soft(flagged(files[index]!), label).toBe(!allowed);
    });
    scopes.forEach(([path, exempt], index) => {
      expect.soft(flagged(scopeFiles[index]!), path).toBe(!exempt);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("checks desktop main-process sources and leaves tests and smokes alone", () => {
  expect(isDesktopMainProcessPath("apps/desktop/src/app/insider-release.ts")).toBe(true);
  expect(isDesktopMainProcessPath("apps/desktop/src/app/insider-release.test.ts")).toBe(false);
  expect(isDesktopMainProcessPath("apps/desktop/src/test-support/electron-contract-fake.ts")).toBe(
    false,
  );
  expect(isDesktopMainProcessPath("apps/desktop/scripts/electron-browser-smoke.ts")).toBe(false);
});
