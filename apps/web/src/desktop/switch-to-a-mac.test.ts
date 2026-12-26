import type { HostSnapshot } from "@opensteer/client/host";
import { mockMainComputerStatus } from "@opensteer/client/mock";
import { expect, it, vi } from "vitest";
import { followSwitchToAMac } from "./switch-to-a-mac.js";

function home() {
  let mainComputer: HostSnapshot["mainComputer"] = mockMainComputerStatus("ok");
  const heard = new Set<() => void>();
  return {
    client: {
      getSnapshot: () => ({ mainComputer }) as HostSnapshot,
      subscribe: (listener: () => void) => {
        heard.add(listener);
        return () => heard.delete(listener);
      },
    } as unknown as Parameters<typeof followSwitchToAMac>[0],
    says(next: HostSnapshot["mainComputer"]) {
      mainComputer = next;
      for (const listener of heard) listener();
    },
  };
}

it("reads the account's list once for each switch to a Mac, however far it is", async () => {
  const { client, says } = home();
  const read = vi.fn(async () => {
    throw new Error("Offline");
  });
  const stop = followSwitchToAMac(client, read);
  expect(read).not.toHaveBeenCalled();
  says(mockMainComputerStatus("moving"));
  says(mockMainComputerStatus("moving-copying"));
  says(mockMainComputerStatus("moving-copying"));
  expect(read).toHaveBeenCalledOnce();
  says(mockMainComputerStatus("ok"));
  says(mockMainComputerStatus("moving-copying"));
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  says(mockMainComputerStatus("ok"));
  says(mockMainComputerStatus("moving-copying"));
  expect(read).toHaveBeenCalledTimes(2);
});

it("leaves the list alone while a Cloud Computer is the one to take over", () => {
  const { client, says } = home();
  const read = vi.fn(async () => undefined);
  followSwitchToAMac(client, read);
  says({ ...mockMainComputerStatus("moving-copying"), target: { kind: "cloud-computer" } });
  expect(read).not.toHaveBeenCalled();
});
