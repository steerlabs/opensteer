import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  forwardLoopbackOAuthCallback,
  parseLoopbackOAuthAuthorizationUrl,
  validateLoopbackOAuthCallbackUrl,
} from "./loopback-oauth.js";

describe("loopback-oauth", () => {
  it("parses valid loopback OAuth authorization URLs", () => {
    const parsed = parseLoopbackOAuthAuthorizationUrl(
      "https://auth.openai.com/oauth/authorize?response_type=code&state=state-123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
    );
    expect(parsed).toEqual({
      authorizationUrl:
        "https://auth.openai.com/oauth/authorize?response_type=code&state=state-123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
      redirectUri: "http://localhost:1455/auth/callback",
      state: "state-123",
    });
  });

  it("returns null for non-loopback or malformed authorization URLs", () => {
    expect(
      parseLoopbackOAuthAuthorizationUrl(
        "https://claude.ai/oauth/authorize?state=s1&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback",
      ),
    ).toBeNull();
    expect(
      parseLoopbackOAuthAuthorizationUrl(
        "http://auth.example.com/oauth?state=s1&redirect_uri=http%3A%2F%2F127.0.0.1%3A4000%2Fcb",
      ),
    ).toBeNull();
    expect(
      parseLoopbackOAuthAuthorizationUrl(
        "https://auth.example.com/oauth?state=s1&redirect_uri=http%3A%2F%2F127.0.0.1%3A80%2Fcb",
      ),
    ).toBeNull();
  });

  it("validates matching callbacks and rejects foreign hosts, ports, paths, or states", () => {
    const pending = {
      redirectUri: "http://localhost:1455/auth/callback",
      state: "expected-state",
    };
    const valid = validateLoopbackOAuthCallbackUrl(
      pending,
      "http://127.0.0.1:1455/auth/callback?code=abc123&state=expected-state",
    );
    expect(valid.href).toBe("http://localhost:1455/auth/callback?code=abc123&state=expected-state");

    expect(() =>
      validateLoopbackOAuthCallbackUrl(
        pending,
        "http://127.0.0.1:9999/auth/callback?code=abc123&state=expected-state",
      ),
    ).toThrow(/does not belong/u);
    expect(() =>
      validateLoopbackOAuthCallbackUrl(
        pending,
        "http://localhost:1455/other?code=abc123&state=expected-state",
      ),
    ).toThrow(/does not belong/u);
    expect(() =>
      validateLoopbackOAuthCallbackUrl(
        pending,
        "http://localhost:1455/auth/callback?code=abc123&state=wrong-state",
      ),
    ).toThrow(/does not belong/u);
    expect(() =>
      validateLoopbackOAuthCallbackUrl(
        pending,
        "http://evil.example:1455/auth/callback?code=abc123&state=expected-state",
      ),
    ).toThrow(/does not belong/u);
  });

  it("follows same-port loopback redirects (e.g. Codex 302 -> /success) without following external redirects", async () => {
    const seenPaths: string[] = [];
    const seenHosts: string[] = [];
    let port = 0;
    const server = createServer((req, res) => {
      seenPaths.push(req.url ?? "");
      seenHosts.push(req.headers.host ?? "");
      if ((req.url ?? "").startsWith("/auth/callback")) {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/success` }).end();
        return;
      }
      res.writeHead(200).end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    try {
      await forwardLoopbackOAuthCallback(
        new URL(`http://localhost:${port}/auth/callback?code=ok&state=s1`),
      );
      expect(seenPaths).toEqual(["/auth/callback?code=ok&state=s1", "/success"]);
      expect(seenHosts).toEqual([`localhost:${port}`, `127.0.0.1:${port}`]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("stops without following external 302 redirects and surfaces HTTP 4xx errors directly", async () => {
    const server = createServer((req, res) => {
      if ((req.url ?? "").startsWith("/external")) {
        res.writeHead(302, { location: "https://example.com/done" }).end();
        return;
      }
      res.writeHead(400).end("bad request");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(
        forwardLoopbackOAuthCallback(new URL(`http://localhost:${port}/external?code=ok&state=s1`)),
      ).resolves.toBeUndefined();
      await expect(
        forwardLoopbackOAuthCallback(new URL(`http://localhost:${port}/fail?code=ok&state=s1`)),
      ).rejects.toThrow("Could not deliver the sign-in response");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
