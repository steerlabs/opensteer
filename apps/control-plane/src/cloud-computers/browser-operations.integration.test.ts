import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCloudComputerOperator } from "./operator.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import fixture from "../../../../packages/control-plane-protocol/fixtures/cloud-browser/controller.json" with { type: "json" };

import { sql } from "kysely";
import { BrowserOperations } from "./browser-operations.js";
import type { ControllerRequest } from "./cloud-browser.js";

integration("Cloud browser operations", () => {
  const f = cloudComputerFixture();
  const {
    cloud,
    database: db,
    identity: { deploymentId },
  } = f;
  it("keeps fleet registrations out of the pool and seals both fields without a legacy address", async () => {
    const { id } = await f.buy();
    const endpointId = randomUUID();
    const input = {
      endpointId,
      country: "US",
      username: "fixture-login",
      password: "fixture-password",
      requiresCleartextAuth: false,
    };
    await expect(
      cloud.fleetEgress.import({ ...input, url: "https://not-used.example" }),
    ).rejects.toThrow();
    const rotatedPassword = "rotated-fixture";
    const directory = mkdtempSync(join(tmpdir(), "opensteer-egress-"));
    try {
      const path = join(directory, "endpoint.json");
      const register = () => runCloudComputerOperator(cloud, ["egress-import", path]);
      writeFileSync(path, JSON.stringify(input), { mode: 0o600 });
      chmodSync(path, 0o644);
      await expect(register()).rejects.toThrow("restricted file");
      chmodSync(path, 0o600);
      const link = join(directory, "link.json");
      symlinkSync(path, link);
      await expect(runCloudComputerOperator(cloud, ["egress-import", link])).rejects.toThrow(
        "restricted file",
      );
      expect(await register()).toEqual({ id: endpointId });
      await expect(register()).rejects.toThrow("in use");
      await db
        .updateTable("cloudComputerEgressEndpoints")
        .set({ needsRotation: true })
        .where("id", "=", endpointId)
        .executeTakeFirstOrThrow();
      await expect(register()).rejects.toThrow("new password");
      writeFileSync(path, JSON.stringify({ ...input, password: rotatedPassword }));
      expect(await register()).toEqual({ id: endpointId });
      await expect(register()).rejects.toThrow("in use");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    await expect(cloud.assignEgress(id)).rejects.toThrow();
    const row = await db
      .selectFrom("cloudComputerEgressEndpoints")
      .selectAll()
      .where("id", "=", endpointId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ url: null, username: null, publicAddress: null, computerId: null });
    expect(row.sealedUsername).toBeTruthy();
    for (const data of [row, await cloud.listEgressEndpoints()]) {
      expect(JSON.stringify(data)).not.toContain(input.username);
      expect(JSON.stringify(data)).not.toContain(input.password);
      expect(JSON.stringify(data)).not.toContain(rotatedPassword);
    }
    await expect(
      db
        .updateTable("cloudComputerEgressEndpoints")
        .set({ url: "https://proxy.example:8443" })
        .where("id", "=", endpointId)
        .execute(),
    ).rejects.toThrow();
  });

  it("numbers each issue and discards a late reply after a numbered stop", async () => {
    const { id } = await f.buy();
    await sql`insert into cloud_computer_browsers(browser,allocation,computer_id,deployment_id,state)
      values ('b1','a1',${id},${deploymentId},'open')`.execute(db);
    await sql`insert into cloud_browser_sign_ins(browser,who,expires_at)
      values ('b1','session-1',now()+interval '1 hour')`.execute(db);
    const first = fixture.examples.find((row) => row.path === "/first" && row.status === 200)!;
    const calls: ControllerRequest[] = [];
    const operations = new BrowserOperations(db, async (request) => {
      calls.push(request);
      // The controller is outside the claim transaction. A second checkout
      // can take the row and number the stop before the first reply arrives.
      if (calls.length === 1)
        await db.transaction().execute(async (tx) => {
          await sql`set local lock_timeout='2s'`.execute(tx);
          // A stop revokes the sign-in. Moving only its due time is a retry.
          await sql`update cloud_browser_sign_ins set revoked_at=now(),end_due_at=now()
            where browser='b1' and who='session-1'`.execute(tx);
        });
      return first.answer;
    });
    const issue = () =>
      operations.open((op) =>
        op.dispatch("b1", async () => ({
          request: {
            path: "/first",
            body: {
              browser: "b1",
              allocation: "a1",
              who: "session-1",
              login: { proxy: "px1", username: "example", password: "dummy" },
            },
          },
          commit: async (_tx, reply, superseded) => (superseded ? undefined : reply),
        })),
      );
    expect(await issue()).toBeUndefined();
    expect(calls[0]).toEqual({ path: first.path, body: first.body });
    const stop = await db
      .selectFrom("cloudBrowserSignIns")
      .select("endOrder")
      .where("browser", "=", "b1")
      .where("who", "=", "session-1")
      .executeTakeFirstOrThrow();
    expect(stop.endOrder).toBe("2");
    expect(await issue()).toEqual(first.answer);
    expect(calls[1]).toMatchObject({ path: "/first", body: { order: "3" } });
  });
});
