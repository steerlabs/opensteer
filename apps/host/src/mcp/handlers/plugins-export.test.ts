import { expect, it, vi } from "vitest";
import type { AgentCaller } from "../agent-caller.js";
import { PluginToolHandlers } from "./plugins.js";

const caller = { kind: "run", userId: "user_1" } as unknown as AgentCaller;
const stored = [
  { path: "index.ts", content: "export const app = 1;" },
  { path: "package.json", content: '{"dependencies":{"apps":"^2.0.0"}}' },
];

function exporter(hosted: typeof stored | undefined, allowed = true) {
  const order: string[] = [];
  const service = {
    export: vi.fn(async () => {
      order.push("engine export");
      return [{ path: "index.ts", content: "engine" }];
    }),
  };
  const exportFiles = vi.fn(
    async (
      _caller: unknown,
      _directory: string,
      _files: unknown,
      authorize: () => Promise<void>,
    ) => {
      await authorize();
      order.push("written");
    },
  );
  const handlers = new PluginToolHandlers({
    service,
    authority: {
      admit: () => ({ caller: "run", mode: "automatic" }),
      assert: vi.fn(async () => {
        if (!allowed) throw new Error("denied");
        order.push("authorized");
      }),
    },
    owner: () => ({
      hostSource: vi.fn(async () => {
        order.push("host source");
        return hosted;
      }),
    }),
    exportFiles,
  } as unknown as PluginToolHandlers["options"]);
  const run = (version?: number) =>
    handlers.export({
      caller,
      input: { pluginId: "p", directory: "draft", ...(version ? { version } : {}) },
      operationKey: "k",
    });
  return { run, service, exportFiles, order };
}

it("a host plugin exports the stored source of its version, authorized before it is read out", async () => {
  const { run, service, exportFiles, order } = exporter(stored);
  await expect(run(2)).resolves.toMatchObject({ directory: "draft", files: 2 });
  expect(service.export).not.toHaveBeenCalled();
  expect(exportFiles).toHaveBeenCalledWith(
    caller,
    "draft",
    { kind: "files", files: stored },
    expect.any(Function),
    undefined,
  );
  expect(order).toEqual(["authorized", "host source", "authorized", "written"]);
});

it("any other plugin exports through the engine as before", async () => {
  const { run, service, exportFiles, order } = exporter(undefined);
  await expect(run()).resolves.toMatchObject({ files: 1 });
  expect(service.export).toHaveBeenCalledOnce();
  expect(exportFiles.mock.calls[0]![2]).toEqual({
    kind: "files",
    files: [{ path: "index.ts", content: "engine" }],
  });
  expect(order).toEqual(["authorized", "host source", "engine export", "authorized", "written"]);
});

it("a denied export makes no source lookup in either runtime", async () => {
  const { run, service, exportFiles, order } = exporter(stored, false);
  await expect(run(2)).rejects.toThrow("denied");
  expect(order).toEqual([]);
  expect(service.export).not.toHaveBeenCalled();
  expect(exportFiles).not.toHaveBeenCalled();
});
