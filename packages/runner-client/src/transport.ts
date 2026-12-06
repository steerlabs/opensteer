import { allowsPlaintextRunnerTransport, type RuntimeMode } from "@opensteer/core";

export interface RunnerTransportPolicy {
  readonly hostOrigin: URL;
  readonly mode: RuntimeMode;
}

export interface RunnerWebSocketTransport {
  readonly url: URL;
}

export async function runnerHttpTransport(
  policy: RunnerTransportPolicy,
  path: string,
): Promise<RunnerWebSocketTransport> {
  validateRunnerTransport(policy);
  const url = new URL(path, policy.hostOrigin);
  if (url.origin !== policy.hostOrigin.origin)
    throw new Error("Runner HTTP request left its Host origin");
  return { url };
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

export async function runnerWebSocketTransport(
  policy: RunnerTransportPolicy,
  path: string,
): Promise<RunnerWebSocketTransport> {
  const { url } = await runnerHttpTransport(policy, path);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return { url };
}

export function runnerTransportWebSocketUrl(policy: RunnerTransportPolicy, path: string): URL {
  validateRunnerTransport(policy);
  const url = new URL(path, policy.hostOrigin);
  if (url.origin !== policy.hostOrigin.origin)
    throw new Error("Runner WebSocket request left its Host origin");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}
