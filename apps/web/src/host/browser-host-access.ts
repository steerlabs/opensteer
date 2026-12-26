import {
  verifyAccessEndpoint,
  CapabilityVerificationError,
  HostVersionMismatchError,
} from "@opensteer/client/connections";
import type { BrowserHostClientOptions } from "./browser-host-client.js";

export async function browserHostAccess(origin: string) {
  const verify = async (previous?: Awaited<ReturnType<typeof verifyAccessEndpoint>>) => {
    const next = await verifyAccessEndpoint({
      // A remote page uses an access route while its Home retains its loopback origin.
      kind: "direct",
      origin,
      ...(previous ? { expectedDiscovery: previous.discovery } : {}),
    }).catch((error: unknown) => {
      if (error instanceof HostVersionMismatchError) throw error;
      throw new CapabilityVerificationError("unreachable");
    });
    if (
      previous &&
      previous.discoveryEnvelope.publicKey.spki !== next.discoveryEnvelope.publicKey.spki
    )
      throw new CapabilityVerificationError("identity-mismatch");
    return next;
  };
  // A move keeps the browser origin. Pin the outbox to the verified Home for this page,
  // so a new login at the same Home never looks like a move.
  let verified = await verify().catch(() => undefined);
  return {
    ...(verified
      ? {
          authorityKey: JSON.stringify([
            verified.discovery.hostInstanceId,
            verified.discoveryEnvelope.publicKey.spki,
          ]),
        }
      : {}),
    currentApiVersion: () => verified?.currentApiVersion,
    capabilities: async (options) => {
      if (!verified || options?.revalidate) verified = await verify(verified);
      return verified.capabilities;
    },
  } satisfies BrowserHostClientOptions;
}
