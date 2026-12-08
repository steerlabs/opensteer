import { randomUUID } from "node:crypto";
import type { UserId } from "@opensteer/core";
import {
  beginAgentSession,
  ensureMainComputerRow,
  sealMainComputer,
  unsealMainComputer,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { hostApi } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { startPrivateMachineHost } from "../runtime/private-machine-host.test-support.js";
import { registeredHostRoutes } from "../server.js";
import { routesWhileSealed, whileSealed } from "./sealed-edge.js";

/**
 * The point of the sealed-Home rule: every way into a real Home over HTTP is either refused while
 * it is sealed for a move, before its handler runs, or says where it is registered why it is let
 * through. A route or RPC method added later without a word is refused, and this test fails if
 * it is not; an allowance for a route that no longer exists fails it too.
 */
it("refuses every route and RPC method while sealed unless it says why it may pass", async () => {
  const database = await cloneTestDatabase("host");
  const host = await startPrivateMachineHost(database.url, { logger: false });
  try {
    const { app, sealedHome, store } = host.runtime;
    const routes = [
      ...new Set(
        registeredHostRoutes(app)
          .filter(({ method }) => method !== "HEAD")
          .map(({ method, url }) => `${method} ${url}`),
      ),
    ].sort();
    // Every RPC method is a route here, classified from the registry.
    for (const [name, declaration] of Object.entries(hostApi))
      expect(routes, name).toContain(`${declaration.method} /v1/rpc/${name}`);
    // No allowance outlives its route.
    expect([...routesWhileSealed.keys()].filter((key) => !routes.includes(key))).toEqual([]);

    // Unsealed, the gate stands aside: the token endpoint answers as OAuth does.
    const token = async () =>
      (await app.inject({ method: "POST", url: "/oauth/mcp/token", payload: {} })).statusCode;
    expect(await token()).not.toBe(503);

    await ensureMainComputerRow(store.database);
    await sealMainComputer(store.database, { transferId: "trf_sealed_edge", at: new Date() });
    sealedHome.fence(true);

    const leaked: string[] = [];
    for (const route of routes) {
      const [method, url] = route.split(" ", 2) as [string, string];
      const rule = whileSealed(method, url);
      if (rule && rule.kind !== "refused") {
        expect(rule.why.trim().length, route).toBeGreaterThan(10);
        continue;
      }
      const response = await app.inject({
        method: method as "GET",
        url: url.replace(/:[A-Za-z]+/gu, "x").replace("*", "x"),
        headers: { "content-type": "application/json" },
        ...(method === "GET" || method === "OPTIONS" ? {} : { payload: "{}" }),
      });
      const body = response.json() as Record<string, unknown>;
      const refusedAsMoving =
        rule?.as === "oauth"
          ? response.statusCode === 503 &&
            body.error === "temporarily_unavailable" &&
            response.headers["retry-after"] !== undefined
          : (response.statusCode === 409 || response.statusCode === 503) &&
            (body.error as { reason?: string } | undefined)?.reason === "home-waiting" &&
            (body.error as { retryable?: boolean } | undefined)?.retryable === true;
      if (!refusedAsMoving) leaked.push(`${route} -> ${response.statusCode} ${response.body}`);
    }
    expect(leaked).toEqual([]);
    // Every refused request was counted and released: the drain is not held by a refusal.
    expect(sealedHome.running()).toBe(0);

    // Writers that do not come through the edge read the seal where they write: an agent's call
    // mints no session or task, a Runner redeems no enrollment.
    await expect(
      beginAgentSession(store.database, {
        userId: host.ownerId as UserId,
        agentConnectionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ reason: "home-waiting", retryable: true });
    await expect(
      store.enrollRunnerConnection({
        descriptor: {} as never,
        enrollmentTokenHash: "sha256:sealed-edge",
        publicKeyFingerprint: "sha256:sealed-edge",
        publicKeyPem: "",
      }),
    ).rejects.toMatchObject({ reason: "home-waiting", retryable: true });

    // Unsealed again, the same request is the handler's.
    await unsealMainComputer(store.database, "trf_sealed_edge");
    sealedHome.fence(false);
    expect(await token()).not.toBe(503);
  } finally {
    await host.close();
    await database.drop?.();
  }
}, 300_000);
