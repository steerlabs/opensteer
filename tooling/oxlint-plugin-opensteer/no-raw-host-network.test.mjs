import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isRunnerRawNetworkCheckedPath, runnerRawNetworkAllowlist } from "./index.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const pluginUrl = pathToFileURL(resolve(root, "tooling/oxlint-plugin-opensteer/index.mjs")).href;

const astCases = [
  // Banned: global fetch & globalThis.fetch
  ["global fetch call", 'await fetch("https://host.example/x");', false],
  ["globalThis.fetch call", 'await globalThis.fetch("https://host.example/x");', false],
  ["globalThis.fetch reference", "export const fn = globalThis.fetch;", false],
  ['globalThis["fetch"] access', 'export const fn = globalThis["fetch"];', false],

  // Banned: new WebSocket(...)
  ["global new WebSocket", 'export const ws = new WebSocket("wss://host.example/ws");', false],
  [
    "globalThis.WebSocket",
    'export const ws = new globalThis.WebSocket("wss://host.example/ws");',
    false,
  ],
  [
    "ws default import new WebSocket",
    'import WebSocket from "ws"; export const ws = new WebSocket("wss://host.example/ws");',
    false,
  ],
  [
    "ws aliased default import",
    'import Ws from "ws"; export const ws = new Ws("wss://host.example/ws");',
    false,
  ],
  [
    "ws named import new WebSocket",
    'import { WebSocket } from "ws"; export const ws = new WebSocket("wss://host.example/ws");',
    false,
  ],
  [
    "ws aliased named import",
    'import { WebSocket as Ws } from "ws"; export const ws = new Ws("wss://host.example/ws");',
    false,
  ],
  [
    "ws namespace import",
    'import * as ws from "ws"; export const s = new ws.WebSocket("wss://host.example/ws");',
    false,
  ],

  // Banned: request from node:http / node:https / http / https
  [
    "node:http named request",
    'import { request } from "node:http"; export const r = request;',
    false,
  ],
  [
    "node:https aliased request",
    'import { request as httpsRequest } from "node:https"; export const r = httpsRequest;',
    false,
  ],
  ["http named request", 'import { request } from "http"; export const r = request;', false],
  ["https named request", 'import { request } from "https"; export const r = request;', false],
  [
    "node:http default .request",
    'import http from "node:http"; export const r = http.request("http://host.example");',
    false,
  ],
  [
    "node:https namespace .request",
    'import * as https from "node:https"; export const r = https.request("https://host.example");',
    false,
  ],

  // Banned: undici
  ["undici named import", 'import { Agent } from "undici"; export const a = Agent;', false],
  ["undici side-effect import", 'import "undici";', false],
  [
    "undici subpath import",
    'import { fetch as uFetch } from "undici/index.js"; export { uFetch };',
    false,
  ],
  ["undici dynamic import", 'export const load = () => import("undici");', false],

  // Allowed: HostTransport, WebSocketServer, createServer, WebSocket constants/types, shadowed local
  [
    "HostTransport calls",
    'export async function run(host: any) { await host.fetch("/v1/x"); await host.request("/v1/y"); return host.webSocket("/v1/z"); }',
    true,
  ],
  [
    "node:http createServer and types",
    'import { createServer, type IncomingMessage, type ServerResponse } from "node:http"; export const s = createServer((_req: IncomingMessage, res: ServerResponse) => res.end());',
    true,
  ],
  [
    "node:https createServer",
    'import { createServer } from "node:https"; export const s = createServer(() => {});',
    true,
  ],
  [
    "WebSocketServer and WebSocket.OPEN",
    'import WebSocket, { WebSocketServer } from "ws"; export const wss = new WebSocketServer({ noServer: true }); export const isOpen = (s: WebSocket) => s.readyState === WebSocket.OPEN;',
    true,
  ],
  [
    "shadowed local fetch parameter",
    'export function call(fetch: (url: string) => void) { fetch("https://host.example"); }',
    true,
  ],
];

