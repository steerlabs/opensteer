import { allowsPlaintextRunnerTransport, type RuntimeMode } from "@opensteer/core";

export interface RunnerTransportPolicy {
  readonly hostOrigin: URL;
  readonly mode: RuntimeMode;
}

/** Validates the transport once at each Runner application's environment boundary. */
export function validateRunnerTransport(policy: RunnerTransportPolicy): void {
  const url = policy.hostOrigin;
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash
  ) {
    throw new Error("Runner Host URL must be an HTTP origin without credentials");
  }
  if (url.protocol !== "https:" && !allowsPlaintextRunnerTransport(policy.mode, url)) {
    throw new Error("Runner Host URL must use HTTPS outside loopback in production");
  }
}
