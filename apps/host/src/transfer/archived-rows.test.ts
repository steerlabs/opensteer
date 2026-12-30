import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { DumpScript, notOurs, tablesIn } from "./archived-rows.js";

async function read(text: string, size: number) {
  const bytes = Buffer.from(text);
  const pieces: Buffer[] = [];
  for (let at = 0; at < bytes.byteLength; at += size) pieces.push(bytes.subarray(at, at + size));
  const script = new DumpScript(Readable.from(pieces));
  const lines: (string | { rows: string })[] = [];
  for (let line = await script.line(); line !== null; line = await script.line()) {
    lines.push(line);
    if (!line.startsWith("COPY")) continue;
    const rows: Buffer[] = [];
    for await (const piece of script.rows()) rows.push(piece);
    lines.push({ rows: Buffer.concat(rows).toString() });
  }
  return lines;
}

it("ends a table's rows only at a line of their end, however the bytes come", async () => {
  const rows = "1\ta\\\\.\n\\\\.\tb\n2\t\\N\nx\\.\n";
  const text = `--\nCOPY a;\n${rows}\\.\n\nCOPY empty;\n\\.\n\nSELECT 1;\n`;
  for (let size = 1; size <= Buffer.byteLength(text); size += 1)
    expect(await read(text, size), `${size} at a time`).toEqual([
      "--",
      "COPY a;",
      { rows },
      "",
      "COPY empty;",
      { rows: "" },
      "",
      "SELECT 1;",
    ]);
});

it("refuses rows that were cut off", async () => {
  await expect(read("COPY a;\n1\tb\n", 3)).rejects.toThrow("cut off");
  await expect(read("COPY a;\n1\tb\n\\.", 4)).rejects.toThrow("cut off");
});

it("reads no more than so much beside the rows", async () => {
  const line = Buffer.from(`-- ${"x".repeat(512 * 1024)}\n`);
  const script = new DumpScript(Readable.from(Array.from({ length: 140 }, () => line)));
  const all = async () => {
    while ((await script.line()) !== null);
  };
  await expect(all()).rejects.toThrow("too much beside its rows");
});

it("reads the tables of a dump, and no line of an expression as a column", () => {
  const tables = tablesIn(`SET search_path = '';

CREATE TABLE public.runs (
    id text NOT NULL,
    "position" bigint NOT NULL,
    subject text GENERATED ALWAYS AS (
CASE
    WHEN (kind = 'person'::text) THEN id
    ELSE NULL::text
END) STORED,
    CONSTRAINT runs_check CHECK ((id <> ''::text))
);

CREATE TABLE plugin_engine."private_pluginEngine_settings" (
    key character varying(255) NOT NULL,
    value text NOT NULL
);

CREATE VIEW public.seen AS
 SELECT id
   FROM public.runs;
`);
  expect([...tables]).toEqual([
    ["public runs", ["id", "position", "subject"]],
    ["plugin_engine private_pluginEngine_settings", ["key", "value"]],
  ]);
  const theirs = { tables, counters: new Set(["public runs_position_seq", "public turns"]) };
  const ours = {
    tables: new Map([["public runs", ["subject", "id"]]]),
    counters: new Set(["public runs_position_seq", "public only_ours"]),
  };
  expect(notOurs(theirs, ours)).toEqual([
    "public.runs.position",
    "plugin_engine.private_pluginEngine_settings",
    "public.turns",
  ]);
});
