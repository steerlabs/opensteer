import { expect, it, vi } from "vitest";
import { agentToolHandlers, type ToolCall } from "./index.js";

// Failure mode: a plugin tool changes the Home beside the command door, so no admission and no
// attempt row stand before its effect (rule 2).
it("sends each plugin change through the command door, as the command the person sends", async () => {
  const opensteer_command = vi.fn(async (_call: { input: unknown }) => ({ status: "done" }));
  const handlers = agentToolHandlers({
    administration: {} as never,
    product: { useDoor: () => {} } as never,
    devices: {} as never,
    triggers: {} as never,
    tabs: {} as never,
    commands: {
      opensteer_command,
      opensteer_commands: vi.fn(),
      opensteer_state: vi.fn(),
    } as never,
  });
  const call = <T>(input: T) =>
    ({ input, caller: {}, operationKey: "op" }) as never as ToolCall<never>;
  await handlers.opensteer_plugin_remove!(call({ pluginId: "board" }) as never);
  await handlers.opensteer_plugin_activate!(call({ pluginId: "board", version: 2 }) as never);
  await handlers.opensteer_plugin_start!(call({ pluginId: "board", deviceId: "laptop" }) as never);
  await handlers.opensteer_plugin_stop!(call({ pluginId: "board", deviceId: "laptop" }) as never);
  expect(opensteer_command.mock.calls.map(([c]) => c.input)).toEqual([
    { command: { type: "plugins.remove", pluginId: "board" } },
    { command: { type: "plugins.version.activate", pluginId: "board", version: 2 } },
    { command: { type: "plugins.server.start", pluginId: "board", deviceId: "laptop" } },
    { command: { type: "plugins.server.stop", pluginId: "board", deviceId: "laptop" } },
  ]);
});
