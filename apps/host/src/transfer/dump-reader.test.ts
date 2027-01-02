import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DumpDoor, DumpReaderSlowError, dumpText, serveDump, wholeMsFor } from "./dump-reader.js";

/* A program stands in for `pg_restore`; what it is asked and says is all these tests are about. */
describe.skipIf(process.platform === "win32")("a dump that somebody else reads", () => {
  let root: string;
  let bin: string;
  let folder: string;
  let door: DumpDoor;
  const ended = new Set<AbortController>();
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "dump-reader-")));
    [bin, folder] = [join(root, "bin"), join(root, "reading")];
    await mkdir(bin);
    await mkdir(folder);
    await writeFile(join(folder, "database.dump"), "x".repeat(100_000));
    door = await DumpDoor.open(folder);
  });
  afterEach(async () => {
    for (const reader of ended) reader.abort();
    ended.clear();
    await door.close();
    await rm(root, { recursive: true, force: true });
  });
  const program = (text: string) =>
    writeFile(join(bin, "pg_restore"), `#!/bin/sh\n${text}\n`, { mode: 0o700 });
  const reader = () => {
    const end = new AbortController();
    ended.add(end);
    return { end, reading: serveDump(bin, folder, end.signal, 50) };
  };

  it("answers one question after another with all that the program says", async () => {
    await program(`for a; do case "$a" in --use-list=*) list="\${a#--use-list=}";; esac; done
      echo "$*" | sed 's/--use-list=[^ ]*/LIST/'
      [ -z "$list" ] || cat "$list"
      head -c 5000000 /dev/zero | tr '\\0' x`);
    reader();
    const list = await dumpText(door.read, "list", []);
    expect(list).toBe(
      `--list --format=custom -- ${folder}/database.dump\n${"x".repeat(5_000_000)}`,
    );
    const rows = await dumpText(door.read, "rows", ["12; 0 1 TABLE DATA public é opensteer"]);
    expect(rows.slice(0, folder.length + 200)).toContain(
      `--data-only --no-owner --no-privileges LIST --file=- --format=custom -- ${folder}/database.dump\n12; 0 1 TABLE DATA public é opensteer\n`,
    );
  });

  it("says why the program failed, and that it did not end", async () => {
    await program("echo half; echo 'no dump of ours' >&2; exit 3");
    const { end, reading } = reader();
    await expect(dumpText(door.read, "list", [])).rejects.toThrow("no dump of ours");
    await program(`echo half; touch "${root}/begun"; exec sleep 60`);
    const cut = dumpText(door.read, "list", []);
    cut.catch(() => undefined);
    await vi.waitFor(() => access(join(root, "begun")));
    end.abort();
    await expect(cut).rejects.toThrow();
    await reading;
  });

  it("ends the program when nobody wants the rest, and answers the next question", async () => {
    await program(`if [ -e "${root}/second" ]; then echo again; exit; fi
      echo $$ > "${root}/pid"; exec yes`);
    reader();
    const enough = new Writable({
      write: (_chunk, _encoding, done) => done(new Error("That is enough")),
    });
    await expect(door.read("list", [], enough)).rejects.toThrow("That is enough");
    await writeFile(join(root, "second"), "");
    expect(await dumpText(door.read, "list", [])).toBe("again\n");
  });

  it("waits no longer than so for one that says nothing, or never comes to an end", async () => {
    await door.close();
    door = await DumpDoor.open(folder, { silenceMs: 200 });
    await program("echo half; exec sleep 60");
    reader();
    await expect(dumpText(door.read, "list", [])).rejects.toThrow(DumpReaderSlowError);
    await door.close();
    door = await DumpDoor.open(folder, { wholeMs: 300 });
    await program("exec yes");
    const forever = new Writable({ write: (_chunk, _encoding, done) => done() });
    await expect(door.read("list", [], forever)).rejects.toThrow(DumpReaderSlowError);
    // All questions have that time together: there is none left.
    await expect(dumpText(door.read, "list", [])).rejects.toThrow(DumpReaderSlowError);
  });

  it("takes a sign that it goes on for one, and gives it to nobody as an answer", async () => {
    await door.close();
    door = await DumpDoor.open(folder, { silenceMs: 200 });
    const other = connect(join(folder, "door"));
    other.once("data", () => {
      let signs = 0;
      const signing = setInterval(() => {
        if ((signs += 1) <= 10) return void other.write(Buffer.from([255, 255, 255, 255]));
        clearInterval(signing);
        const text = Buffer.from("found");
        other.end(
          Buffer.concat([
            Buffer.from([0, 0, 0, text.byteLength]),
            text,
            Buffer.alloc(4),
            Buffer.from('{"failed":null}'),
          ]),
        );
      }, 50);
    });
    expect(await dumpText(door.read, "list", [])).toBe("found");
  });

  // Only Linux says what a process has read, and only there somebody else reads.
  it.runIf(process.platform === "linux")(
    "waits for one that still reads, though it has nothing to say for long",
    async () => {
      await door.close();
      door = await DumpDoor.open(folder, { silenceMs: 400 });
      await program(`exec "${process.execPath}" -e '
        const fs = require("node:fs");
        const file = fs.openSync("${folder}/database.dump", "r");
        let left = 30;
        const reading = setInterval(() => {
          fs.readSync(file, Buffer.alloc(1000), 0, 1000, null);
          if (--left > 0) return;
          clearInterval(reading);
          console.log("found");
        }, 50)'`);
      reader();
      expect(await dumpText(door.read, "list", [])).toBe("found\n");
    },
  );

  it("gives a large dump more time than a small one", () => {
    expect(wholeMsFor(0)).toBe(30 * 60_000);
    // 20 GB at the pace of a slow disk and a small server.
    expect(wholeMsFor(20e9)).toBeGreaterThan(3 * 60 * 60_000);
  });

  it("doesn't take it for silence that nobody listens for a while", async () => {
    await door.close();
    door = await DumpDoor.open(folder, { silenceMs: 200 });
    await program("head -c 3000000 /dev/zero");
    reader();
    let bytes = 0;
    const slow = new Writable({
      write(chunk: Buffer, _encoding, done) {
        if (bytes === 0) setTimeout(done, 600);
        else done();
        bytes += chunk.byteLength;
      },
    });
    await door.read("list", [], slow);
    expect(bytes).toBe(3_000_000);
  });

  it("keeps only a few at its door", async () => {
    const came = Array.from({ length: 12 }, () => connect(join(folder, "door")));
    let sentAway = 0;
    for (const socket of came) {
      socket.on("error", () => undefined);
      socket.on("close", () => (sentAway += 1));
      socket.resume();
    }
    await vi.waitFor(() => expect(sentAway).toBe(10));
    for (const socket of came) socket.destroy();
  });
});
