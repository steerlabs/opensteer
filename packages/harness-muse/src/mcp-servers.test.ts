import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeEngineCommand } from "@opensteer/harness/test-support/engine-command";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MuseHarnessDriver } from "./muse-driver.js";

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
  sourceId: "muse",
  workingDirectory: directory,
});

it("names the servers of the person's own settings and what they need", async () => {
  /** As Muse Code 1.5.1 answers. */
  const server = { args: [], enabled: true, source: "user", status: "enabled", type: "stdio" };
  const executable = await writeEngineCommand(directory, {
    "mcp list --user --json": {
      json: {
        servers: [
          { ...server, auth: "none", name: "notes" },
          { ...server, auth: "logged-out", name: "service" },
          { ...server, auth: "logged-in", name: "other" },
          { ...server, auth: "none", enabled: false, name: "resting", status: "disabled" },
        ],
      },
    },
    "mcp login other": { text: "Logged in to MCP server `other`." },
  });
  const { mcpServers } = new MuseHarnessDriver({ executable });
  expect(await mcpServers.list(context(), [])).toEqual([
    { fixed: true, name: "notes", status: "on", title: "notes" },
    { fixed: true, name: "service", status: "sign-in", title: "service" },
    { fixed: true, name: "other", status: "on", title: "other" },
  ]);
  expect(await mcpServers.signIn(context(), "other")).toEqual({ status: "ready" });
});
