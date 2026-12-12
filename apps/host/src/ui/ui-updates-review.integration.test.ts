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
import { withHome, writePreview, activate } from "./ui-builds.test-support.js";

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
        await writePreview(join(home, folder));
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
        .where("active", "=", false)
        .executeTakeFirstOrThrow();
      expect(theirs.publisherConnectionId).toBe(agent.id);

      await activate(host, theirs.buildId);
      release.interfaceEpoch += 1;
      release.sourceRevision = revision(2);
      await host.restartHost();
      unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "ui.update",
          platform: "web",
          idempotencyKey: randomUUID(),
        }),
      );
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

      // The owner applies a first preview, then asks for a delegated adjustment in the same task.
      await write("first", "First preview");
      const first = await say(
        host,
        taskId,
        toolCall("opensteer_command", {
          command: { type: "ui.publish", platform: "web", path: "first" },
        }),
      );
      expect(first.assistantText).not.toContain("failed");
      const preview = await database()
        .selectFrom("uiBuilds")
        .select("buildId")
        .where("active", "=", false)
        .executeTakeFirstOrThrow();
      await activate(host, preview.buildId);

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
            .select(["buildId", "carriedConnectionIds", "review"])
            .where("platform", "=", "web")
            .where("active", "=", false)
            .where("buildId", "!=", theirs.buildId)
            .executeTakeFirst()) ?? undefined,
        AbortSignal.timeout(60_000),
        "The delegated task published nothing",
      );
      // It is still that agent's interface: its Disconnect must still revert it.
      expect(updated.carriedConnectionIds).toEqual([agent.id]);
      expect(updated.review).toMatchObject({ taskId, replaces: preview.buildId });
    },
    { uiRelease: release, engineArguments: engine },
  );
});
