import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { unwrapRpcResult } from "@opensteer/client/host";
import type { ThreadId } from "@opensteer/core";
import {
  hostApiVersion,
  interfaceEpoch,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import { uiBuildStampPath } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import type { PersonalRuntime } from "../runtime/personal-startup.test-support.js";
import { phoneBuild, withHome, writeMobileExport } from "./ui-builds.test-support.js";

/**
 * Review of `thin/ui-update` at a9d7c7de3: each test states a decision of the brief the branch
 * does not hold. They fail on that commit.
 */

const engine = ["--scenario=notifications", "--unique-threads"];
/** A commit of the Home's source, as `ui.get` reports one. */
const revision = (digit: number) => String(digit).repeat(40);

function toolCall(name: string, input: unknown) {
  return `[[call ${name} ${Buffer.from(JSON.stringify(input), "utf8").toString("base64url")}]]`;
}

async function say(host: PersonalRuntime, threadId: ThreadId, text: string) {
  const sent = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "thread.sendMessage",
      threadId,
      idempotencyKey: randomUUID(),
      delivery: "queue",
      content: [{ type: "text", text }],
    }),
  );
  if (sent.type !== "thread.sendMessage") throw new Error("Expected a message receipt");
  return host.waitForInput(sent.message.id, AbortSignal.timeout(60_000));
}

// Decision 3: "on the phone, a store update after which a phone reports a runtime version that
// the active mobile build wasn't made for" starts the update. The branch starts it only the first
// time the Home ever sees that runtime, from any phone, whatever was active then.
it("starts an update when the phone the build was made for moves to a runtime the Home had seen before", async () => {
  await withHome(
    async (host, home) => {
      // Another phone of the person's (a beta build, say) ran rt-2 before any custom interface.
      expect(await phoneBuild(host, "rt-2")).toBeNull();
      // The interface is made for the phone the person uses, which runs rt-1.
      expect(await phoneBuild(host, "rt-1")).toBeNull();
      await writeMobileExport(join(home, "export"));
      const published = unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "ui.publish",
          platform: "mobile",
          path: "export",
          runtimeVersions: { ios: "rt-1" },
          idempotencyKey: randomUUID(),
        }),
      );
      if (published.type !== "ui.publish") throw new Error("Expected a publication receipt");
      expect(await phoneBuild(host, "rt-1")).toBe(published.build.buildId);

      // The store update reaches that phone: it now runs rt-2 and gets the stock interface.
      expect(await phoneBuild(host, "rt-2")).toBeNull();
      const taskId = await host.observe(
        async () =>
          (
            await host.host.store.database
              .selectFrom("uiUpdates")
              .select("threadId")
              .where("platform", "=", "mobile")
              .where("threadId", "is not", null)
              .executeTakeFirst()
          )?.threadId ?? undefined,
        AbortSignal.timeout(20_000),
        "No update started for the phone that left the build's runtime",
      );
      expect(taskId).toBeTruthy();
    },
    { engineArguments: engine },
  );
});

// Decision 6: "Never let an update turn an agent's build into the person's." The branch keeps the
// replaced build's connections only when the Run that publishes is in the update task itself; a
// task the update task delegates the build to publishes it as the person's own.
it("keeps the replaced build's connection when a task the update task delegated publishes it", async () => {
  const release = {
    hostApiVersion,
    minimumHostApiVersion,
    interfaceEpoch,
    sourceRevision: revision(1),
  };
  await withHome(
    async (host, home) => {
      const database = () => host.host.store.database;
      const { ownerId } = await database()
        .selectFrom("personalSettings")
        .select("ownerId")
        .executeTakeFirstOrThrow();
      // A web build, made from the source of the release at the time.
      const write = async (folder: string, text: string) => {
        await mkdir(join(home, folder), { recursive: true });
        await writeFile(join(home, folder, "index.html"), `<!doctype html><title>${text}</title>`);
        await writeFile(
          join(home, folder, uiBuildStampPath),
          JSON.stringify({
            interfaceEpoch: release.interfaceEpoch,
            hostApiVersion: release.hostApiVersion,
            sourceRevision: release.sourceRevision,
          }),
        );
      };

      // A connected agent's interface.
      await write("theirs", "Theirs");
      const agent = await connectAgent(
        { origin: host.hostOrigin, ownerId, store: host.host.store },
        { scope: "everything" },
      );
      try {
        const result = await agent.call("opensteer_command", {
          command: { type: "ui.publish", platform: "web", path: "theirs" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({ status: "done" });
      } finally {
        await agent.close();
      }
      const theirs = await database()
        .selectFrom("uiBuilds")
        .select(["buildId", "publisherConnectionId"])
        .where("active", "=", true)
        .executeTakeFirstOrThrow();
      expect(theirs.publisherConnectionId).toBe(agent.id);

      // A big update starts the person's update task.
      release.interfaceEpoch += 1;
      release.sourceRevision = revision(2);
      await host.restartHost();
      const taskId = await host.observe(
        async () =>
          (
            await database()
              .selectFrom("uiUpdates")
              .select("threadId")
              .where("threadId", "is not", null)
              .executeTakeFirst()
          )?.threadId ?? undefined,
        AbortSignal.timeout(60_000),
        "No update task started",
      );

      // The update task hands the build and its publication to a task of its own.
      await write("updated", "Theirs, updated");
      const delegated = await say(
        host,
        taskId,
        toolCall("opensteer_task_delegate", {
          title: "Build and publish the interface",
          message: `Publish it. ${toolCall("opensteer_command", {
            command: { type: "ui.publish", platform: "web", path: "updated" },
          })}`,
        }),
      );
      expect(delegated.assistantText).not.toContain("failed");
      const updated = await host.observe(
        async () =>
          (await database()
            .selectFrom("uiBuilds")
            .select(["buildId", "publisherConnectionId", "activatorConnectionId"])
            .where("platform", "=", "web")
            .where("active", "=", true)
            .where("buildId", "!=", theirs.buildId)
            .executeTakeFirst()) ?? undefined,
        AbortSignal.timeout(60_000),
        "The delegated task published nothing",
      );
      // It is still that agent's interface: its Disconnect must still revert it.
      expect(updated).toMatchObject({
        publisherConnectionId: agent.id,
        activatorConnectionId: agent.id,
      });
    },
    { uiRelease: release, engineArguments: engine },
  );
});
