import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelSelectionSchema, type HarnessInstanceId } from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { AcpAgentDriver } from "@opensteer/harness-acp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readTestResource } from "../server/test-host-api-request.js";
import {
  attachmentReference,
  startVerticalStack,
  type VerticalStack,
} from "./vertical-stack.test-support.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl || process.platform === "win32")(
  "ACP file delivery across engine changes",
  () => {
    let stack: VerticalStack | undefined;
    let home: string | undefined;
    afterEach(async () => {
      try {
        await stack?.close();
      } finally {
        vi.unstubAllEnvs();
        if (home) await rm(home, { recursive: true, force: true });
      }
    }, 60_000);
    it("keeps dispatching an existing conversation with files through Kiro, fx and a local command", async () => {
      home = await mkdtemp(join(tmpdir(), "opensteer-acp-stack-"));
      const bin = join(home, "bin");
      const registrations = join(home, ".config", "opensteer", "acp");
      await mkdir(bin);
      await mkdir(registrations, { recursive: true });
      await symlink(process.execPath, join(bin, "node"));
      const program = await readFile(
        new URL(
          "../../../../packages/harness-acp/src/test-fixtures/file-agent.mjs",
          import.meta.url,
        ),
      );
      for (const name of ["kiro-cli", "fx", "file-agent"])
        await writeFile(join(bin, name), program, { mode: 0o755 });
      await writeFile(
        join(registrations, "file-agent.json"),
        JSON.stringify({ executable: join(bin, "file-agent"), args: ["acp"] }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", bin + ":/usr/bin:/bin:/usr/sbin:/sbin");
      vi.stubEnv("FX_HOME", join(home, ".fx"));
      // Keep the real Runner and the three fixture drivers. Registering every
      // engine here also prepares unrelated, immutable runtime downloads.
      const harnesses = new HarnessRegistry();
      harnesses.registerDriver(
        new AcpAgentDriver({
          kind: "acp",
          cache: join(home, "runtime"),
          localDirectory: registrations,
        }),
      );
      harnesses.registerDriver(
        new AcpAgentDriver({ kind: "kiro", executable: join(bin, "kiro-cli") }),
      );
      harnesses.registerDriver(new AcpAgentDriver({ kind: "fx", executable: join(bin, "fx") }));
      stack = await startVerticalStack({
        databaseUrl: databaseUrl!,
        harnesses,
        catalogTimeoutMs: 30_000,
        runTimeoutMs: 30_000,
        harnessInstance: {
          driverKind: "acp",
          config: { agent: "file-agent" },
          sourceId: "acp-local",
          stateKind: "isolated",
        },
        additionalHarnessInstances: ["kiro", "fx"].map((kind) => ({
          driverKind: kind,
          sourceId: kind,
          config: {},
          stateKind: "ambient" as const,
        })),
      });
      const active = stack;
      const selection = (account: HarnessInstanceId) =>
        vi.waitFor(
          async () => {
            const { environments } = await readTestResource(active.api, "harness-catalog");
            const catalog = environments
              .flatMap((e) => e.harnessCatalogs)
              .find((c) => c.harnessInstanceId === account);
            if (catalog?.status !== "ready")
              throw new Error("Waiting for " + account + " " + JSON.stringify(catalog));
            const model = catalog.models.find((m) => m.isDefault)!;
            return ModelSelectionSchema.parse({
              providerId: model.providerId,
              modelId: model.modelId,
              options: {},
            });
          },
          { timeout: 20_000, interval: 200 },
        );
      const threadId = await active.createThread({
        title: "Change engines with files",
        modelSelection: await selection(active.harnessInstanceId),
      });
      const send = async (engine: string, previousReference: string | null) => {
        const reference = randomUUID();
        const text = randomUUID();
        const attachment = await active.uploadAttachment({
          name: "notes.txt",
          mediaType: "text/plain",
          bytes: Buffer.from(text),
        });
        const turn = await active.sendMessage({
          threadId,
          text: `Read this file. Reference ${reference}`,
          attachments: [attachmentReference(attachment)],
        });
        expect(JSON.parse(turn.assistantText)).toEqual({ engine, file: text, previousReference });
        const run = await active.host.store.database
          .selectFrom("runs")
          .select("providerSessionId")
          .where("id", "=", turn.runId)
          .executeTakeFirstOrThrow();
        expect(run.providerSessionId).toBeTruthy();
        return { sessionId: run.providerSessionId, reference };
      };
      const [kiro, fx] = active.additionalHarnessInstanceIds;
      if (!kiro || !fx) throw new Error("Missing installed-engine accounts");
      let previous = await send("file-agent", null);
      for (const [account, engine] of [
        [kiro, "kiro-cli"],
        [fx, "fx"],
        [active.harnessInstanceId, "file-agent"],
      ] as const) {
        const model = await selection(account);
        const changeEngine = () =>
          active.updateThreadExecution(threadId, model, {
            harnessInstanceId: account,
            expectedProviderSessionId: previous.sessionId,
          });
        if (account === fx) {
          // This version of fx offers only "ask". A rejected switch must leave
          // the previous session intact so the person can change access and retry.
          await expect(changeEngine()).rejects.toThrow(
            "cannot enforce the full-access access mode",
          );
          await active.updateThreadAccess(threadId, "approval-required");
        }
        await changeEngine();
        const next = await send(engine, previous.reference);
        expect(next.sessionId).not.toBe(previous.sessionId);
        previous = next;
      }
    }, 120_000);
  },
);
