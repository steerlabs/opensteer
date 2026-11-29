import { request as httpRequest } from "node:http";
import { OpensteerError } from "@opensteer/core";

const maximumUrlLength = 16_384;
const loopbackForwardTimeoutMs = 10_000;

export interface LoopbackOAuthAuthorization {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function isLoopbackOAuthHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function invalidCallback(message: string): OpensteerError {
  return new OpensteerError({ code: "bad_request", message });
}

/**
 * Extracts the loopback `redirect_uri` and `state` from a standard OAuth
 * authorization URL, or returns `null` when the URL does not return to a
 * loopback callback listener on the engine's computer.
 */
export function parseLoopbackOAuthAuthorizationUrl(
  value: string,
): LoopbackOAuthAuthorization | null {
  if (value.length > maximumUrlLength || /\s/u.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  const states = url.searchParams.getAll("state");
  const redirects = url.searchParams.getAll("redirect_uri");
  if (
    states.length !== 1 ||
    !states[0] ||
    states[0].length > 512 ||
    /\s/u.test(states[0]) ||
    redirects.length !== 1 ||
    !redirects[0]
  ) {
    return null;
  }
  let redirect: URL;
  try {
    redirect = new URL(redirects[0]);
  } catch {
    return null;
  }
  const port = Number(redirect.port);
  if (
    redirect.protocol !== "http:" ||
    !isLoopbackOAuthHost(redirect.hostname) ||
    redirect.search !== "" ||
    redirect.hash !== "" ||
    redirect.username !== "" ||
    redirect.password !== "" ||
    !Number.isSafeInteger(port) ||
    port < 1_024 ||
    port > 65_535
  ) {
    return null;
  }
  return {
    authorizationUrl: value,
    redirectUri: redirect.href,
    state: states[0],
  };
}

/**
 * Validates that a submitted callback URL belongs to the active loopback OAuth
 * flow (same loopback port, path, and `state`, with one `code` or `error`),
 * normalizing its hostname to the expected loopback host so forwarding reaches
 * the local listener safely without proxies or redirects.
 */
export function validateLoopbackOAuthCallbackUrl(
  pending: Pick<LoopbackOAuthAuthorization, "redirectUri" | "state">,
  raw: string,
  options?: {
    readonly allowedIssuers?: readonly string[];
    readonly providerLabel?: string;
    readonly requireExactHostname?: boolean;
  },
): URL {
  const value = raw.trim();
  const label = options?.providerLabel;
  if (value.length > maximumUrlLength || /\s/u.test(value)) {
    throw invalidCallback("The sign-in response URL is invalid or too long");
  }
  let callback: URL;
  try {
    callback = new URL(value);
  } catch {
    throw invalidCallback(
      label
        ? `Paste the complete redirect URL from the ${label} sign-in page`
        : "Paste the complete redirect URL from the sign-in page",
    );
  }
  const expected = new URL(pending.redirectUri);
  const hostMatches = options?.requireExactHostname
    ? callback.hostname === expected.hostname
    : isLoopbackOAuthHost(callback.hostname) && isLoopbackOAuthHost(expected.hostname);
  if (
    callback.protocol !== "http:" ||
    !hostMatches ||
    callback.port !== expected.port ||
    callback.pathname !== expected.pathname ||
    callback.username !== "" ||
    callback.password !== "" ||
    callback.hash !== ""
  ) {
    throw invalidCallback("This redirect URL does not belong to the current sign-in");
  }
  const states = callback.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== pending.state) {
    throw invalidCallback("This redirect URL does not belong to the current sign-in");
  }
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  if (
    !(
      (codes.length === 1 && Boolean(codes[0]) && errors.length === 0) ||
      (errors.length === 1 && Boolean(errors[0]) && codes.length === 0)
    )
  ) {
    throw invalidCallback(
      label
        ? `The redirect URL must contain one ${label} sign-in response`
        : "The redirect URL must contain one sign-in response",
    );
  }
  if (options?.allowedIssuers) {
    const issuers = callback.searchParams.getAll("iss");
    if (
      issuers.length > 1 ||
      (issuers.length === 1 && !options.allowedIssuers.includes(issuers[0]!))
    ) {
      throw invalidCallback(
        label
          ? `The redirect URL is not a ${label} sign-in response`
          : "The redirect URL issuer is not valid for this sign-in",
      );
    }
  }
  const normalized = new URL(callback.href);
  normalized.hostname = expected.hostname;
  return normalized;
}

const maximumSameOriginRedirects = 2;

function isLoopbackConnectError(error: unknown): boolean {
  const cause =
    error instanceof OpensteerError && error.cause !== undefined ? error.cause : error;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENETUNREACH";
}

function sendSingleLoopbackGet(
  targetHost: string,
  hostHeader: string,
  port: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ readonly location?: string; readonly status: number }> {
  return new Promise((resolve, reject) => {
    const failed = (cause?: unknown) =>
      new OpensteerError({
        cause,
        code: "harness_error",
        message: "Could not deliver the sign-in response. Start sign-in again",
      });
    let settled = false;
    const finish = (
      error?: OpensteerError,
      result?: { readonly location?: string; readonly status: number },
    ) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(result!);
    };
    const abort = () => request.destroy(failed());
    const request = httpRequest(
      {
        agent: false,
        headers: { host: hostHeader },
        hostname: targetHost,
        method: "GET",
        path,
        port,
        protocol: "http:",
      },
      (response) => {
        response.once("error", (error) => finish(failed(error)));
        response.once("end", () => {
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 400) {
            const rawLocation = response.headers.location;
            const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
            finish(undefined, { ...(location ? { location } : {}), status });
            return;
          }
          finish(failed());
        });
        response.resume();
      },
    );
    request.setTimeout(loopbackForwardTimeoutMs, () => request.destroy(failed()));
    request.once("error", (error) => finish(failed(error)));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    request.end();
  });
}

