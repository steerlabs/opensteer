import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import {
  TreeCopyReceiver,
  TreeCopySender,
  agentHomeArrival,
  packTree,
  unpackTree,
} from "@opensteer/deployment-archive";
import { agentHomePackPartBytes, type AgentHomeSeedId } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentHomeHandoverError,
  AgentHomePacker,
  applyAgentHomeHandover,
  type AgentHomePackRequest,
} from "./agent-home-handover.js";

const seedId = "ahs_0123456789abcdefABCDEF_-0123456" as AgentHomeSeedId;

let root: string;
let source: string;
let agentHome: string;
let dataDirectory: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-home-handover-"));
  source = join(root, "host-copy");
  agentHome = join(root, "linux", "workspace");
  dataDirectory = join(root, "runner-data");
  await mkdir(join(source, "memory", "daily"), { recursive: true });
  await writeFile(join(source, "AGENTS.md"), "be kind\n");
  await chmod(join(source, "AGENTS.md"), 0o640);
  await writeFile(join(source, "memory", "MEMORY.md"), "remember\n");
  await writeFile(join(source, "memory", "daily", "2026-12-12.md"), "today\n");
  await chmod(join(source, "memory"), 0o750);
  await symlink("AGENTS.md", join(source, "CLAUDE.md"));
  await symlink("../AGENTS.md", join(source, "memory", "rules"));
  await mkdir(agentHome, { recursive: true });
  await mkdir(dataDirectory, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function sourceTree(): Promise<Buffer> {
  const spool = await mkdtemp(join(root, "spool-"));
  const chunks: Buffer[] = [];
  for await (const chunk of packTree("agent-home", source, spool)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function fetchOnce(tree: Buffer) {
  return vi.fn(async () => Readable.from([tree]));
}

/** What a move's copy brought beside Agent home; all of it only under a seal. */
async function arriving(archiveId: string, seal: string | null) {
  const arrival = agentHomeArrival(agentHome, archiveId);
  const ids = {
    archiveId,
    deploymentId: "dep_01234567-89ab-4cde-8f01-23456789abcd",
    name: "agent-home",
    dataKey: Buffer.alloc(32, 7),
  };
  const sender = await TreeCopySender.open({
    ...ids,
    trees: [{ root: "agent-home", directory: source, withoutInstalled: true }],
    stateDirectory: await mkdtemp(join(root, "sending-")),
    restMs: () => 0,
  });
  await mkdir(arrival.folder);
  const receiver = await TreeCopyReceiver.open({ ...ids, ...arrival });
  for (;;) {
    const next = await sender.next(receiver.position, { seal });
    if (next.kind !== "part") break;
    await copyFile(next.file, receiver.arriving(next.digest));
    await receiver.hold(next.digest);
    await receiver.apply();
  }
  await sender.close();
  return arrival;
}

describe("an Agent home handover", () => {
  it("places the Host's copy into an empty Agent home once, keeping modes", async () => {
    const fetch = fetchOnce(await sourceTree());
    const input = { agentHome, dataDirectory, seedId, fetch, signal: AbortSignal.timeout(10_000) };
    await expect(applyAgentHomeHandover(input)).resolves.toBe("placed");
    expect(await readFile(join(agentHome, "AGENTS.md"), "utf8")).toBe("be kind\n");
    expect((await stat(join(agentHome, "AGENTS.md"))).mode & 0o777).toBe(0o640);
    expect((await stat(join(agentHome, "memory"))).mode & 0o777).toBe(0o750);
    expect(await readFile(join(agentHome, "memory", "daily", "2026-12-12.md"), "utf8")).toBe(
      "today\n",
    );
    // Nothing of the handover itself is left in Agent home.
    expect((await readdir(agentHome)).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "memory"]);
    expect(await readlink(join(agentHome, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(await readFile(join(agentHome, "memory", "rules"), "utf8")).toBe("be kind\n");
    // Asked again (a lost report, a restarted Host): nothing is fetched or changed.
    await writeFile(join(agentHome, "AGENTS.md"), "edited on Linux\n");
    await expect(applyAgentHomeHandover(input)).resolves.toBe("already-placed");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await readFile(join(agentHome, "AGENTS.md"), "utf8")).toBe("edited on Linux\n");
  });

  it("sets an Agent home that is already here aside, and keeps only the last one", async () => {
    const place = async (seed: AgentHomeSeedId) =>
      applyAgentHomeHandover({
        agentHome,
        dataDirectory,
        seedId: seed,
        fetch: fetchOnce(await sourceTree()),
        signal: AbortSignal.timeout(10_000),
      });
    await writeFile(join(agentHome, "AGENTS.md"), "from the first stay\n");
    await writeFile(join(agentHome, "notes.md"), "mine\n");
    await expect(place(seedId)).resolves.toBe("placed");
    expect((await readdir(agentHome)).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "memory"]);
    expect(await readFile(join(agentHome, "AGENTS.md"), "utf8")).toBe("be kind\n");
    const beside = join(root, "linux");
    expect((await readdir(beside)).sort()).toEqual(["workspace", `workspace.before-${seedId}`]);
    const aside = join(beside, `workspace.before-${seedId}`);
    expect(await readFile(join(aside, "AGENTS.md"), "utf8")).toBe("from the first stay\n");
    expect(await readFile(join(aside, "notes.md"), "utf8")).toBe("mine\n");

    // Back once more. Folders of the person's own that only look alike are left alone.
    const own = [
      "workspace.before-ahs_ZYXWVUzyxwvu0123456789-_9876543b",
      "workspace.before-ahs_notes",
      "workspace.before-the-holidays",
    ];
    for (const name of own) await mkdir(join(beside, name));
    const next = "ahs_abcdefABCDEF0123456789_-0123456a" as AgentHomeSeedId;
    await expect(place(next)).resolves.toBe("placed");
    expect((await readdir(beside)).sort()).toEqual(
      ["workspace", `workspace.before-${next}`, ...own].sort(),
    );
  });

  it("keeps what is in Agent home when the copy never comes", async () => {
    await writeFile(join(agentHome, "notes.md"), "mine\n");
    const input = { agentHome, dataDirectory, seedId, signal: AbortSignal.timeout(10_000) };
    const lost = vi.fn(async () => {
      throw new Error("The connection was lost");
    });
    for (let attempt = 0; attempt < 2; attempt += 1)
      await expect(applyAgentHomeHandover({ ...input, fetch: lost })).rejects.toThrow("lost");
    const aside = `${agentHome}.before-${seedId}`;
    expect(await readFile(join(aside, "notes.md"), "utf8")).toBe("mine\n");
    // Somebody wrote here meanwhile: that is never deleted nor mixed with the copy.
    await writeFile(join(agentHome, "later.md"), "also mine\n");
    await expect(
      applyAgentHomeHandover({ ...input, fetch: fetchOnce(await sourceTree()) }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await readdir(agentHome)).toEqual(["later.md"]);
  });

  it("clears away what a copy brought that the move did without in the end", async () => {
    const { folder } = await arriving("arc_0192f4a1-1111-4000-8000-000000000001", null);
    const fetch = fetchOnce(await sourceTree());
    await expect(
      applyAgentHomeHandover({
        agentHome,
        dataDirectory,
        seedId,
        fetch,
        signal: AbortSignal.timeout(10_000),
      }),
    ).resolves.toBe("placed");
    expect(await readdir(join(root, "linux"))).toEqual(["workspace"]);
    expect(folder.startsWith(join(root, "linux"))).toBe(true);
    expect(await readFile(join(agentHome, "AGENTS.md"), "utf8")).toBe("be kind\n");
  });

  describe("that a move's copy brought here before", () => {
    const arrivedBy = "arc_0192f4a1-1111-4000-8000-000000000001";
    const handover = (signal = AbortSignal.timeout(10_000), seed = seedId, by = arrivedBy) => ({
      agentHome,
      dataDirectory,
      seedId: seed,
      arrivedBy: by,
      signal,
      fetch: async () => {
        throw new Error("There is nothing to fetch");
      },
    });
    const beside = () => readdir(join(root, "linux")).then((names) => names.sort());
    /** The new Agent home, and the first stay's beside it. */
    async function expectPlaced(seed = seedId) {
      expect((await readdir(agentHome)).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "memory"]);
      expect(await readFile(join(agentHome, "AGENTS.md"), "utf8")).toBe("be kind\n");
      expect((await stat(join(agentHome, "memory"))).mode & 0o777).toBe(0o750);
      expect(await beside()).toEqual(["workspace", `workspace.before-${seed}`]);
    }

    it("goes into place, and an Agent home from an earlier stay is set aside", async () => {
      await writeFile(join(agentHome, "AGENTS.md"), "from the first stay\n");
      await writeFile(join(agentHome, "notes.md"), "mine\n");
      await arriving(arrivedBy, "sealed");
      await expect(applyAgentHomeHandover(handover())).resolves.toBe("placed");
      await expectPlaced();
      const aside = `${agentHome}.before-${seedId}`;
      expect(await readFile(join(aside, "AGENTS.md"), "utf8")).toBe("from the first stay\n");
      expect(await readFile(join(aside, "notes.md"), "utf8")).toBe("mine\n");
      await expect(applyAgentHomeHandover(handover())).resolves.toBe("already-placed");

      // Back once more: only the last one is kept.
      const next = "ahs_abcdefABCDEF0123456789_-0123456a" as AgentHomeSeedId;
      const again = "arc_0192f4a1-2222-4000-8000-000000000002";
      await arriving(again, "sealed");
      await expect(
        applyAgentHomeHandover(handover(AbortSignal.timeout(10_000), next, again)),
      ).resolves.toBe("placed");
      await expectPlaced(next);
    });

    it("touches nothing here until all of it has arrived", async () => {
      await writeFile(join(agentHome, "notes.md"), "mine\n");
      const { folder } = await arriving(arrivedBy, null);
      await expect(applyAgentHomeHandover(handover())).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(await readdir(agentHome)).toEqual(["notes.md"]);
      expect(await beside()).toEqual(["workspace", basename(folder)]);
    });

    it("goes on after a crash at any step, and loses neither the old nor the new", async () => {
      let crashes = 0;
      for (let step = 1; ; step += 1) {
        await rm(join(root, "linux"), { recursive: true });
        await rm(dataDirectory, { recursive: true });
        await mkdir(agentHome, { recursive: true });
        await writeFile(join(agentHome, "notes.md"), "mine\n");
        await arriving(arrivedBy, "sealed");
        // What an earlier stay left, whose handover was placed here.
        const earlier = "ahs_abcdefABCDEF0123456789_-0123456a";
        const older = `${agentHome}.before-${earlier}`;
        await mkdir(older);
        await mkdir(join(dataDirectory, "agent-home-handovers"), { recursive: true });
        await writeFile(join(dataDirectory, "agent-home-handovers", `${earlier}.placed`), "{}");
        let checks = 0;
        const crash = Object.assign(new AbortController().signal, {
          throwIfAborted: () => {
            checks += 1;
            if (checks === step) throw new Error("The computer went off");
          },
        });
        const first = await applyAgentHomeHandover(handover(crash)).catch(
          (error: unknown) => (error as Error).message,
        );
        if (first === "placed") break;
        crashes += 1;
        expect(first).toBe("The computer went off");
        // Nothing older goes before the new one is in its place.
        expect((await stat(older)).isDirectory()).toBe(true);
        await expect(applyAgentHomeHandover(handover())).resolves.toBe("placed");
        await expectPlaced();
        const aside = `${agentHome}.before-${seedId}`;
        expect(await readFile(join(aside, "notes.md"), "utf8")).toBe("mine\n");
      }
      // Before anything, after the setting aside, before the journal, and before each entry.
      expect(crashes).toBe(6);
    });
  });

  it("starts an interrupted fetch over and leaves nothing of a refused tree", async () => {
    const tree = await sourceTree();
    const cut = vi.fn(async () => Readable.from([tree.subarray(0, tree.length - 2_000)]));
    const signal = AbortSignal.timeout(10_000);
    await expect(
      applyAgentHomeHandover({ agentHome, dataDirectory, seedId, fetch: cut, signal }),
    ).rejects.toThrow();
    expect(await readdir(agentHome)).toEqual([]);
    // A staging folder a crash left behind is this handover's own and goes.
    await mkdir(join(agentHome, `.opensteer-handover-${seedId}`, "partial"), { recursive: true });
    await expect(
      applyAgentHomeHandover({ agentHome, dataDirectory, seedId, fetch: fetchOnce(tree), signal }),
    ).resolves.toBe("placed");
    expect((await readdir(agentHome)).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "memory"]);
  });

  it("resumes a placement cut off midway without refetching or taking others' files", async () => {
    const tree = await sourceTree();
    const signal = AbortSignal.timeout(10_000);
    // As a crash after the journal and the first rename would leave it.
    const staging = join(agentHome, `.opensteer-handover-${seedId}`);
    const unpacked = await unpackTree(Readable.from([tree]), "agent-home", staging);
    await mkdir(join(dataDirectory, "agent-home-handovers"), { recursive: true });
    await writeFile(
      join(dataDirectory, "agent-home-handovers", `${seedId}.placing.json`),
      JSON.stringify({
        names: ["AGENTS.md", "CLAUDE.md", "memory"],
        directoryModes: unpacked.directoryModes
          .filter((entry) => entry.segments.length > 0)
          .map(({ segments, mode }) => ({ segments, mode })),
      }),
    );
    await rename(join(staging, "AGENTS.md"), join(agentHome, "AGENTS.md"));
    const fetch = vi.fn();
    await expect(
      applyAgentHomeHandover({ agentHome, dataDirectory, seedId, fetch, signal }),
    ).resolves.toBe("placed");
    expect(fetch).not.toHaveBeenCalled();
    expect((await readdir(agentHome)).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "memory"]);
    expect((await stat(join(agentHome, "memory"))).mode & 0o777).toBe(0o750);
    expect(await readdir(join(dataDirectory, "agent-home-handovers"))).toEqual([
      `${seedId}.placed`,
    ]);

    // A resumed placement refuses a name the handover never brought.
    const other = "ahs_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ" as AgentHomeSeedId;
    await writeFile(
      join(dataDirectory, "agent-home-handovers", `${other}.placing.json`),
      JSON.stringify({ names: ["AGENTS.md"], directoryModes: [] }),
    );
    await expect(
      applyAgentHomeHandover({ agentHome, dataDirectory, seedId: other, fetch, signal }),
    ).rejects.toBeInstanceOf(AgentHomeHandoverError);
  });
});

describe("a copy of Agent home in parts", () => {
  function request(exportId: string, part: number): AgentHomePackRequest {
    return {
      bootId: `rbt_${randomUUID()}`,
      connectionGeneration: 1,
      exportId,
      part,
      requestId: randomUUID(),
      runnerId: `run_${randomUUID()}`,
      transfer: { id: randomUUID(), token: "t".repeat(43) },
      type: "host.home-files.pack",
    } as unknown as AgentHomePackRequest;
  }

  it("joins small entries once and leaves later files for the next request", async () => {
    await writeFile(join(source, "z"), "before");
    for (let i = 0; i < 64; i++) await writeFile(join(source, `a${i}`), Buffer.alloc(2048, i));
    await writeFile(join(source, "big"), Buffer.alloc(agentHomePackPartBytes, 1));
    const packer = new AgentHomePacker({ dataDirectory });
    const exportId = randomUUID();
    const signal = new AbortController().signal;
    const parts: Buffer[] = [];
    const transfers = {
      async upload(_transfer: unknown, file: { body: AsyncIterable<Uint8Array> }) {
        for await (const chunk of file.body) parts.push(Buffer.from(chunk));
      },
    };
    const concat = vi.spyOn(Buffer, "concat");
    try {
      const first = await packer.pack(source, request(exportId, 0), transfers, signal);
      expect(first).toMatchObject({ eof: false, bytes: agentHomePackPartBytes });
      const joined = concat.mock.results.reduce((sum, result) => sum + result.value.length, 0);
      expect(joined).toBeLessThanOrEqual(agentHomePackPartBytes * 2);
    } finally {
      concat.mockRestore();
    }
    // The first request cannot have read this entry yet.
    await writeFile(join(source, "z"), "added between parts");
    const last = await packer.pack(source, request(exportId, 1), transfers, signal);
    const expected = await sourceTree();
    expect(last.eof).toBe(true);
    expect(Buffer.concat(parts).equals(expected)).toBe(true);
    expect(last.sha256).toBe(createHash("sha256").update(expected).digest("hex"));
  });

  it("streams the whole tree in bounded, ordered parts whose digest proves the copy", async () => {
    await writeFile(join(source, "big.bin"), Buffer.alloc(agentHomePackPartBytes + 12_345, 5));
    const packer = new AgentHomePacker({ dataDirectory });
    const uploaded: Buffer[] = [];
    const transfers = {
      upload: vi.fn(async (_transfer, file: { body: AsyncIterable<Uint8Array>; size: number }) => {
        const chunks: Buffer[] = [];
        for await (const chunk of file.body) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        expect(bytes.byteLength).toBe(file.size);
        uploaded.push(bytes);
      }),
    };
    const exportId = randomUUID();
    const signal = AbortSignal.timeout(20_000);
    const answers = [];
    for (let part = 0; ; part += 1) {
      const answer = await packer.pack(source, request(exportId, part), transfers, signal);
      answers.push(answer);
      expect(answer.bytes).toBeLessThanOrEqual(agentHomePackPartBytes);
      if (answer.eof) break;
    }
    expect(answers.length).toBe(2);
    const whole = Buffer.concat(uploaded);
    expect(answers.at(-1)?.sha256).toBe(createHash("sha256").update(whole).digest("hex"));
    const copy = join(root, "copy");
    await unpackTree(Readable.from([whole]), "agent-home", copy);
    expect(await readFile(join(copy, "memory", "MEMORY.md"), "utf8")).toBe("remember\n");
    expect((await stat(join(copy, "big.bin"))).size).toBe(agentHomePackPartBytes + 12_345);
    // Nothing of the copy stays on this computer.
    expect(await readdir(join(dataDirectory, "agent-home-pack"))).toEqual([]);
  });

  it("refuses a part out of order and a copy that was replaced", async () => {
    await writeFile(join(source, "big.bin"), Buffer.alloc(agentHomePackPartBytes + 1, 5));
    const packer = new AgentHomePacker({ dataDirectory });
    const transfers = { upload: vi.fn(async () => undefined) };
    const signal = AbortSignal.timeout(20_000);
    const first = randomUUID();
    await packer.pack(source, request(first, 0), transfers, signal);
    await expect(packer.pack(source, request(first, 2), transfers, signal)).rejects.toMatchObject({
      code: "conflict",
    });
    const second = randomUUID();
    await packer.pack(source, request(second, 0), transfers, signal);
    await expect(packer.pack(source, request(first, 1), transfers, signal)).rejects.toMatchObject({
      code: "conflict",
    });
    await packer.close();
    expect(await readdir(join(dataDirectory, "agent-home-pack"))).toEqual([]);
  });
});
