import { parseLoopbackOAuthAuthorizationUrl } from "@opensteer/harness/loopback-oauth";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { renderBrowserPage, statusPageBody } from "@opensteer/shared/browserPage";

const callbackTimeoutMs = 10 * 60_000;

export type LoopbackOAuthCallbackResult =
  | { readonly callbackUrl: string; readonly ok: true }
  | {
      readonly code: "busy" | "cancelled" | "failed";
      readonly message: string;
      readonly ok: false;
    };

interface ParsedLoopbackAuthorization {
  readonly authorizationUrl: string;
  readonly host: "127.0.0.1" | "localhost";
  readonly pathname: string;
  readonly port: number;
  readonly redirectUri: string;
  readonly state: string;
}

const activeByState = new Map<string, AbortController>();

function parseAuthorization(raw: string): ParsedLoopbackAuthorization | null {
  const parsed = parseLoopbackOAuthAuthorizationUrl(raw);
  if (!parsed) return null;
  const redirect = new URL(parsed.redirectUri);
  const host = redirect.hostname;
  if (host !== "127.0.0.1" && host !== "localhost") return null;
  const port = Number(redirect.port);
  return {
    authorizationUrl: parsed.authorizationUrl,
    host,
    pathname: redirect.pathname,
    port,
    redirectUri: parsed.redirectUri,
    state: parsed.state,
  };
}

function validateIncomingCallback(
  parsed: ParsedLoopbackAuthorization,
  request: IncomingMessage,
): string | null {
  if (request.method !== "GET" || !request.url) return null;
  let callback: URL;
  try {
    callback = new URL(request.url, parsed.redirectUri);
  } catch {
    return null;
  }
  if (callback.pathname !== parsed.pathname || callback.hash !== "") return null;
  const states = callback.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== parsed.state) return null;
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  const hasCode = codes.length === 1 && Boolean(codes[0]) && errors.length === 0;
  const hasError = errors.length === 1 && Boolean(errors[0]) && codes.length === 0;
  if (!hasCode && !hasError) return null;
  return callback.toString();
}

/** The tab the browser lands on, in the website's frame: back to Opensteer either way. */
const signedInPage = renderBrowserPage({
  body: statusPageBody({
    detail: "Go back to Opensteer. You can close this tab.",
    mark: "check",
    title: "You’re signed in",
    tone: "ok",
  }),
  title: "You’re signed in · Opensteer",
});
const notSignedInPage = renderBrowserPage({
  body: statusPageBody({
    detail: "Go back to Opensteer to try again. You can close this tab.",
    mark: "alert",
    title: "Sign-in didn’t finish",
    tone: "warn",
  }),
  title: "Sign-in didn’t finish · Opensteer",
});

function listenOn(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

export function cancelLoopbackOAuthCallback(authorizationUrl: string): void {
  const parsed = parseAuthorization(authorizationUrl);
  if (!parsed) return;
  activeByState.get(parsed.state)?.abort();
}

/**
 * Temporarily binds the loopback port named in a remote engine's OAuth
 * `authorizationUrl`, opens the person's local browser, captures the single
 * matching redirect, and returns the full callback URL so the client can submit
 * it to the remote Runner. Never call this when the engine runs on this same
 * computer (the engine already owns that loopback port).
 */
export async function receiveLoopbackOAuthCallback(
  authorizationUrl: string,
  openBrowser: (url: string) => Promise<void>,
  options?: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<LoopbackOAuthCallbackResult> {
  const parsed = parseAuthorization(authorizationUrl);
  if (!parsed) {
    return {
      code: "failed",
      message: "This sign-in page does not return to a local callback address.",
      ok: false,
    };
  }
  if (activeByState.has(parsed.state)) {
    return {
      code: "busy",
      message: "This sign-in is already open on this computer.",
      ok: false,
    };
  }

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onOuterAbort, { once: true });
  activeByState.set(parsed.state, controller);

  let settled = false;
  let resolveResult!: (result: LoopbackOAuthCallbackResult) => void;
  const resultPromise = new Promise<LoopbackOAuthCallbackResult>((resolve) => {
    resolveResult = resolve;
  });
  const finish = (result: LoopbackOAuthCallbackResult) => {
    if (settled) return;
    settled = true;
    resolveResult(result);
  };

  const handleRequest = (request: IncomingMessage, response: ServerResponse) => {
    if (settled) {
      response
        .writeHead(410, { "content-type": "text/plain; charset=utf-8" })
        .end("Sign-in finished.");
      return;
    }
    const callbackUrl = validateIncomingCallback(parsed, request);
    if (!callbackUrl) {
      response
        .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
        .end("This response does not belong to the active sign-in.");
      return;
    }
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader(
      "content-security-policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    // The provider's answer goes to Opensteer either way; only a code means it signed in.
    const signedIn = new URL(callbackUrl).searchParams.has("code");
    response
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(signedIn ? signedInPage : notSignedInPage);
    finish({ callbackUrl, ok: true });
  };

  const servers: Server[] = [];
  const timer = setTimeout(
    () => finish({ code: "failed", message: "Sign-in timed out. Try again.", ok: false }),
    options?.timeoutMs ?? callbackTimeoutMs,
  );
  timer.unref?.();
  controller.signal.addEventListener(
    "abort",
    () => finish({ code: "cancelled", message: "Sign-in was canceled.", ok: false }),
    { once: true },
  );

  try {
    if (controller.signal.aborted) {
      return { code: "cancelled", message: "Sign-in was canceled.", ok: false };
    }
    const ipv4 = createServer(handleRequest);
    try {
      await listenOn(ipv4, parsed.port, "127.0.0.1");
      servers.push(ipv4);
    } catch (error) {
      await closeServer(ipv4).catch(() => undefined);
      const errno = (error as NodeJS.ErrnoException | undefined)?.code;
      return {
        code: errno === "EADDRINUSE" ? "busy" : "failed",
        message:
          errno === "EADDRINUSE"
            ? "The sign-in callback port is already in use on this computer."
            : "Could not listen for the browser sign-in redirect.",
        ok: false,
      };
    }

    // When a provider redirects to `localhost`, macOS Chrome/Safari often try
    // IPv6 `::1` first. Best-effort bind `::1` alongside `127.0.0.1` so either
    // address completes immediately.
    if (parsed.host === "localhost") {
      const ipv6 = createServer(handleRequest);
      try {
        await listenOn(ipv6, parsed.port, "::1");
        servers.push(ipv6);
      } catch {
        await closeServer(ipv6).catch(() => undefined);
      }
    }

    if (controller.signal.aborted) {
      return { code: "cancelled", message: "Sign-in was canceled.", ok: false };
    }

    try {
      await openBrowser(parsed.authorizationUrl);
    } catch {
      return {
        code: "failed",
        message: "Could not open your browser to finish sign-in.",
        ok: false,
      };
    }

    return await resultPromise;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onOuterAbort);
    activeByState.delete(parsed.state);
    await Promise.allSettled(servers.map((server) => closeServer(server)));
  }
}
