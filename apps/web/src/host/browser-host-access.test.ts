import { afterEach, expect, it, vi } from "vitest";
import {
  signTestDiscoveryEnvelope,
  testHostAuthorityKeys,
  testHostDescriptor,
} from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { browserHostAccess } from "./browser-host-access.js";

afterEach(() => vi.unstubAllGlobals());

it("distinguishes a move behind the same browser address from another sign-in", async () => {
  const origin = "https://connect.example.test";
  const home = {
    canonicalOrigin: origin,
    deploymentId: createId("deployment"),
    deploymentShape: { kind: "personal" },
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
  } as const;
  let keys = testHostAuthorityKeys();
  vi.stubGlobal("fetch", async () =>
    Response.json(testHostDescriptor(signTestDiscoveryEnvelope(home, keys))),
  );
  const before = await browserHostAccess(origin);
  expect((await browserHostAccess(origin)).authorityKey).toBe(before.authorityKey);
  keys = testHostAuthorityKeys();
  const after = await browserHostAccess(origin);
  expect(after.authorityKey).not.toBe(before.authorityKey);
  expect(after.authorityKey).toMatch(/^\[/u);
  await expect(before.capabilities({ revalidate: true })).rejects.toThrow();
});

it("keeps the address fallback when discovery cannot verify the Home", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  expect((await browserHostAccess("https://connect.example.test")).authorityKey).toBeUndefined();
});
