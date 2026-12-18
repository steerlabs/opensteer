import { createId } from "@opensteer/core";
import type { PendingAgentEvent } from "@opensteer/protocol";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunJournal, cleanupPriorRunJournals } from "./run-journal.js";

vi.mock("node:fs/promises", { spy: true });

const runId = createId("run");
const address = {
  bindingGeneration: 1,
  emittedAt: new Date(0).toISOString(),
  environmentId: createId("environment"),
  runId,
  threadId: createId("thread"),
};
const executionId = `${runId}-1`;

function message(ordinal: number, text = `Message ${ordinal}`): PendingAgentEvent {
  return {
    ...address,
    data: { content: [{ text, type: "text" }], messageId: createId("message") },
    ordinal,
    type: "assistant.message",
  };
}

function retry(ordinal: number): PendingAgentEvent {
  return {
    ...address,
    data: { attempt: 1, maxAttempts: 3, message: "Retrying", status: "retrying" },
    ordinal,
    type: "run.retry",
  };
}

function completed(ordinal: number): PendingAgentEvent {
  return { ...address, data: { status: "completed" }, ordinal, type: "run.completed" };
}

describe("RunJournal", () => {
  let stateDirectory: string;
  let directory: string;
  let journal: RunJournal | undefined;

  beforeEach(async () => {
    stateDirectory = await mkdtemp(join(tmpdir(), "opensteer-run-journal-"));
    directory = join(stateDirectory, "run-journals");
  });

  afterEach(async () => {
    await journal?.dispose();
    journal = undefined;
    await rm(stateDirectory, { force: true, recursive: true });
  });

  function create(maxMemoryBytes: number, firstOrdinal = 0): RunJournal {
    journal = new RunJournal({ executionId, firstOrdinal, maxMemoryBytes, stateDirectory });
    return journal;
  }

  it("keeps events under the watermark in memory and forgets the acknowledged prefix", async () => {
    const log = create(8_192, 12);
    const first = message(12);
    const second = message(13);
    await log.append(first);
    await log.append(second);
    expect(await readdir(stateDirectory)).toEqual([]);
    expect(await log.get(12)).toBe(first);
    expect(await log.get(13)).toBe(second);
    await log.acknowledge(12);
    expect(log.firstOrdinal).toBe(13);
    expect(await log.get(12)).toBeUndefined();
    expect(await log.get(13)).toBe(second);
    await log.acknowledge(13);
    expect(log.empty).toBe(true);
    expect(log.retainedBytes).toBe(0);
    expect(log.nextOrdinal).toBe(14);
  });

  it("spills the existing prefix, reads across chunks, and rewinds to a partial ack", async () => {
    const log = create(1_024, 4);
    const events = [message(4), message(5, "한\n🙂".repeat(15_000)), message(6), completed(7)];
    await log.append(events[0]!);
    expect(await readdir(stateDirectory)).toEqual([]);
    for (const event of events.slice(1)) await log.append(event);
    const [file] = await readdir(directory);
    const path = join(directory, file!);
    const ndjson = events.map((event) => JSON.stringify(event) + "\n").join("");
    expect(await readFile(path, "utf8")).toBe(ndjson);
    expect(log.retainedBytes).toBe(Buffer.byteLength(ndjson));
    if (process.platform !== "win32") {
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    for (const event of events) expect(await log.get(event.ordinal)).toEqual(event);
    await log.acknowledge(5);
    await log.acknowledge(4);
    expect(log.firstOrdinal).toBe(6);
    expect(await log.get(5)).toBeUndefined();
    expect(await log.get(6)).toEqual(events[2]);
    expect(await log.get(7)).toEqual(events[3]);
    expect(log.retainedBytes).toBeLessThan(1_024);
    await log.acknowledge(7);
    expect(await readdir(directory)).toEqual([]);
    await log.append(message(8));
    expect(await readdir(directory)).toEqual([]);
  });

  it("reclaims the acknowledged prefix of a spill that never drains", async () => {
    const log = create(16_384);
    await log.append(message(0, "x".repeat(17_000)));
    for (let ordinal = 1; ordinal <= 64; ordinal += 1) {
      const newest = message(ordinal, "x".repeat(2_000));
      await log.append(newest);
      expect(await log.get(ordinal)).toEqual(newest);
      await log.acknowledge(ordinal - 1);
      expect(log.firstOrdinal).toBe(ordinal);
      expect(log.retainedBytes).toBeLessThan(20_000);
      expect(await log.get(ordinal)).toEqual(newest);
    }
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    const [file] = files;
    expect(file).not.toBe(`${executionId}.1.ndjson`);
    expect((await stat(join(directory, file!))).size).toBe(log.retainedBytes);
  });

  it("keeps the readable suffix and its ACK when compaction cannot create the next file", async () => {
    const log = create(0);
    const retained = message(1, "x".repeat(2_000));
    await log.append(message(0, "x".repeat(4_000)));
    await log.append(retained);
    const nextPath = join(directory, `${executionId}.2.ndjson`);
    await writeFile(nextPath, "unavailable");
    expect(await log.acknowledge(0)).toMatchObject({ message: expect.stringContaining("compact") });
    expect(log.firstOrdinal).toBe(1);
    expect(await log.get(1)).toEqual(retained);
    await rm(nextPath);
    const newest = message(2);
    await log.append(newest);
    expect(await log.acknowledge(1)).toBeUndefined();
    expect(log.retainedBytes).toBeLessThan(1_024);
    expect(await log.get(2)).toEqual(newest);
  });

  it("keeps compacting while an obsolete spill is busy and removes it on disposal", async () => {
    const log = create(0);
    const firstPath = join(directory, `${executionId}.1.ndjson`);
    const { rm: remove } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let busy = true;
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (path === firstPath && busy) {
        throw Object.assign(new Error("File is busy"), { code: "EBUSY" });
      }
      await remove(path, options);
    });
    try {
      await log.append(message(0, "x".repeat(8_000)));
      await log.append(message(1, "x".repeat(4_000)));
      const retained = message(2);
      await log.append(retained);
      expect(await log.acknowledge(0)).toBeUndefined();
      expect(await log.acknowledge(1)).toBeUndefined();
      expect(await log.get(2)).toEqual(retained);
      expect((await readdir(directory)).sort()).toEqual([
        `${executionId}.1.ndjson`,
        `${executionId}.3.ndjson`,
      ]);

      busy = false;
      await log.dispose();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      vi.mocked(rm).mockReset();
    }
  });

  it.each([0, 16_384])(
    "strips retries and renumbers only unacknowledged events (watermark %d)",
    async (maxMemoryBytes) => {
      const log = create(maxMemoryBytes);
      const remaining = message(3);
      for (const event of [message(0), retry(1), retry(2), remaining, retry(4)]) {
        await log.append(event);
      }
      // A terminal event held in RAM after a disk write failure uses the same ordinals.
      log.keepTerminal(completed(5));
      await log.acknowledge(1);
      await log.stripRetries();
      expect(log.firstOrdinal).toBe(2);
      expect(log.nextOrdinal).toBe(4);
      expect(await log.get(2)).toEqual({ ...remaining, ordinal: 2 });
      expect(await log.get(3)).toEqual(completed(3));
      expect(await log.get(4)).toBeUndefined();
      await log.acknowledge(3);
      if (maxMemoryBytes === 0) expect(await readdir(directory)).toEqual([]);
    },
  );

  it("drains a journal containing only unacknowledged retries", async () => {
    const log = create(0, 10);
    await log.append(retry(10));
    await log.stripRetries();
    expect(log.nextOrdinal).toBe(10);
    expect(log.empty).toBe(true);
    expect(await readdir(directory)).toEqual([]);
  });

  it("keeps the committed memory prefix when the spill cannot be opened", async () => {
    const log = create(1_024);
    const first = message(0);
    await log.append(first);
    await writeFile(directory, "no directory");
    await expect(log.append(message(1, "x".repeat(2_000)))).rejects.toThrow(
      "The Runner could not write its Run event journal",
    );
    expect(log.nextOrdinal).toBe(1);
    expect(await log.get(0)).toEqual(first);
    log.keepTerminal(completed(1));
    expect(await log.get(1)).toEqual(completed(1));
  });

  it("deletes an unacknowledged spill on disposal", async () => {
    const log = create(0);
    await log.append(message(0));
    await log.dispose();
    await log.dispose();
    expect(log.empty).toBe(true);
    expect(await log.get(0)).toBeUndefined();
    expect(await readdir(directory)).toEqual([]);
  });

  it("retries obsolete spill deletion in the background after final-ACK EBUSY", async () => {
    const log = create(0);
    await log.append(message(0));
    vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
    try {
      await log.acknowledge(0);
      expect(await readdir(directory)).toHaveLength(1);
      await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]), {
        timeout: 2_000,
      });
    } finally {
      vi.mocked(rm).mockReset();
    }
  });

  it("cleans orphaned spills and incomplete rewrites from a previous boot", async () => {
    await mkdir(directory);
    await writeFile(join(directory, "old.ndjson"), "{}\n");
    await writeFile(join(directory, "old.ndjson.rewrite"), "{}\n");
    await writeFile(join(stateDirectory, "other-state"), "preserved");
    await cleanupPriorRunJournals(stateDirectory);
    await cleanupPriorRunJournals(stateDirectory);
    expect(await readdir(stateDirectory)).toEqual(["other-state"]);
  });

  it("strips message phases and assistant.message.phase events on downgrade, rebasing ordinals", async () => {
    const log = create(8_192, 0);
    const msgId = createId("message");
    const first: PendingAgentEvent = {
      ...address,
      data: {
        content: [{ text: "First answer", type: "text" }],
        messageId: msgId,
        phase: "commentary",
      },
      ordinal: 0,
      type: "assistant.message",
    };
    const promotion: PendingAgentEvent = {
      ...address,
      data: { messageId: msgId, phase: "final_answer" },
      ordinal: 1,
      type: "assistant.message.phase",
    };
    const second = message(2, "Trailing note");
    await log.append(first);
    await log.append(promotion);
    await log.append(second);

    await log.stripMessagePhases();
    expect(log.nextOrdinal).toBe(2);
    const zero = await log.get(0);
    expect(zero).toMatchObject({
      ordinal: 0,
      type: "assistant.message",
      data: { messageId: msgId, content: [{ text: "First answer", type: "text" }] },
    });
    expect(zero?.type === "assistant.message" && "phase" in zero.data).toBe(false);
    expect(await log.get(1)).toMatchObject({
      ordinal: 1,
      type: "assistant.message",
      data: { content: [{ text: "Trailing note", type: "text" }] },
    });
    expect(await log.get(2)).toBeUndefined();
  });
});
