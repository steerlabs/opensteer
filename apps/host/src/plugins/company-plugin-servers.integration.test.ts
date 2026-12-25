import { randomUUID } from "node:crypto";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { runnerHome, stdio } from "./parts/server-runner.test-support.js";

const strict = { name: "Acme", limits: { companyOnly: ["plugins"] } };

it("stops the person's own plugin servers on their computer under the limit, and starts them again after it", async (test) => {
  const { host, device, db } = await runnerHome(test);
  const servers = {
    launch: { kind: "launch" as const, launch: { command: "node", args: ["-e", stdio] } },
    start: {
      kind: "start" as const,
      source: "source",
      start: "node plugin.cjs",
      page: true,
      mcpPath: "/mcp",
    },
  };
  const ids = new Map<string, string>();
  const ping = async (pluginId: string) => {
    const answer = await host.api["plugins.call"]({
      pluginId,
      tool: "ping",
      input: {},
      idempotencyKey: randomUUID(),
    });
    return answer.ok ? answer.data.result : answer.error;
  };
  for (const [kind, server] of Object.entries(servers)) {
    const published = await host.api["commands.dispatch"]({
      type: "plugins.publish",
      name: `Own ${kind}`,
      idempotencyKey: `own-${kind}`,
      parts: { server: { ...server, targetDeviceId: device.id } },
    });
    if (!published.ok) throw new Error(`${kind}: ${JSON.stringify(published)}`);
    const { pluginId } = z.object({ pluginId: z.string() }).parse(published.data);
    ids.set(kind, pluginId);
    expect(await ping(pluginId), kind).toMatchObject({ status: "completed" });
  }
  const placed = () =>
    db
      .selectFrom("pluginServers")
      .select(["pluginId", "desiredState", "lastError", "generation"])
      .orderBy("pluginId")
      .execute();
  /** What runs on the computer now, by what the Home has not seen end. */
  const running = async () =>
    (
      await db
        .selectFrom("pluginServerAttempts")
        .select("resourceId")
        .where("terminalEvidenceAt", "is", null)
        .where("backend", "in", ["http", "mcp"])
        .execute()
    ).length;
  const before = await placed();
  expect(await running()).toBe(2);

  putCompanyInForce(db, strict);
  await vi.waitFor(async () => expect(await running()).toBe(0), { timeout: 30_000 });
  // That they were running stays saved: only the company keeps them from it.
  expect(await placed()).toEqual(before);
  for (const [kind, pluginId] of ids) {
    expect(await ping(pluginId), kind).toEqual({
      status: "refused",
      code: "company_not_allowed",
      reason: "Not allowed by Acme.",
    });
    const start = await host.api["commands.dispatch"]({
      type: "plugins.server.start",
      pluginId,
      deviceId: device.id,
      idempotencyKey: randomUUID(),
    });
    expect(start, kind).toMatchObject({ ok: false, error: { message: "Not allowed by Acme." } });
    const list = await host.api["plugins.installed.list"]({ pluginId });
    expect(list.ok && list.data.plugins[0]?.server?.installations).toMatchObject([
      { state: "stopped", desiredState: "running", lastError: "Not allowed by Acme." },
    ]);
  }
  // Stopping is never limited, and is the person's own choice from then on.
  const stop = await host.api["commands.dispatch"]({
    type: "plugins.server.stop",
    pluginId: ids.get("launch")!,
    deviceId: device.id,
    idempotencyKey: randomUUID(),
  });
  expect(stop).toMatchObject({ ok: true });

  putCompanyInForce(db, { name: "Acme" });
  // Calls that come before it runs again are not taken, and do not keep it from starting.
  const early = await Promise.all([1, 2, 3].map(() => ping(ids.get("start")!)));
  for (const answer of early) expect(answer).not.toMatchObject({ code: "internal" });
  await vi.waitFor(
    async () => expect(await ping(ids.get("start")!)).toMatchObject({ status: "completed" }),
    { timeout: 30_000 },
  );
  expect(await running()).toBe(1);
  expect((await placed()).find(({ pluginId }) => pluginId === ids.get("launch"))).toMatchObject({
    desiredState: "stopped",
  });
}, 180_000);
