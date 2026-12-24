import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeEngineCommand } from "@opensteer/harness/test-support/engine-command";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AcpAgentDriver } from "./driver.js";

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
  sourceId: "fx",
  workingDirectory: directory,
});

it("asks fx after each server of the profile, and offers none for other agents", async () => {
  const listed = (name: string, source = "profile") => ({ name, source, status: "idle" });
  const executable = await writeEngineCommand(directory, {
    "mcp list --json": {
      json: {
        servers: [
          listed("notes"),
          listed("broken"),
          listed("service"),
          listed("shared", "project"),
        ],
      },
    },
    "mcp login --no-browser notes": { text: "Signed in to notes." },
    "mcp show broken --json": {
      exit: 1,
      json: { error: "its process exited with code 1", name: "broken", status: "retrying" },
    },
    "mcp show notes --json": { json: { error: null, name: "notes", status: "ready" } },
    "mcp show service --json": {
      exit: 1,
      json: { error: null, name: "service", status: "needs_login" },
    },
  });
  const { mcpServers } = new AcpAgentDriver({ executable, kind: "fx" });
  expect(await mcpServers!.list(context(), [])).toEqual([
    { fixed: true, name: "notes", status: "on", title: "notes" },
    {
      detail: "its process exited with code 1",
      fixed: true,
      name: "broken",
      status: "failed",
      title: "broken",
    },
    { fixed: true, name: "service", status: "sign-in", title: "service" },
  ]);
  expect(await mcpServers!.signIn(context(), "notes")).toEqual({ status: "ready" });
  expect(new AcpAgentDriver({ executable, kind: "kiro" }).mcpServers).toBeUndefined();
});
