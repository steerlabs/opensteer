import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  cancelLoopbackOAuthCallback,
  receiveLoopbackOAuthCallback,
} from "./loopback-oauth-callback.js";

async function freeLoopbackPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("receiveLoopbackOAuthCallback", () => {
  it("captures a matching loopback redirect and ignores stray requests", async () => {
    const port = await freeLoopbackPort();
    const redirectUri = `http://localhost:${port}/auth/callback`;
    const authUrl = `https://auth.openai.com/oauth/authorize?response_type=code&state=st-1&redirect_uri=${encodeURIComponent(redirectUri)}`;

    const received = await receiveLoopbackOAuthCallback(authUrl, async () => {
      const wrongState = await fetch(`${redirectUri}?code=bad&state=other`);
      expect(wrongState.status).toBe(400);

      const good = await fetch(`${redirectUri}?code=good-code&state=st-1`);
      expect(good.status).toBe(200);
      expect(await good.text()).toContain("Return to Opensteer");
    });

    expect(received).toEqual({
      callbackUrl: `${redirectUri}?code=good-code&state=st-1`,
      ok: true,
    });
  });

  it("reports busy when the requested loopback port is already occupied", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const { port } = blocker.address() as AddressInfo;
    try {
      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=st-busy&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/`)}`;
      let opened = false;
      const result = await receiveLoopbackOAuthCallback(authUrl, async () => {
        opened = true;
      });
      expect(opened).toBe(false);
      expect(result).toMatchObject({ code: "busy", ok: false });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("cancels cleanly via cancelLoopbackOAuthCallback", async () => {
    const port = await freeLoopbackPort();
    const authUrl = `https://claude.ai/oauth/authorize?response_type=code&state=st-cancel&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/callback`)}`;
    const promise = receiveLoopbackOAuthCallback(authUrl, async () => {
      cancelLoopbackOAuthCallback(authUrl);
    });
    await expect(promise).resolves.toMatchObject({ code: "cancelled", ok: false });
  });
});