test("enforces opensteer/no-raw-host-network through the shipped oxlint parser and plugin loader", () => {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-raw-network-lint-"));
  try {
    const virtualMap = {};
    const files = astCases.map((entry, index) => {
      const file = join(directory, `case-${index}.ts`);
      writeFileSync(file, entry[1]);
      virtualMap[file] = resolve(root, `apps/runner/src/example-${index}.ts`);
      return file;
    });

    const scopeCases = [
      ["apps/runner/src/runtime/desktop-control.ts", true],
      ["apps/runner/src/computer-apps/computer-use-bridge-client.ts", true],
      ["apps/runner/src/computer-apps/computer-use-handler.ts", true],
      ["apps/runner/src/other/desktop-control.ts", false],
      ["apps/runner/src/foo.test.ts", true],
      ["apps/runner/src/foo.test-support.ts", true],
      ["apps/runner/src/test-fixtures/helper.ts", true],
      ["apps/runner/src/nested/test-fixtures/helper.ts", true],
      ["packages/runner-client/src/host-transport.ts", true],
      ["apps/host/src/main.ts", true],
    ];
    const scopeFiles = scopeCases.map(([virtualPath], index) => {
      const file = join(directory, `scope-${index}.ts`);
      writeFileSync(file, 'await fetch("https://host.example/x");');
      virtualMap[file] = resolve(root, virtualPath);
      return file;
    });

    const mapPath = join(directory, "virtual-map.json");
    writeFileSync(mapPath, JSON.stringify(virtualMap));

    const wrapperPath = join(directory, "wrapper-plugin.mjs");
    writeFileSync(
      wrapperPath,
      [
        'import { readFileSync } from "node:fs";',
        `import plugin from ${JSON.stringify(pluginUrl)};`,
        `const map = JSON.parse(readFileSync(${JSON.stringify(mapPath)}, "utf8"));`,
        'const inner = plugin.rules["no-raw-host-network"];',
        "export default {",
        '  meta: { name: "opensteer" },',
        "  rules: {",
        '    "no-raw-host-network": {',
        "      meta: inner.meta,",
        "      create(context) {",
        "        const mapped = map[context.filename] ?? context.filename;",
        "        return inner.create(Object.create(context, { filename: { value: mapped } }));",
        "      },",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const configPath = join(directory, ".oxlintrc.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        jsPlugins: [{ name: "opensteer", specifier: wrapperPath }],
        rules: { "opensteer/no-raw-host-network": "error" },
      }),
    );

    const result = spawnSync(
      resolve(root, "node_modules/.bin/oxlint"),
      ["--config", configPath, "--format", "json", ...files, ...scopeFiles],
      { encoding: "utf8" },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, `Unexpected oxlint output: ${result.stdout}\n${result.stderr}`);

    const diagnostics = JSON.parse(result.stdout).diagnostics;
    astCases.forEach(([label, , valid], index) => {
      const found = diagnostics.some(
        (d) => d.filename === files[index] && d.code === "opensteer(no-raw-host-network)",
      );
      assert.equal(found, !valid, `AST case failed: ${label}`);
    });
    scopeCases.forEach(([virtualPath, exempt], index) => {
      const found = diagnostics.some(
        (d) => d.filename === scopeFiles[index] && d.code === "opensteer(no-raw-host-network)",
      );
      assert.equal(found, !exempt, `Scope case failed: ${virtualPath}`);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("allowlists exactly the four loopback desktop/bridge files", () => {
  assert.deepEqual([...runnerRawNetworkAllowlist].sort(), [
    "apps/runner/src/computer-apps/computer-use-bridge-client.ts",
    "apps/runner/src/computer-apps/computer-use-handler.ts",
    "apps/runner/src/computer-apps/plugin-app-session.ts",
    "apps/runner/src/runtime/desktop-control.ts",
  ]);
  for (const allowed of runnerRawNetworkAllowlist) {
    assert.equal(isRunnerRawNetworkCheckedPath(allowed), false);
  }
  assert.equal(isRunnerRawNetworkCheckedPath("apps/runner/src/host/host-connection.ts"), true);
});
