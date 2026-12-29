import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  transferCopyDownloadPath,
  transferCopyNames,
  type TransferCopyName,
} from "@opensteer/control-plane-protocol/main-computer";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { mainComputerStatus } from "@opensteer/database";
import { CopyEndedError, TreeCopyReceiver, receiveCopy } from "@opensteer/deployment-archive";
import Fastify from "fastify";
import { expect, it, onTestFinished, vi } from "vitest";
import { MainComputerChange, offeredMoveCopies } from "./main-computer-change.js";
import { FakeMainComputerAccount, MemoryMainComputerState } from "./main-computer.test-support.js";
import { MoveCopies, localCopy, registerMoveCopies } from "./move-copies.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const cloud = { kind: "cloud-computer", computerId: "cc_1" } as const;

it("has the files at the Cloud Computer before anybody moves, and sends only what changed at the press", async () => {
  const root = await mkdtemp(join(tmpdir(), "copy-ahead-"));
  const home = (name: TransferCopyName, ...rest: string[]) => join(root, name, ...rest);
  const there = (name: TransferCopyName, ...rest: string[]) => join(root, `at-${name}`, ...rest);
  const texts = Array.from({ length: 30 }, () => randomBytes(30_000).toString("base64"));
  for (const name of transferCopyNames) await mkdir(home(name));
  await writeFile(home("host", "own"), "the Home's own\n");
  for (const [i, text] of texts.entries()) await writeFile(home("agent-home", `${i}.md`), text);

  const state = new MemoryMainComputerState();
  await state.ensure();
  state.row!.leaseUntil = new Date(Date.now() + 3_600_000);
  const account = new FakeMainComputerAccount();
  const treeOf = (name: TransferCopyName) =>
    name === "host" ? ("host/plugins" as const) : ("agent-home" as const);
  const copies = new MoveCopies({
    open: (offer, name) =>
      localCopy({
        dataDirectory: join(root, "data"),
        deploymentId,
        offer,
        name,
        trees: [{ root: treeOf(name), directory: home(name) }],
        restMs: () => 5,
      }),
    reach: async () => true,
    agentHome: async () => home("agent-home"),
    migrations: [],
  });
  const app = Fastify();
  let sent = 0;
  app.addHook("onResponse", (_request, reply, done) => {
    sent += Number(reply.getHeader("content-length") ?? 0);
    done();
  });
  registerMoveCopies(app, copies, async (id) => offeredMoveCopies(state.row, id));
  await app.listen({ host: "127.0.0.1", port: 0 });

  /** A machine of the Cloud Computer: brings what the Account offers, for as long as it does. */
  const over = new AbortController();
  const ends: (readonly [TransferCopyName, string])[] = [];
  const offered = () => {
    const offer = account.copies.at(-1);
    return offer?.resting ? undefined : offer;
  };
  const machine = async (name: TransferCopyName) => {
    for (;;) {
      await vi.waitUntil(() => offered() ?? over.signal.aborted, { timeout: 20_000, interval: 10 });
      const offer = offered();
      if (!offer || over.signal.aborted) return;
      const { dataKey, downloadToken } = transferCopySecrets(offer, name);
      const receiver = await TreeCopyReceiver.open({
        archiveId: offer.archiveId,
        deploymentId,
        name,
        dataKey: Buffer.from(dataKey, "base64"),
        directories: { [treeOf(name)]: there(name) },
        stateDirectory: join(root, `state-${name}`),
      });
      const status = await receiveCopy({
        url: `${app.listeningOrigin}${transferCopyDownloadPath("trf_1", name)}`,
        downloadToken,
        receiver,
        pauseMs: () => 5,
        signal: over.signal,
      }).then(
        () => "has everything" as const,
        (error: unknown) => {
          if (error instanceof CopyEndedError || over.signal.aborted) return "nobody offers it";
          throw error;
        },
      );
      ends.push([name, status]);
      if (status === "has everything") return;
    }
  };
  const machines = transferCopyNames.map(machine);
  onTestFinished(async () => {
    over.abort();
    await Promise.allSettled(machines);
    app.server.closeAllConnections();
    await app.close();
    await copies.close();
    await rm(root, { recursive: true, force: true });
  });

  const seal = vi.fn(async (transferId: string) => {
    await state.seal({ transferId, at: new Date() });
  });
  const change = new MainComputerChange({
    state,
    account,
    deploymentId,
    hostInstanceId,
    copies,
    seal: { seal, unseal: async (transferId) => void (await state.unseal(transferId)) },
    archive: {
      write: async ({ archiveId }) => ({
        sizeBytes: 1,
        manifest: {
          archiveId,
          createdAt: "2026-12-07T12:00:00.000Z",
          quiesced: true,
          sourceEpoch: 1,
          hostVersion: "1.2.3",
          postgresMajor: 17,
          latestMigration: "0159_main_computer",
        },
      }),
      remove: async () => undefined,
    },
    resolveTarget: async (target) => {
      if (target.kind !== "cloud-computer") throw new Error("Only a Cloud Computer here");
      return target;
    },
    targetGone: async () => false,
    renewLease: async () => undefined,
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
  });

  await change.offer({ computerId: "cc_1", name: "Cloud Computer", copyAhead: true });
  await change.idle();
  expect(mainComputerStatus(state.row)!.waitingCloudComputer).toMatchObject({ copied: 1 });
  // Both machines end without having heard that it is over: nobody asks here any more.
  await vi.waitFor(
    () =>
      expect([...ends].sort()).toEqual([
        ["agent-home", "nobody offers it"],
        ["host", "nobody offers it"],
      ]),
    { timeout: 4_000 },
  );
  const everything = sent;
  expect(seal).not.toHaveBeenCalled();

  // The person goes on working for a while, then starts the move.
  await writeFile(home("agent-home", "7.md"), "changed since\n");
  await rm(home("agent-home", "8.md"));
  await writeFile(home("agent-home", "new.md"), "new since\n");
  await change.start(cloud);
  await change.idle();
  await Promise.all(machines);
  expect(account.transfer?.state).toBe("ready");
  expect(seal).toHaveBeenCalledTimes(1);
  expect(ends.slice(2).map(([, status]) => status)).toEqual(["has everything", "has everything"]);
  expect(await readFile(there("host", "own"), "utf8")).toBe("the Home's own\n");
  expect(await readFile(there("agent-home", "29.md"), "utf8")).toBe(texts[29]);
  expect(await readFile(there("agent-home", "7.md"), "utf8")).toBe("changed since\n");
  expect(await readFile(there("agent-home", "new.md"), "utf8")).toBe("new since\n");
  expect((await readdir(there("agent-home"))).sort()).toEqual(
    (await readdir(home("agent-home"))).sort(),
  );
  expect(everything).toBeGreaterThan(900_000);
  expect(sent - everything).toBeLessThan(10_000);
});