/**
 * Sends one validated callback directly to the engine's loopback listener
 * without proxies, following at most two same-port loopback redirects (e.g.
 * Codex's `302 -> /success`). When the redirect host is `localhost`, tries
 * IPv4 `127.0.0.1` first on the initial hop and falls back to IPv6 `::1` only
 * on connection refusal of that initial hop so real HTTP errors, timeouts, and
 * second-hop failures never cause double delivery.
 */
export async function forwardLoopbackOAuthCallback(
  callback: URL,
  signal?: AbortSignal,
): Promise<void> {
  if (callback.protocol !== "http:" || !isLoopbackOAuthHost(callback.hostname)) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Callback URL must target a loopback listener",
    });
  }
  let targetHost: "127.0.0.1" | "::1" = "127.0.0.1";
  let response: { readonly location?: string; readonly status: number };
  try {
    response = await sendSingleLoopbackGet(
      targetHost,
      callback.host,
      callback.port,
      `${callback.pathname}${callback.search}`,
      signal,
    );
  } catch (ipv4Error) {
    if (
      callback.hostname === "127.0.0.1" ||
      signal?.aborted ||
      !isLoopbackConnectError(ipv4Error)
    ) {
      throw ipv4Error;
    }
    targetHost = "::1";
    response = await sendSingleLoopbackGet(
      targetHost,
      callback.host,
      callback.port,
      `${callback.pathname}${callback.search}`,
      signal,
    );
  }

  let current = callback;
  for (let hop = 0; hop < maximumSameOriginRedirects; hop += 1) {
    if (response.status < 300 || response.status >= 400 || !response.location) return;
    let next: URL;
    try {
      next = new URL(response.location, current);
    } catch {
      throw new OpensteerError({
        code: "harness_error",
        message: "Could not deliver the sign-in response. Start sign-in again",
      });
    }
    // Only follow redirects that stay on this exact loopback listener (same port,
    // http loopback host). Real Codex responds 302 -> http://127.0.0.1:<port>/success
    // and emits account/login/completed only once /success is fetched. Redirects
    // to external hosted "success" pages are never followed.
    if (
      next.protocol !== "http:" ||
      next.port !== callback.port ||
      !isLoopbackOAuthHost(next.hostname)
    ) {
      return;
    }
    current = next;
    response = await sendSingleLoopbackGet(
      targetHost,
      current.host,
      current.port,
      `${current.pathname}${current.search}`,
      signal,
    );
  }
  if (response.status >= 300 && response.status < 400 && response.location) {
    let next: URL;
    try {
      next = new URL(response.location, current);
    } catch {
      return;
    }
    if (
      next.protocol === "http:" &&
      next.port === callback.port &&
      isLoopbackOAuthHost(next.hostname)
    ) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Too many local sign-in redirects. Start sign-in again",
      });
    }
  }
}
