import type { MockHostClient } from "@opensteer/client/mock";
import { expect, vi } from "vitest";

/**
 * The Home as a freshly started app has it while the Home is off: its connection says so, nothing
 * of it was read, and the calls named in `calls` fail. `back` turns it on.
 */
export function homeOff(
  host: MockHostClient,
  ...calls: readonly (keyof MockHostClient["rpc"])[]
): { readonly back: () => Promise<void> } {
  const { connection } = host;
  let off = true;
  for (const name of calls) {
    const call = host.rpc[name] as (...input: unknown[]) => Promise<unknown>;
    Object.defineProperty(host.rpc, name, {
      configurable: true,
      value: (...input: unknown[]) =>
        off ? Promise.reject(new Error("Network request failed")) : call(...input),
    });
  }
  connection.stop();
  const reached = vi.spyOn(connection, "getSnapshot").mockReturnValue({
    ...connection.getSnapshot(),
    phase: "connecting",
    showInterruption: true,
  });
  const listed = vi.spyOn(host, "getSnapshot").mockReturnValue({
    ...host.getSnapshot(),
    machines: [],
    loadedResources: [],
  });
  return {
    back: async () => {
      off = false;
      reached.mockRestore();
      listed.mockRestore();
      connection.start();
      await vi.waitFor(() =>
        expect(connection.getSnapshot().phase, "the Home never came back").toBe("ready"),
      );
    },
  };
}
