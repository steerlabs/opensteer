import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CopyEndedError,
  CopyLostError,
  SameNameError,
  TreeCopyReceiver,
  TreeCopySender,
  copyAnswerHeader,
  copySameNameHeader,
  receiveCopy,
  sameNameHeader,
  sameNamesIn,
  type ReceiveCopyOptions,
} from "./index.js";

const copy = {
  archiveId: "arc_00000000-0000-4000-8000-000000000002",
  deploymentId: "dep_00000000-0000-4000-8000-000000000001",
  name: "agent-home",
  dataKey: randomBytes(32),
};

let root: string;
let home: string;
let there: string;
let from: TreeCopySender;
let server: Server;
let url: string;
let sealed: boolean;
/** What the line does to the next answers: cuts one after so many bytes, or refuses it. */
let line: ("cut" | "refuse" | "alter" | "empty")[];
let served: { part: number; from: number }[];
let ended: boolean;
/** Somebody else answers 409 at the source's address, as an Opensteer that has moved does. */
let moved: boolean;
let askedMoved: number;
let finalAnswerLost: boolean;
let cuts: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "copy-fetch-"));
  home = join(root, "home");
  there = join(root, "there");
  await mkdir(home);
  for (let i = 0; i < 12; i += 1) await writeFile(join(home, `f${i}`), randomBytes(200_000));
  from = await TreeCopySender.open({
    ...copy,
    trees: [{ root: "agent-home", directory: home }],
    stateDirectory: join(root, "sender"),
    partBytes: 500_000,
    restMs: () => 0,
  });
  sealed = true;
  line = [];
  served = [];
  ended = false;
  moved = false;
  askedMoved = 0;
  finalAnswerLost = false;
  cuts = 0;
  server = createServer((request, response) => {
    void (async () => {
      const query = new URL(request.url!, "http://source").searchParams;
      const trouble = line.shift();
      const answer = (status: number, headers = {}) =>
        void response.writeHead(status, headers).end();
      if (moved) {
        askedMoved += 1;
        return answer(409);
      }
      if (ended || request.headers.authorization !== "Bearer the-token") return answer(404);
      if (trouble === "refuse") return answer(502);
      const next = await from
        .next(
          { part: Number(query.get("part")), chain: query.get("chain")! },
          { seal: sealed ? "first" : null },
        )
        .catch((error: unknown) => {
          if (error instanceof CopyLostError) return null;
          throw error;
        });
      if (!next) return answer(409, { [copyAnswerHeader]: "start-over" });
      if (next.kind === "complete" && finalAnswerLost) {
        // It heard that everything is there, and the other Opensteer took over; its answer is lost.
        ended = true;
        return void response.destroy();
      }
      if (next.kind !== "part") return answer(204, { [copyAnswerHeader]: next.kind });
      const etag = `"${next.digest}"`;
      if (trouble === "empty")
        return answer(200, { etag, [copyAnswerHeader]: "part", "content-length": 0 });
      const range = /^bytes=(\d+)-$/u.exec(request.headers.range ?? "")?.[1];
      const start = range && request.headers["if-range"] === etag ? Number(range) : 0;
      served.push({ part: next.part, from: start });
      response.writeHead(start ? 206 : 200, {
        [copyAnswerHeader]: next.final ? "last-part" : "part",
        etag,
        "content-length": next.sizeBytes - start,
        ...(start
          ? { "content-range": `bytes ${start}-${next.sizeBytes - 1}/${next.sizeBytes}` }
          : {}),
      });
      if (trouble === "cut") {
        response.write((await readFile(next.file)).subarray(start, start + 150_000));
        await vi.waitFor(async () => expect(await halfArrived()).toBe(start + 150_000));
        response.destroy();
        cuts += 1;
      } else if (trouble === "alter") {
        const bytes = await readFile(next.file);
        bytes[bytes.length - 100]! ^= 1;
        response.end(bytes.subarray(start));
      } else createReadStream(next.file, { start }).pipe(response);
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/copy`;
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await from.close();
  await rm(root, { recursive: true, force: true });
});

/** How much of a part lies on the target's disk that is not whole yet. */
async function halfArrived(): Promise<number> {
  const names = await readdir(join(root, "receiver"));
  const half = names.find((name) => /^part-\d+\./u.test(name));
  return half ? (await stat(join(root, "receiver", half))).size : 0;
}

const receiver = () =>
  TreeCopyReceiver.open({
    ...copy,
    directories: { "agent-home": there },
    stateDirectory: join(root, "receiver"),
  });
const receive = async (options: Partial<ReceiveCopyOptions> = {}) =>
  receiveCopy({
    url,
    downloadToken: "the-token",
    receiver: await receiver(),
    pauseMs: () => 5,
    ...options,
  });
const arrived = async () => {
  for (let i = 0; i < 12; i += 1)
    if (!(await readFile(join(there, `f${i}`))).equals(await readFile(join(home, `f${i}`))))
      return false;
  return true;
};

it("brings everything over a line that breaks again and again, going on inside a part", async () => {
  line = ["cut", "refuse", "cut", "cut", "refuse"];
  await receive();
  expect(await arrived()).toBe(true);
  // The first part was cut three times, and each time taken up where it broke.
  expect(served.filter((answer) => answer.part === 1).map((answer) => answer.from)).toEqual([
    0, 150_000, 300_000, 450_000,
  ]);
  expect(served.filter((answer) => answer.from === 0).map((answer) => answer.part)).toEqual([
    ...new Set(served.map((answer) => answer.part)),
  ]);
});

it("never joins two sealings of a part, and takes nothing altered or empty", async () => {
  // Half of the first part arrives; then the source loses its folder and seals the part anew.
  line = ["cut"];
  const stop = new AbortController();
  const stopping = receive({ signal: stop.signal, pauseMs: () => 60_000 });
  await vi.waitFor(() => expect(cuts).toBe(1));
  stop.abort(new Error("Stopped"));
  await expect(stopping).rejects.toThrow();
  const half = (await (await receiver()).begun())!;
  await from.close();
  await rm(join(root, "sender"), { recursive: true });
  from = await TreeCopySender.open({
    ...copy,
    trees: [{ root: "agent-home", directory: home }],
    stateDirectory: join(root, "sender"),
    partBytes: 500_000,
    restMs: () => 0,
  });
  served = [];
  line = ["empty", "alter", "alter"];
  await receive();
  expect(await arrived()).toBe(true);
  expect(half.bytes).toBe(150_000);
  expect(served.every((answer) => answer.from === 0)).toBe(true);
});

it("goes on after it was stopped in the middle, without asking for what it has", async () => {
  const stop = new AbortController();
  const stopping = receive({ signal: stop.signal });
  await vi.waitFor(() => expect(served.length).toBeGreaterThan(2), {
    interval: 1,
    timeout: 10_000,
  });
  stop.abort(new Error("The computer restarts"));
  await expect(stopping).rejects.toThrow("The computer restarts");
  const had = (await receiver()).position.part;
  expect(had).toBeGreaterThan(0);
  served = [];
  await receive();
  expect(served[0]!.part).toBe(had + 1);
  expect(await arrived()).toBe(true);
});

it("waits for the seal, and takes what changed until then", async () => {
  sealed = false;
  const receiving = receive();
  await vi.waitFor(async () => expect(await arrived()).toBe(true), {
    interval: 10,
    timeout: 10_000,
  });
  await writeFile(join(home, "f3"), "changed while everybody worked");
  sealed = true;
  await receiving;
  expect(await arrived()).toBe(true);
});

it("starts over when the source no longer knows where it was", async () => {
  await receive();
  await from.close();
  await rm(join(root, "sender"), { recursive: true });
  from = await TreeCopySender.open({
    ...copy,
    trees: [{ root: "agent-home", directory: home }],
    stateDirectory: join(root, "sender"),
    partBytes: 500_000,
    restMs: () => 0,
  });
  await writeFile(join(home, "f3"), "newer");
  await receive();
  expect(await arrived()).toBe(true);
});

it("tells the source which two names its disk takes for one, each time it meets them", async () => {
  const names = new SameNameError("notes/caf\u00e9.md", "notes/Caf\u00e9.md");
  const heard: unknown[] = [];
  server.prependListener("request", ({ headers }) => heard.push(headers[copySameNameHeader]));
  for (const line of ["there", "gone"]) {
    const refusing = await receiver();
    refusing.apply = async () => {
      if (line === "gone") server.closeAllConnections();
      throw names;
    };
    await expect(receive({ receiver: refusing })).rejects.toBe(names);
  }
  const told = heard.filter((header) => header !== undefined);
  expect(told.length).toBeGreaterThan(0);
  expect(new Set(told.map((header) => JSON.stringify(sameNamesIn(String(header)))))).toEqual(
    new Set([JSON.stringify(names.paths)]),
  );
});

it("reads two names only from what says exactly that", () => {
  const said = (...paths: [string, string]) => sameNameHeader({ paths });
  for (const paths of [
    ["a", "A"],
    ["plans/caf\u00e9.md", "plans/cafe\u0301.md"],
    // Joined into one picture by a character that isn't seen.
    ["\u{1f468}\u200d\u{1f467} Us", "\u{1f468}\u200d\u{1f467} us"],
  ] as [string, string][])
    expect(sameNamesIn(said(...paths))).toEqual(paths);
  for (const other of [
    "",
    "1",
    "é.é",
    `${said("a", "A")}.${said("a", "A")}`,
    said("a", "a"),
    said("a", "b"),
    said("a/x", "A/x"),
    said("a", "b/A"),
    said("../a", "../A"),
    said("/a", "/A"),
    said("a/", "A/"),
    said("a//b", "a//B"),
    ...["\0", "\n", "\u0085", "\u2028", "\u200e", "\u061c", "\u202e", "\u2066"].map((unseen) =>
      said(`a${unseen}b`, `A${unseen}b`),
    ),
  ])
    expect(sameNamesIn(other), other).toBeNull();
});

it("ends when the source no longer offers the copy, or never did", async () => {
  await expect(receive({ downloadToken: "another" })).rejects.toBeInstanceOf(CopyEndedError);
  ended = true;
  await expect(receive()).rejects.toBeInstanceOf(CopyEndedError);
});

it("keeps a complete copy whatever answers at the source's address once Opensteer has moved", async () => {
  await receive();
  // Started again, as it is while the move may still be given up. The new Opensteer knows no copy.
  ended = true;
  await receive();
  expect(await arrived()).toBe(true);
  // The old one, moved but still up, is no source that lost its place either.
  [ended, moved] = [false, true];
  const stop = new AbortController();
  const asking = receive({ signal: stop.signal });
  await vi.waitFor(() => expect(askedMoved).toBeGreaterThan(2), { interval: 5 });
  stop.abort(new Error("Stopped"));
  await expect(asking).rejects.toThrow();
  expect((await receiver()).complete).toBe(true);
  expect(await arrived()).toBe(true);
});

it("is done when the last answer is lost and the source is gone after it", async () => {
  finalAnswerLost = true;
  await receive();
  expect(ended).toBe(true);
  expect(await arrived()).toBe(true);
});
