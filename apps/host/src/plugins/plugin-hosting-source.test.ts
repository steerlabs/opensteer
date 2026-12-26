import { AppIdSchema, createId, type ComputerFolder } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@opensteer/database", async (importOriginal) => {
  const original = await importOriginal<typeof import("@opensteer/database")>();
  return {
    ...original,
    admitExecution: vi.fn(async () => ({})),
    admitPluginHomeSource: vi.fn(async () => ({ answer: "now" })),
  };
});

import { PluginHosting } from "./plugin-hosting.js";

function fixture(input: {
  readonly agentHome: ComputerFolder;
  readonly folder: ComputerFolder | string;
  readonly sourceOnTarget: boolean;
}) {
  const ownerId = createId("user");
  const pluginId = AppIdSchema.parse(`app_${crypto.randomUUID()}`);
  const collectSources = vi.fn(async () => [
    { path: "index.js", content: Buffer.from("console.log('ok');"), mode: 0o644 },
  ]);
  const selectChain = {
    select: () => selectChain,
    selectAll: () => selectChain,
    where: () => selectChain,
    executeTakeFirst: async () => undefined,
  };
  const hosting = new PluginHosting({
    dataDirectory: "/tmp/opensteer-hosting-test",
    plugins: {
      get: async () => ({
        id: pluginId,
        ownerId,
        name: "Local App",
        source: { origin: "package" },
        latestVersion: 1,
        activeVersion: 1,
        hosted: null,
        version: {
          version: 1,
          pageSource: "server",
          pages: null,
          server: {
            kind: "start",
            spec: {
              folder: input.folder,
              command: "node index.js",
              ...(input.sourceOnTarget ? { sourceOnTarget: true } : {}),
            },
          },
        },
      }),
    } as never,
    hosting: {
      database: {
        selectFrom: () => selectChain,
      },
      access: async () => [],
    } as never,
    pages: { entries: async () => [] },
    collectSources,
    agentHome: async () => input.agentHome,
    changed: () => {},
    hostedApps: { blocker: async () => null } as never,
  });
  return { hosting, ownerId, pluginId, collectSources };
}

describe("PluginHosting in-place server source sharing", () => {
  const mainComputer = createId("runner");
  const otherComputer = createId("runner");
  const agentHome: ComputerFolder = { computerId: mainComputer, path: "/Users/person/Opensteer" };

  it("previews a relative source on the present computer using its path rules", async () => {
    const current = { computerId: otherComputer, path: "C:\\Home" };
    const { hosting, ownerId, pluginId, collectSources } = fixture({
      agentHome: current,
      folder: "apps/notes",
      sourceOnTarget: false,
    });
    await hosting.inspect(
      { kind: "person", ownerId },
      { type: "plugins.hosted.inspect", idempotencyKey: "inspect", pluginId, previewVersion: 1 },
    );
    expect(collectSources).toHaveBeenCalledWith({
      agentHome: current,
      folder: { ...current, path: "C:\\Home\\apps\\notes" },
    });
  });

  it("snapshots a sourceOnTarget server whose folder lives inside Agent home", async () => {
    const folder: ComputerFolder = {
      computerId: mainComputer,
      path: "/Users/person/Opensteer/Workspaces/main/todo-app",
    };
    const { hosting, ownerId, pluginId, collectSources } = fixture({
      agentHome,
      folder,
      sourceOnTarget: true,
    });
    const inspected = await hosting.inspect(
      { kind: "person", ownerId },
      { type: "plugins.hosted.inspect", idempotencyKey: "inspect", pluginId, previewVersion: 1 },
    );
    expect(collectSources).toHaveBeenCalledWith({ agentHome, folder });
    expect(inspected.preview).toMatchObject({
      version: 1,
      kind: "server",
      sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(inspected.preview?.archiveBytes).toBeGreaterThan(0);
  });

  it.each([true, false])(
    "asks for a fresh source outside Agent home (sourceOnTarget %s)",
    async (sourceOnTarget) => {
      for (const folder of [
        { computerId: mainComputer, path: "/Users/person/Developer/outside-app" },
        { computerId: otherComputer, path: "/Users/person/Opensteer/Workspaces/main/todo-app" },
      ]) {
        const { hosting, ownerId, pluginId, collectSources } = fixture({
          agentHome,
          folder,
          sourceOnTarget,
        });
        await expect(
          hosting.inspect(
            { kind: "person", ownerId },
            {
              type: "plugins.hosted.inspect",
              idempotencyKey: "inspect",
              pluginId,
              previewVersion: 1,
            },
          ),
        ).rejects.toMatchObject({ code: "conflict", reason: "source-required" });
        expect(collectSources).not.toHaveBeenCalled();
      }
    },
  );
});
