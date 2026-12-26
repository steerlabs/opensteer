import {
  verifyAccessEndpoint,
  CapabilityVerificationError,
  HostVersionMismatchError,
} from "@opensteer/client/connections";
import type { BrowserHostClientOptions } from "./browser-host-client.js";

/** The Home this browser last verified at its address: the one name everything kept here goes by. */
const lastVerified = "opensteer:home-key:v1";
function remembered(): string | undefined {
  try {
    return globalThis.localStorage.getItem(lastVerified) ?? undefined;
  } catch {
    return undefined;
  }
}
type Verified = Awaited<ReturnType<typeof verifyAccessEndpoint>>;
const homeKey = ({ discovery, discoveryEnvelope }: Verified) =>
  JSON.stringify([discovery.hostInstanceId, discoveryEnvelope.publicKey.spki]);
function remember(verified: Verified): void {
  try {
    globalThis.localStorage.setItem(lastVerified, homeKey(verified));
  } catch {
    // Without it a page that cannot verify the Home goes by the address.
  }
}

export function browserHostAccess(origin: string) {
  const verify = async (previous?: Verified) => {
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
    remember(next);
    return next;
  };
  // A move keeps the browser origin. Pin the outbox to the verified Home for this page,
  // so a new login at the same Home never looks like a move.
  // Where it cannot be verified just now, it is still the one verified last.
  let verified: Verified | undefined;
  const discovery = verify().then(
    (first) => {
      verified = first;
      return homeKey(first);
    },
    () => remembered(),
  );
  return {
    discovery,
    currentApiVersion: () => verified?.currentApiVersion,
    capabilities: async (options) => {
      await discovery;
      if (!verified || options?.revalidate) verified = await verify(verified);
      return verified.capabilities;
    },
  } satisfies BrowserHostClientOptions;
}
