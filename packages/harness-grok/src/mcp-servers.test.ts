import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeEngineCommand } from "@opensteer/harness/test-support/engine-command";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GrokHarnessDriver } from "./grok-driver.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-mcp-servers-"));
});
afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

const context = () => ({
  config: {},
  environment: { HOME: directory, PATH: process.env.PATH ?? "" },
  providerState: {
    continuationKey: "test",
    kind: "ambient" as const,
    privateStateRoot: directory,
    providerHomeDirectory: undefined,
    store: { directory, id: "test" },
  },
  signal: AbortSignal.timeout(20_000),
  sourceId: "grok",
  workingDirectory: directory,
});

/** As Grok 1.0.116 answers. */
const report = {
  servers: [
    {
      checks: [
        { detail: "0.0s", label: "server started", passed: true },
        { detail: "Send message error Transport", label: "needs sign-in", passed: false },
      ],
      healthy: false,
      name: "service",
      source: "config",
    },
    {
      checks: [
        { detail: "/usr/bin/node", label: "command found", passed: true },
        {
          detail: "connection closed: initialize response",
          label: "handshake failed",
          passed: false,
        },
      ],
      healthy: false,
      name: "broken",
      source: "config",
    },
    {
      checks: [
        { detail: "protocol 2025-11-25", label: "handshake OK", passed: true },
        { label: "1 tools discovered", passed: true },
      ],
      healthy: true,
      name: "notes",
      source: "config",
    },
    {
      checks: [{ label: "server timed out", passed: false }],
      healthy: false,
      name: "silent",
      source: "config",
    },
  ],
};

it("says what the doctor found of each server, none of which one session can leave out", async () => {
  const executable = await writeEngineCommand(directory, {
    "mcp doctor --json": { exit: 1, json: report },
    "mcp login notes": { text: "Already signed in" },
  });
  const { mcpServers } = new GrokHarnessDriver({ executable });
  expect(await mcpServers.list(context(), ["notes"])).toEqual([
    { fixed: true, name: "service", status: "sign-in", title: "service" },
    {
      detail: "connection closed: initialize response",
      fixed: true,
      name: "broken",
      status: "failed",
      title: "broken",
    },
    { fixed: true, name: "notes", status: "on", title: "notes" },
    { detail: "server timed out", fixed: true, name: "silent", status: "failed", title: "silent" },
  ]);
  expect(await mcpServers.signIn(context(), "notes")).toEqual({ status: "ready" });
});
