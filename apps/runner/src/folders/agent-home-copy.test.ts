import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { DeploymentIdSchema } from "@opensteer/core";
import { ServedCopy, TreeCopyReceiver } from "@opensteer/deployment-archive";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentHomeCopy, type AgentHomeCopyRequest } from "./agent-home-copy.js";
import type { AgentHomePackUpload } from "./agent-home-handover.js";

const ids = {
  archiveId: "arc_0192f4a1-1111-4000-8000-000000000001",
  deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
};
const key = Buffer.alloc(32, 7);
const signal = AbortSignal.timeout(20_000);

let root: string;
let agentHome: string;
let copy: AgentHomeCopy;
let sent: Buffer[];
const transfers: AgentHomePackUpload = {
  async upload(_transfer, file) {
    const bytes = await buffer(file.body as never);
    expect(bytes.byteLength).toBe(file.size);
    sent.push(bytes);
  },
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-home-copy-"));
  agentHome = join(root, "home");
  await mkdir(join(agentHome, "memory"), { recursive: true });
  await writeFile(join(agentHome, "AGENTS.md"), "be kind\n");
  await writeFile(join(agentHome, "memory", "MEMORY.md"), "remember\n");
  copy = new AgentHomeCopy(join(root, "data"));
  sent = [];
});
afterEach(async () => {
  await copy.close();
  await rm(root, { recursive: true, force: true });
});

const ask = (change: Partial<AgentHomeCopyRequest> = {}) =>
  copy.answer(
    agentHome,
    {
      ...ids,
      dataKey: key.toString("base64"),
      position: { part: 0, chain: "0".repeat(64) },
      seal: null,
      type: "host.home-files.copy",
      requestId: randomUUID(),
      ...change,
    } as AgentHomeCopyRequest,
    transfers,
    signal,
  );
const send = (digest: string, start: number, length: number) => ({
  send: { digest, start, length, transfer: { id: randomUUID(), token: "t".repeat(43) } },
});
/** The part there is now; anything else fails the test. */
async function part(change: Partial<AgentHomeCopyRequest> = {}) {
  const { next } = await ask(change);
  if (typeof next === "string") throw new Error(`No part, but ${next}`);
  return next;
}

it("sends each part from any byte on until the target has everything under the seal", async () => {
  const there = join(root, "there");
  const receiver = await TreeCopyReceiver.open({
    ...ids,
    name: "agent-home",
    dataKey: key,
    directories: { "agent-home": there },
    stateDirectory: join(root, "receiver"),
  });
  const first = await part();
  // Asked what is next, it says so and sends nothing.
  expect(sent).toEqual([]);
  await ask(send(first.digest, 0, first.sizeBytes));
  await ask(send(first.digest, 10, 20));
  expect(sent[0]!.byteLength).toBe(first.sizeBytes);
  expect(sent[1]).toEqual(sent[0]!.subarray(10, 30));
  await writeFile(receiver.arriving(first.digest), sent[0]!);
  await receiver.hold(first.digest);
  await receiver.apply();

  // Another connection of this Runner: it knows what the target has.
  await copy.close();
  copy = new AgentHomeCopy(join(root, "data"));
  await writeFile(join(agentHome, "AGENTS.md"), "the last word\n");
  const seal = "sealed";
  const last = await part({ position: receiver.position, seal });
  expect(last).toMatchObject({ final: true });
  await ask({ position: receiver.position, seal, ...send(last.digest, 0, last.sizeBytes) });
  await writeFile(receiver.arriving(last.digest), sent.at(-1)!);
  await receiver.hold(last.digest);
  await receiver.apply();
  expect(await ask({ position: receiver.position, seal })).toMatchObject({
    next: "complete",
    progress: { completed: seal },
  });
  expect(await readFile(join(there, "AGENTS.md"), "utf8")).toBe("the last word\n");
  expect(await readFile(join(there, "memory", "MEMORY.md"), "utf8")).toBe("remember\n");
});

it("sends nothing but the part that was named, and knows no position it did not give", async () => {
  const { sizeBytes, digest } = await part();
  await expect(ask(send("0".repeat(64), 0, 1))).rejects.toMatchObject({ code: "conflict" });
  await expect(ask(send(digest, sizeBytes, 1))).rejects.toMatchObject({ code: "conflict" });
  await expect(ask(send(digest, 1, sizeBytes))).rejects.toMatchObject({ code: "conflict" });
  expect(sent).toEqual([]);
  expect(await ask({ position: { part: 7, chain: "a".repeat(64) } })).toMatchObject({
    next: "lost",
  });
});

it("keeps one move's copy, never an earlier one's", async () => {
  await part();
  const archiveId = "arc_0192f4a1-2222-4000-8000-000000000002";
  await part({ archiveId });
  expect(await readdir(join(root, "data", "agent-home-copy"))).toEqual([archiveId]);
});

it("keeps ownership through a second close and a new request for the same folder", async () => {
  await part();
  const finish = Promise.withResolvers<void>();
  const close = ServedCopy.prototype.close;
  const closing = vi.spyOn(ServedCopy.prototype, "close").mockImplementationOnce(async function (
    this: ServedCopy,
  ) {
    await finish.promise;
    await close.call(this);
  });
  const order: string[] = [];
  const first = copy.close().then(() => order.push("closed"));
  const second = copy.close().then(() => order.push("closed again"));
  const resumed = part().then(() => order.push("resumed"));
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closing).toHaveBeenCalledOnce();
    expect(order).toEqual([]);
  } finally {
    finish.resolve();
    await Promise.all([first, second, resumed]);
    closing.mockRestore();
  }
  expect(order).toEqual(["closed", "closed again", "resumed"]);
});
