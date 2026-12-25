import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId, type UserId } from "@opensteer/core";
import {
  ensureMainComputerRow,
  openAgentWork,
  sealMainComputer,
  unsealMainComputer,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { hostApi, personalWebBuildId } from "@opensteer/protocol";
import { createDeviceLeaveSignature } from "@opensteer/runner-auth";
import { expect, it, vi } from "vitest";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";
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
  const web = await mkdtemp(join(tmpdir(), "sealed-edge-web-"));
  await writeFile(join(web, "index.html"), "<!doctype html><title>Opensteer</title>");
  await writeFile(join(web, "page.js"), `globalThis.build=${JSON.stringify(personalWebBuildId)}`);
  await writeWebDistributionManifest({
    buildId: personalWebBuildId,
    directory: web,
    hostVersion: "0.0.0-test",
  });
  const host = await startPrivateMachineHost(database.url, {
    logger: false,
    webDistribution: {
      directory: web,
      expectedHostVersion: "0.0.0-test",
      manifestPath: join(web, "opensteer-web.json"),
    },
  });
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
    // A person who loads the page again gets it, and it reads there that Opensteer is moving.
    const page = await app.inject({ url: "/", headers: { accept: "text/html" } });
    expect(page.statusCode, page.body).toBe(200);
    expect(whileSealed("GET", "/v1/rpc/personal.shell.get")).toMatchObject({ kind: "reads" });

    // Writers that do not come through the edge read the seal where they write: an agent's call
    // opens no work, a Runner redeems no enrollment.
    await expect(
      openAgentWork(store.database, {
        userId: host.ownerId as UserId,
        connectionId: createId("agentConnection"),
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
    await rm(web, { recursive: true, force: true });
  }
}, 300_000);

/**
 * A change that only narrows stops the move from its handler, once the caller is known: a request
 * that fails authentication, or a device leave that is not signed by the device, gets its
 * ordinary refusal and leaves the move alone.
 */
it("stops a move for a narrowing change only once its caller is authenticated", async () => {
  const database = await cloneTestDatabase("host");
  const host = await startPrivateMachineHost(database.url, { logger: false });
  try {
    const { app, sealedHome, store } = host.runtime;
    await ensureMainComputerRow(store.database);
    await sealMainComputer(store.database, { transferId: "trf_narrowing", at: new Date() });
    sealedHome.fence(true);
    const sessions = async () =>
      Number(
        (
          await store.database
            .selectFrom("authSessions")
            .select((eb) => eb.fn.countAll<string>().as("count"))
            .executeTakeFirstOrThrow()
        ).count,
      );
    // The Account, as the move sees it: a stop it confirms unseals this Home.
    const stops: number[] = [];
    vi.spyOn(sealedHome, "stopMove").mockImplementation(async () => {
      stops.push(await sessions());
      await unsealMainComputer(store.database, "trf_narrowing");
      sealedHome.fence(false);
    });
    const { cookie: _cookie, ...signedOut } = host.ownerHeaders;
    const signOut = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: "/v1/rpc/auth.signOut", headers, payload: {} });

    // No session, and a session that is not one: refused as ever, the move untouched.
    for (const headers of [signedOut, { ...signedOut, cookie: "better-auth.session_token=gone" }]) {
      const refused = await signOut(headers);
      expect(refused.statusCode, refused.body).toBe(401);
      expect(refused.json()).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    }
    const revoke = await app.inject({
      method: "POST",
      url: "/v1/rpc/commands.dispatch",
      headers: signedOut,
      payload: {
        type: "plugins.connection.set",
        pluginId: "app_00000000-0000-4000-8000-000000000000",
        enabled: false,
      },
    });
    expect(revoke.statusCode, revoke.body).toBe(401);
    // Signed by a key that is not the device's.
    const deployment = await store.database
      .selectFrom("deployments")
      .select("id")
      .executeTakeFirstOrThrow();
    const context = {
      deploymentId: deployment.id,
      runnerId: host.hostingComputerId,
      issuedAt: new Date().toISOString(),
    };
    const forged = await app.inject({
      method: "POST",
      url: "/v1/runner/leave",
      payload: {
        ...context,
        signature: createDeviceLeaveSignature(generateKeyPairSync("ed25519").privateKey, context),
      },
    });
    expect(forged.statusCode, forged.body).toBe(403);
    expect(stops).toEqual([]);
    expect(sealedHome.sealed()).toBe(true);
    expect(sealedHome.running()).toBe(0);

    // The person signing out: the move stops first, with the session still there, then it ends.
    const before = await sessions();
    const signedOff = await signOut(host.ownerHeaders);
    expect(signedOff.statusCode, signedOff.body).toBe(200);
    expect(stops).toEqual([before]);
    expect(await sessions()).toBe(before - 1);
    expect(sealedHome.sealed()).toBe(false);
    expect(sealedHome.running()).toBe(0);
  } finally {
    vi.restoreAllMocks();
    await host.close();
    await database.drop?.();
  }
}, 300_000);

/** Ways in that looked like reads but write: counted before the seal, refused while sealed. */
it("refuses the reads that write while sealed", async () => {
  const database = await cloneTestDatabase("host");
  const host = await startPrivateMachineHost(database.url, { logger: false });
  try {
    const { app, sealedHome, store } = host.runtime;
    await ensureMainComputerRow(store.database);
    await sealMainComputer(store.database, { transferId: "trf_reads", at: new Date() });
    sealedHome.fence(true);
    const input = encodeURIComponent(
      JSON.stringify({ environmentId: host.ownerEnvironmentId, harnessInstanceId: "x" }),
    );
    for (const request of [
      {
        method: "POST",
        url: "/v1/rpc/channel.connection.check",
        payload: { connectionId: randomUUID() },
      },
      { method: "GET", url: `/v1/rpc/harness.authentication.get?input=${input}` },
      {
        method: "POST",
        url: "/v1/auth/account-adoption/proofs",
        payload: { account: { issuer: "https://account.invalid", subject: "x" } },
      },
    ] as const) {
      const response = await app.inject({ ...request, headers: host.ownerHeaders });
      expect(response.statusCode, `${request.url} ${response.body}`).toBe(409);
      expect(response.json()).toMatchObject({
        error: { reason: "home-waiting", retryable: true },
      });
    }
    expect(sealedHome.running()).toBe(0);
  } finally {
    await host.close();
    await database.drop?.();
  }
}, 300_000);
