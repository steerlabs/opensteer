import type { HostClient, HostSnapshot } from "@opensteer/client/host";

/**
 * A Mac learns from the account's list that Opensteer switches to it, and reads that list on its
 * own only now and then. Its app sees any switch at once, wherever it was pressed: so it reads the
 * list as soon as one to a Mac has begun, and the files start to come over.
 */
export function followSwitchToAMac(
  client: Pick<HostClient, "getSnapshot" | "subscribe">,
  readList: () => Promise<void>,
): () => void {
  let begun = false;
  const look = () => {
    const before = begun;
    begun = copiesToAMac(client.getSnapshot());
    if (begun && !before) void readList().catch(() => undefined);
  };
  look();
  return client.subscribe(look);
}

function copiesToAMac({ mainComputer }: Pick<HostSnapshot, "mainComputer">): boolean {
  return mainComputer?.target?.kind === "mac" && mainComputer.change?.step === "backing-up";
}
