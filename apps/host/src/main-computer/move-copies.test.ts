import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import {
  transferCopyDownloadPath,
  type TransferCopyName,
} from "@opensteer/control-plane-protocol/main-computer";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  CopyLostError,
  TreeCopyReceiver,
  copyAnswerHeader,
  copyContinuesRunsHeader,
  copyMigrationHeader,
  copySameNameHeader,
  receiveCopy,
  sameNameHeader,
} from "@opensteer/deployment-archive";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MoveCopies,
  localCopy,
  registerMoveCopies,
  type CopySource,
  type MoveCopyOffer,
} from "./move-copies.js";
import { transferFolder } from "./transfer-archive.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const first = { part: 0, chain: "0".repeat(64) };

let root: string;
let app: FastifyInstance;
let copies: MoveCopies;
let offer: MoveCopyOffer | null;
let spare: boolean;
/** While set, the look at the network waits for it. */
let looking: Promise<void> | undefined;
let looks: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "move-copies-"));
  spare = false;
  looking = undefined;
  looks = 0;
  for (const name of ["host", "agent-home"]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "file"), `of ${name}\n`);
  }
  offer = {
    transferId: "dtr_1",
    archiveId: "arc_00000000-0000-4000-8000-000000000001",
    dataKey: randomBytes(32).toString("base64"),
    downloadToken: `otd_${"D".repeat(43)}`,
    seal: null,
  };
  copies = new MoveCopies({
    open: (offer, name) =>
      localCopy({
        dataDirectory: join(root, "data"),
        deploymentId,
        offer,
        name,
        trees: [
          { root: name === "host" ? "host/plugins" : "agent-home", directory: join(root, name) },
        ],
        restMs: () => 0,
      }),
    reach: async () => true,
    agentHome: async () => join(root, "agent-home"),
    migrations: ["0001_first", "0002_second"],
    spareNetwork: async () => {
      looks += 1;
      await looking;
      return spare;
    },
  });
  app = Fastify();
  registerMoveCopies(app, copies, async (transferId) =>
    offer?.transferId === transferId ? offer : null,
  );
  await app.listen({ host: "127.0.0.1", port: 0 });
});
afterEach(async () => {
  app.server.closeAllConnections();
  await app.close();
  await copies.close();
  await rm(root, { recursive: true, force: true });
});

const address = (name: string, transferId = "dtr_1") =>
  `${app.listeningOrigin}${transferCopyDownloadPath(transferId, name as TransferCopyName)}`;
