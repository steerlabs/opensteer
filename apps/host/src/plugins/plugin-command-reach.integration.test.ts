import { hiddenTargetMessage } from "@opensteer/core";
import { createHash, randomUUID } from "node:crypto";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { commandTable, type CommandRow, type CommandType } from "@opensteer/protocol/command-table";
import { sampleCommand } from "@opensteer/protocol/test-support/command-samples";
import { expect, it } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import { startPrivateMachineHost } from "../runtime/private-machine-host.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { PagePlugins } from "./plugin-publish.test-support.js";

/**
 * A plugin a caller cannot reach reads as one that is not there, for every command that names a
 * plugin: one that does not exist, to any caller, and one outside a selected grant. The Home
 * asks the person nothing about either.
 */
it("answers plugin commands identically for missing and ungranted targets without asking the person", async () => {
  const database = await cloneTestDatabase("host");
  const close: (() => Promise<unknown>)[] = [database.drop];
  try {
    const host = await startPrivateMachineHost(database.url, { logger: false });
    close.unshift(() => host.close());
    const db = host.store.database;
    const pages = new PagePlugins(db);
    const page = async (name: string) => {
      const html = Buffer.from(`<h1>${name}</h1>`);
      const committed = await pages.commit({
        scope: { userId: host.ownerId, threadId: null, runId: null },
        name,
        publishKey: `page:${randomUUID()}`,
        html: {
          sha256: createHash("sha256").update(html).digest("hex"),
          sizeBytes: html.byteLength,
        },
      });
      return committed.appId;
    };
    const held = await page("Held");
    const ungranted = await page("Ungranted");
    const off = await page("Off");
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "access.set",
        idempotencyKey: randomUUID(),
        change: { kind: "plugin", pluginId: off, source: { kind: "plugin" }, rule: "refuse" },
      },
      { headers: host.ownerHeaders },
    );
    const missing = `app_${randomUUID()}`;

    const everything = await connectAgent(host, { scope: "everything" });
    close.unshift(() => everything.close());
    const selected = await connectAgent(host, {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: held }, access: "read-write" },
      ],
    });
    close.unshift(() => selected.close());

    /** Every command that names a plugin, aimed at `pluginId`. */
    const named = (pluginId: string) =>
      (Object.keys(commandTable) as CommandType[]).flatMap((type) => {
        const sample = sampleCommand(type).command;
        // The person supplies their account and current disclosure in Connect.
        const command =
          sample.type === "plugins.webhook.setup.complete"
            ? {
                type: sample.type,
                pluginId,
                webhookId: sample.webhookId,
                idempotencyKey: randomUUID(),
              }
            : sample.type === "plugins.account.link"
              ? {
                  type: sample.type,
                  pluginId,
                  requirement: sample.requirement,
                  scope: sample.scope,
                  idempotencyKey: randomUUID(),
                }
              : { ...sample, pluginId, idempotencyKey: randomUUID() };
        const governed = (commandTable[type] as CommandRow).governs(command as never);
        return governed.kind === "plugin" && governed.id === pluginId ? [command] : [];
      });
    expect(named(missing).map(({ type }) => type)).toContain("plugins.share.grant");
    const answer = async (agent: typeof everything, command: object) =>
      (await agent.call("opensteer_command", { command })).structuredContent;
    const requests = async () =>
      Number(
        (
          await db
            .selectFrom("requests")
            .select((eb) => eb.fn.countAll<string>().as("count"))
            .executeTakeFirstOrThrow()
        ).count,
      );
    const before = await requests();
    const notFound = {
      error: { code: "not_found", message: hiddenTargetMessage, next: null },
    };

    const wrong: string[] = [];
    const missingAnswers = new Map<CommandType, string>();
    for (const [label, agent, pluginId] of [
      ["everything, missing", everything, missing],
      ["selected, missing", selected, missing],
      ["selected, ungranted", selected, ungranted],
      ["selected, ungranted and off", selected, off],
    ] as const)
      for (const command of named(pluginId)) {
        const answered = JSON.stringify(await answer(agent, command));
        if (label === "selected, missing") missingAnswers.set(command.type, answered);
        // This grant has no computer. The command itself is unavailable before any target lookup.
        const unavailable = [
          "plugins.publish",
          "plugins.server.start",
          "plugins.server.install",
        ].includes(command.type);
        const expected =
          label === "selected, ungranted and off" || label === "selected, ungranted"
            ? missingAnswers.get(command.type)
            : label === "selected, missing" && unavailable
              ? JSON.stringify({
                  error: {
                    code: "access_denied",
                    message: "This connection doesn't have access to that command.",
                    next: null,
                  },
                })
              : JSON.stringify(notFound);
        if (answered !== expected) wrong.push(`${label} / ${command.type}: ${answered}`);
      }
    // The access switch also takes the names tools list under. One that names no server and no
    // device's data app is as absent as a plugin that is not there; a page plugin has no server.
    for (const pluginId of [
      `app_server_${missing}`,
      `app_server_${held}`,
      `app_device_${randomUUID()}`,
    ])
      for (const [label, agent] of [
        ["everything", everything],
        ["selected", selected],
      ] as const)
        for (const rule of ["refuse", "allow"] as const) {
          const answered = JSON.stringify(
            await answer(agent, {
              type: "access.set",
              idempotencyKey: randomUUID(),
              change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule },
            }),
          );
          if (answered !== JSON.stringify(notFound))
            wrong.push(`${label} / access.set ${rule} ${pluginId}: ${answered}`);
        }
    expect(wrong).toEqual([]);
    expect(await requests()).toBe(before);

    expect(
      await answer(
        everything,
        named(off).find(({ type }) => type === "plugins.rename")!,
      ),
    ).toMatchObject({
      error: { code: "access_denied", message: "This plugin is Off for agents." },
    });

    // The same commands do reach a plugin that is there and in the grant.
    const rename = named(held).find(({ type }) => type === "plugins.rename")!;
    expect(await answer(everything, rename)).toMatchObject({ status: "done" });
    expect(await answer(selected, { ...rename, idempotencyKey: randomUUID() })).toMatchObject({
      status: "done",
    });
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 240_000);
