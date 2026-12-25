import type { HostApiCommandInput, HostApiCommandOutput } from "@opensteer/protocol";
import { ModelSelectionSchema } from "@opensteer/core";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { startPersonalVertical } from "../runtime/personal-vertical.test-support.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const fakeCodex = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const waitMs = 60_000;
const why =
  "Acme wants you asked before every command, and an automation runs with nobody there to ask. So none runs here until that limit goes.";

// Without a database there is no Home to run.
(databaseUrl ? describe : describe.skip)("An automation's program on a company's computer", () => {
  it("runs only while the company doesn't want every command asked", async () => {
    const outside = await mkdtemp(join(tmpdir(), "opensteer-company-programs-"));
    onTestFinished(() => rm(outside, { force: true, recursive: true }));
    const stack = await startPersonalVertical({
      catalogTimeoutMs: waitMs,
      databaseUrl: databaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "isolated",
      },
      harnesses: () => {
        const registry = new HarnessRegistry();
        registry.registerDriver(
          new CodexHarnessDriver({
            launch: {
              arguments: [fakeCodex, "--scenario=vertical", "--unique-threads", "--unique-turns"],
              executable: process.execPath,
            },
          }),
        );
        return registry;
      },
      pluginSync: true,
      runTimeoutMs: waitMs,
    });
    onTestFinished(() => stack.close());
    const limit = (access: string | null) =>
      putCompanyInForce(stack.host.store.database, {
        name: "Acme",
        ...(access ? { limits: { access } } : {}),
      });
    const send = async (command: HostApiCommandInput): Promise<HostApiCommandOutput> => {
      const result = await stack.api["commands.dispatch"](command);
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    };
    const anchorThreadId = await stack.createThread({
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        options: {},
        providerId: "openai",
      }),
    });
    /** One whose program writes this file, wherever that is, as only a command could. */
    const create = async (file: string) => {
      const created = await send({
        type: "trigger.create",
        idempotencyKey: crypto.randomUUID(),
        input: {
          name: "A program",
          anchorThreadId,
          script: {
            interpreter: null,
            text: `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(file)}, "It ran");`,
          },
          source: { kind: "webhook" },
        },
      });
      if (created.type !== "trigger.create") throw new Error("No automation was made");
      return created.trigger;
    };
    const run = (triggerId: Awaited<ReturnType<typeof create>>["id"]) =>
      send({ type: "trigger.run", idempotencyKey: crypto.randomUUID(), triggerId, payload: {} });
    const from = async (trigger: Awaited<ReturnType<typeof create>>) =>
      fetch(new URL(`/hooks/v1/${trigger.webhookRouteKey}`, stack.hostOrigin), { method: "POST" });

    const before = join(outside, "made-before");
    const made = await create(before);
    expect(made.waitingReason).toBeNull();
    for (const access of ["approval-required", "auto-accept-edits"]) {
      limit(access);
      await expect(run(made.id)).rejects.toThrow(why);
      const refused = await from(made);
      expect(refused.status).toBe(429);
      expect(await refused.text()).not.toContain("Acme");
    }
    const under = join(outside, "made-under-it");
    const held = await create(under);
    expect(held.waitingReason).toBe(why);
    // Not one was handed out: nothing waits for the computer, and nothing was written.
    const occurrences = await stack.host.store.database
      .selectFrom("triggerOccurrences")
      .select("id")
      .execute();
    expect(occurrences).toEqual([]);
    expect([before, under].filter(existsSync)).toEqual([]);

    limit("auto");
    await run(made.id);
    expect((await from(held)).status).toBeLessThan(300);
    await vi.waitFor(
      async () => {
        for (const file of [before, under]) expect(await readFile(file, "utf8")).toBe("It ran");
      },
      { interval: 200, timeout: waitMs },
    );
  }, 300_000);
});
