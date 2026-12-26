import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  signTestDiscoveryEnvelope,
  testHostAuthorityKeys,
  testHostDescriptor,
} from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { browserHostAccess } from "./browser-host-access.js";

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  });
});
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

it("keeps one key for the Home when discovery fails at a later page load", async () => {
  const origin = "https://connect.example.test";
  const home = {
    canonicalOrigin: origin,
    deploymentId: createId("deployment"),
    deploymentShape: { kind: "personal" },
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
  } as const;
  let keys = testHostAuthorityKeys();
  let answers = false;
  vi.stubGlobal("fetch", async () =>
    answers
      ? Response.json(testHostDescriptor(signTestDiscoveryEnvelope(home, keys)))
      : new Response(null, { status: 503 }),
  );
  const first = await browserHostAccess(origin);
  expect(first.authorityKey).toBeUndefined();
  // This page learns it late, the next one never does: both know the same Home.
  answers = true;
  await first.capabilities(undefined);
  answers = false;
  const second = await browserHostAccess(origin);
  answers = true;
  const third = await browserHostAccess(origin);
  expect(second.authorityKey).toMatch(/^\[/u);
  expect(second.authorityKey).toBe(third.authorityKey);
  // What it remembers never stands against what the Home says itself.
  keys = testHostAuthorityKeys();
  const moved = await browserHostAccess(origin);
  expect(moved.authorityKey).not.toBe(third.authorityKey);
  answers = false;
  expect((await browserHostAccess(origin)).authorityKey).toBe(moved.authorityKey);
});