const secrets = (name: TransferCopyName) => transferCopySecrets(offer!, name);
const ask = (
  name: string,
  token = secrets(name as TransferCopyName).downloadToken,
  headers = {},
  url = address(name),
) =>
  fetch(`${url}?part=${first.part}&chain=${first.chain}`, {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
const receiver = (name: TransferCopyName) =>
  TreeCopyReceiver.open({
    archiveId: offer!.archiveId,
    deploymentId,
    name,
    dataKey: Buffer.from(secrets(name).dataKey, "base64"),
    directories: { [name === "host" ? "host/plugins" : "agent-home"]: join(root, `at-${name}`) },
    stateDirectory: join(root, `state-${name}`),
  });

it("serves both copies side by side until each target has everything under the seal", async () => {
  const bringing = (["host", "agent-home"] as const).map(async (name) =>
    receiveCopy({
      url: address(name),
      downloadToken: secrets(name).downloadToken,
      receiver: await receiver(name),
      pauseMs: () => 5,
    }),
  );
  await vi.waitFor(() => expect(copies.caughtUp).toBe(true), { timeout: 4_000 });
  expect(copies.asked).toBe(true);
  expect(copies.fraction).toBe(1);
  expect(copies.completed("sealed")).toBe(false);
  await writeFile(join(root, "agent-home", "file"), "the last word\n");
  offer = { ...offer!, seal: "sealed" };
  await Promise.all(bringing);
  await vi.waitFor(() => expect(copies.completed("sealed")).toBe(true), { timeout: 4_000 });
  expect(await readFile(join(root, "at-host", "file"), "utf8")).toBe("of host\n");
  expect(await readFile(join(root, "at-agent-home", "file"), "utf8")).toBe("the last word\n");
});

it("hands nothing to a computer whose Opensteer is too old for this Home's data", async () => {
  const knowing = (migration: string, token?: string) =>
    ask("host", token, { [copyMigrationHeader]: migration });
  // As new as this one, or newer: it brings the database forward itself.
  for (const migration of ["0002_second", "0003_not_known_here"]) {
    const answer = await knowing(migration);
    expect(answer.headers.get(copyAnswerHeader)).toBe("part");
    await answer.arrayBuffer();
  }
  // Only from whom the copy is for.
  expect((await knowing("0001_first", `otd_${"X".repeat(43)}`)).status).toBe(404);
  expect(copies.tooOld("dtr_1")).toBe(false);
  const answer = await knowing("0001_first");
  expect(answer.status).toBe(204);
  expect(answer.headers.get(copyAnswerHeader)).toBe("unchanged");
  expect(copies.tooOld("dtr_1")).toBe(true);
  // The next move is judged by what its own target says.
  expect(copies.tooOld("dtr_2")).toBe(false);
});

it("hands nothing more to a computer that can't have two of the names", async () => {
  const says = (paths: [string, string], token?: string) =>
    ask("agent-home", token, { [copySameNameHeader]: sameNameHeader({ paths }) });
  // Only from whom the copy is for.
  expect((await says(["a", "A"], `otd_${"X".repeat(43)}`)).status).toBe(404);
  expect(copies.sameName("dtr_1")).toBeNull();
  // It ends the move too, but nobody reads it.
  for (const paths of [
    ["Call 555", "now"],
    ["a\u202eb", "A\u202eb"],
  ] as [string, string][]) {
    expect((await says(paths)).status).toBe(204);
    expect(copies.sameName("dtr_1")).toMatchObject({ copy: "agent-home", paths: null });
  }
  const answer = await says(["notes/é.md", "notes/É.md"]);
  expect([answer.status, answer.headers.get(copyAnswerHeader)]).toEqual([204, "unchanged"]);
  expect(copies.sameName("dtr_1")).toMatchObject({
    copy: "agent-home",
    paths: ["notes/é.md", "notes/É.md"],
  });
  expect(copies.sameName("dtr_2")).toBeNull();
});

it("knows whether the Home it goes to takes up the Runs that are cut off here", async () => {
  const continues = { [copyContinuesRunsHeader]: "1" };
  // An older one says nothing, and a newer Runner beside it cannot speak for it.
  await (await ask("host")).arrayBuffer();
  await (await ask("agent-home", undefined, continues)).arrayBuffer();
  // Only from whom the copy is for.
  expect((await ask("host", `otd_${"X".repeat(43)}`, continues)).status).toBe(404);
  expect(copies.continuesRuns("dtr_1")).toBe(false);
  await (await ask("host", undefined, continues)).arrayBuffer();
  expect(copies.continuesRuns("dtr_1")).toBe(true);
  expect(copies.continuesRuns("dtr_2")).toBe(false);
});

it("keeps files that only go ahead off a phone's hotspot, never those of a move", async () => {
  const answered = async () => (await ask("agent-home")).headers.get(copyAnswerHeader);
  offer = { ...offer!, ahead: true };
  spare = true;
  expect(await answered()).toBe("unchanged");
  // It works, and only waits: nobody takes it for one that never asked, or for done.
  expect((await ask("host")).status).toBe(204);
  expect(copies.asked).toBe(true);
  expect(copies.caughtUp).toBe(false);
  spare = false;
  expect(await answered()).toBe("part");
  spare = true;
  const { ahead: _ahead, ...move } = offer;
  offer = move;
  expect(await answered()).toBe("part");
});

it("opens nothing any more for a move that ended while the network was looked at", async () => {
  const look = Promise.withResolvers<void>();
  looking = look.promise;
  offer = { ...offer!, ahead: true };
  const late = ask("host");
  await vi.waitFor(() => expect(looks).toBe(1));
  await copies.close();
  const next = { ...offer, transferId: "dtr_2", archiveId: offer.archiveId.replace(/1$/u, "2") };
  const { ahead: _ahead, ...move } = next;
  offer = move;
  const asking = () => ask("host", secrets("host").downloadToken, {}, address("host", "dtr_2"));
  const digest = (await asking()).headers.get("etag");
  look.resolve();
  expect((await late).status).toBe(503);
  // Neither its folder is made again, nor does the next move lose its place.
  expect(await readdir(dirname(transferFolder(join(root, "data"), "dtr_2")))).toEqual(["dtr_2"]);
  expect((await asking()).headers.get("etag")).toBe(digest);
});

it("serves nothing more of a move that ended, however late somebody asks", async () => {
  const late = offer!;
  await copies.close(late.transferId);
  offer = { ...late, transferId: "dtr_2", archiveId: late.archiveId.replace(/1$/u, "2") };
  const asking = () => ask("host", secrets("host").downloadToken, {}, address("host", "dtr_2"));
  const digest = (await asking()).headers.get("etag");
  // It was still offered when they asked.
  await expect(copies.next(late, "host", first)).rejects.toThrow("over");
  expect(await readdir(dirname(transferFolder(join(root, "data"), "dtr_2")))).toEqual(["dtr_2"]);
  expect((await asking()).headers.get("etag")).toBe(digest);
});

it("opens nothing for a move that ended while the one before it was still being closed", async () => {
  const reading = Promise.withResolvers<void>();
  const opened: string[] = [];
  const slow = new MoveCopies({
    open: async ({ transferId }) => {
      opened.push(transferId);
      return {
        progress: { caughtUp: false, completed: null, sentBytes: 0, totalBytes: null, looks: 0 },
        next: async () => ({ kind: "unchanged" }),
        close: () => reading.promise,
      };
    },
    reach: async () => true,
    agentHome: async () => root,
    migrations: [],
  });
  await slow.next(offer!, "host", first);
  const next = slow.next({ ...offer!, transferId: "dtr_2" }, "host", first);
  const closed = slow.close("dtr_2");
  reading.resolve();
  await expect(next).rejects.toThrow("over");
  await closed;
  expect(opened).toEqual(["dtr_1"]);
});

it("is closed only once every file it reads is, whoever else closes it", async () => {
  const reading = Promise.withResolvers<void>();
  const slow = new MoveCopies({
    open: async () => ({
      progress: { caughtUp: false, completed: null, sentBytes: 0, totalBytes: null, looks: 0 },
      next: async () => ({ kind: "unchanged" }),
      close: () => reading.promise,
    }),
    reach: async () => true,
    agentHome: async () => root,
    migrations: [],
  });
  await slow.next(offer!, "host", first);
  const closed: string[] = [];
  const both = ["one", "another"].map((who) => slow.close().then(() => void closed.push(who)));
  await new Promise((resolve) => setImmediate(resolve));
  expect(closed).toEqual([]);
  reading.resolve();
  await Promise.all(both);
});

it("knows whether every target ever asked, not only one", async () => {
  expect(copies.asked).toBe(false);
  expect((await ask("host")).status).toBe(200);
  expect(copies.asked).toBe(false);
  expect((await ask("agent-home")).status).toBe(200);
  expect(copies.asked).toBe(true);
});

it("answers whoever it was not offered to as if there were nothing", async () => {
  const nothing = { error: { code: "not_found", message: "Not found.", retryable: false } };
  const refused = async (answer: Promise<Response>) => {
    const { status, headers, json } = await answer.then(async (response) => ({
      status: response.status,
      headers: response.headers,
      json: (await response.json()) as unknown,
    }));
    expect({ status, json }).toEqual({ status: 404, json: nothing });
    expect(headers.get(copyAnswerHeader)).toBeNull();
  };
  await refused(ask("host", "otd_wrong"));
  await refused(fetch(`${address("host")}?part=0&chain=${first.chain}`));
  await refused(ask("host", undefined, {}, address("host", "dtr_2")));
  await refused(ask("keys"));
  await refused(
    fetch(`${address("host")}?part=-1&chain=x`, {
      headers: { authorization: `Bearer ${secrets("host").downloadToken}` },
    }),
  );
  // Neither the archive's own token nor the other copy's fetches this one.
  await refused(ask("host", offer!.downloadToken));
  await refused(ask("host", secrets("agent-home").downloadToken));
  const { downloadToken } = secrets("host");
  offer = null;
  await refused(ask("host", downloadToken));
  expect(copies.asked).toBe(false);
});

it("goes on inside a part only for the very file it began with", async () => {
  const whole = await ask("host");
  const etag = whole.headers.get("etag")!;
  const bytes = Buffer.from(await whole.arrayBuffer());
  const rest = await ask("host", undefined, {
    range: "bytes=10-",
    "if-range": etag,
  });
  expect(rest.status).toBe(206);
  expect(Buffer.from(await rest.arrayBuffer()).equals(bytes.subarray(10))).toBe(true);
  const other = await ask("host", undefined, {
    range: "bytes=10-",
    "if-range": `"${"0".repeat(64)}"`,
  });
  expect(other.status).toBe(200);
  expect(Buffer.from(await other.arrayBuffer()).equals(bytes)).toBe(true);
});

describe("a part that another computer sends through here", () => {
  /** A copy whose part is read elsewhere, as `read` says. */
  async function serving(read: (start: number, signal: AbortSignal) => Promise<Readable>) {
    const progress = {
      caughtUp: false,
      completed: null,
      looks: 0,
      sentBytes: 0,
      totalBytes: null,
    };
    const next = { kind: "part", digest: "d".repeat(64), sizeBytes: 100, final: false } as const;
    const source: CopySource = {
      progress,
      close: async () => {},
      next: async () => ({ ...next, read }),
    };
    const relayed = new MoveCopies({
      open: async () => source,
      reach: async () => true,
      agentHome: async () => "/home/me/Opensteer",
      migrations: [],
    });
    const server = Fastify();
    registerMoveCopies(server, relayed, async () => offer);
    await server.listen({ host: "127.0.0.1", port: 0 });
    const url = `${server.listeningOrigin}${transferCopyDownloadPath("dtr_1", "agent-home")}`;
    return {
      asks: (name: TransferCopyName) => relayed.asks(name),
      ask: (signal?: AbortSignal) =>
        fetch(`${url}?part=0&chain=${first.chain}`, {
          headers: { authorization: `Bearer ${secrets("agent-home").downloadToken}` },
          ...(signal ? { signal } : {}),
        }),
      close: async () => {
        server.server.closeAllConnections();
        await server.close();
      },
    };
  }

  it("ends over there too when whoever asked leaves, before the first byte or after it", async () => {
    for (const begun of [false, true]) {
      const seen = Promise.withResolvers<AbortSignal>();
      const stream = new PassThrough();
      const { ask, close } = await serving(async (_start, signal) => {
        seen.resolve(signal);
        if (!begun) await new Promise((resolve) => signal.addEventListener("abort", resolve));
        stream.write("some");
        return stream;
      });
      const leaving = new AbortController();
      const asked = ask(leaving.signal).then((response) => response.arrayBuffer());
      asked.catch(() => undefined);
      const signal = await seen.promise;
      if (begun) await vi.waitFor(() => expect(stream.readableFlowing).not.toBeNull());
      expect(signal.aborted).toBe(false);
      leaving.abort();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      await vi.waitFor(() => expect(stream.destroyed).toBe(true));
      await close();
    }
  });

  it("counts what its target takes of a part that isn't whole over there yet", async () => {
    const copy = (heldBytes: number, sentBytes: number) => ({
      caughtUp: false,
      completed: null,
      looks: 1,
      heldBytes,
      sentBytes,
      totalBytes: sentBytes,
    });
    const progress = { host: copy(10, 110), "agent-home": copy(5, 5) };
    const streams = [new PassThrough(), new PassThrough()];
    let digest = "d".repeat(64);
    const moving = new MoveCopies({
      open: async (_offer, name) => ({
        get progress() {
          return progress[name];
        },
        close: async () => {},
        next: async () => ({
          kind: "part",
          digest,
          // Sealed it is a little larger than its files.
          sizeBytes: 103,
          final: false,
          read: async () => streams.shift()!,
        }),
      }),
      reach: async () => true,
      agentHome: async () => "/home/me/Opensteer",
      migrations: [],
    });
    const next = await moving.next(offer!, "host", first);
    await moving.next(offer!, "agent-home", first);
    if (next === "making" || next.kind !== "part") throw new Error("There is no part");
    expect(moving.confirmed).toEqual({ held: 15, total: 115 });

    const [broken, going] = streams;
    const signal = new AbortController().signal;
    (await next.read(0, signal)).on("error", () => undefined).resume();
    broken!.write(Buffer.alloc(60));
    await vi.waitFor(() => expect(moving.confirmed!.held).toBe(75));
    broken!.destroy();
    // The line broke; the target goes on after what it had written down.
    (await next.read(50, signal)).resume();
    expect(moving.confirmed!.held).toBe(65);
    going!.end(Buffer.alloc(53));
    await vi.waitFor(() => expect(moving.confirmed!.held).toBe(115));
    // It says that the part is whole there: counted once.
    progress.host = copy(110, 110);
    expect(moving.confirmed).toEqual({ held: 115, total: 115 });

    // One part puts a file in another's place, as large as that; the next one brings 40 more.
    const again = await moving.next(offer!, "host", first);
    if (again === "making" || again.kind !== "part") throw new Error("There is no part");
    const same = new PassThrough();
    streams.splice(0, streams.length, same);
    const gone = once((await again.read(0, signal)).resume(), "end");
    same.end(Buffer.alloc(103));
    await gone;
    progress.host = copy(110, 150);
    digest = "e".repeat(64);
    await moving.next(offer!, "host", first);
    expect(moving.confirmed).toEqual({ held: 115, total: 155 });
    // And one that only takes files away.
    progress.host = copy(110, 30);
    expect(moving.confirmed!.held).toBe(115);
  });

  it("hears its target for as long as the bytes of one large part go out", async () => {
    const stream = new PassThrough();
    const { ask, asks, close } = await serving(async () => stream);
    stream.write("a".repeat(40));
    const response = await ask();
    const begun = asks("agent-home");
    stream.write("b".repeat(40));
    await vi.waitFor(() => expect(asks("agent-home")).toBeGreaterThan(begun));
    stream.end("c".repeat(20));
    expect(await response.text()).toBe("a".repeat(40) + "b".repeat(40) + "c".repeat(20));
    // It says nothing of the other copy.
    expect(asks("host")).toBe(0);
    await close();
  });

  it("answers that it cannot now when the part is gone, or its computer", async () => {
    const failures = [new CopyLostError(), new Error("The home computer is offline")];
    const { ask, close } = await serving(async () => {
      throw failures.shift()!;
    });
    // Only the first is a reason to give up what has arrived, so only it says so.
    for (const [status, says] of [
      [409, "start-over"],
      [503, null],
    ] as const) {
      const answer = await ask();
      expect(answer.status).toBe(status);
      expect(await answer.text()).toBe("");
      expect(answer.headers.get(copyAnswerHeader)).toBe(says);
    }
    await close();
  });
});
