import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, type BuildOptions } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asciiOutput, asciiSource } from "../scripts/ascii-output.js";
import { nodeApp } from "../scripts/tsup-node-app.js";

/** Everything a bundle can hold beyond ASCII, and what the program sees of it. */
const program = String.raw`
/*! © Zoë, a licence kept in the bundle */
export const strings = ["naïve – 😀", '\u2013 “quoted”', "back\\slash é"];
export const template = ${"`"}plain – ${"${strings[0]}"} 😀
second line é${"`"};
const read = (parts, ...values) => ({ cooked: [...parts], raw: [...parts.raw], values });
export const tagged = read${"`"}a\u2013${"${1}"}\u00e9${"`"};
const sentence = (parts, ...slots) => parts.flatMap((words, index) => [words, slots[index]]);
export const said = sentence${"`"}It’s “${"${1}"}” – done 😀${"`"};
export const raw = String.raw${"`"}\u2013 \d${"`"};
const patterns = {
  set: /[–—]/u, // a dash – or two
  range: /[😀-😎]+/u,
  sets: /[\p{L}--[é]]/v,
  escapedDash: /a\–b/,
  escapedBackslash: /a\\–b/,
  pair: /^😀$/,
  many: /–+/g,
  named: /(?<naïve>é)\k<naïve>/u,
  folded: /É/iu,
  marks: /[̀-ͯ]/gu,
};
const samples = ["–", "——", "😀", "😎😀", "é", "éé", "É", "e\u0301", "a–b", "a\\–b", "x", "\\u2013", "u2013"];
export const matches = Object.fromEntries(
  Object.entries(patterns).map(([name, pattern]) => [
    name,
    samples.map((sample) => {
      pattern.lastIndex = 0;
      const found = pattern.exec(sample);
      return found && { at: found.index, groups: { ...found.groups }, text: found[0] };
    }),
  ]),
);
export const divided = 6 /* half – of */ / 2 / 3;
export const ключ = { "日本": 1, ñ: 2 };
export class Größe { static größe() { return Größe.name; } }
export const measured = Größe.größe();
export const embedded = (() => "–😀").toString();
`;

describe("ASCII bundles", () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "opensteer-ascii-"));
  });
  afterAll(async () => rm(directory, { force: true, recursive: true }));

  async function bundle(name: string, source: string, options: BuildOptions = {}) {
    const entry = path.join(directory, `${name}.js`);
    const outfile = path.join(directory, `${name}.mjs`);
    await writeFile(entry, source);
    const { outputFiles = [] } = await build({
      bundle: true,
      charset: "utf8",
      entryPoints: [entry],
      format: "esm",
      logLevel: "silent",
      outfile,
      target: "node24",
      write: false,
      ...options,
    });
    const file = outputFiles.find(({ path: written }) => written === outfile)!;
    await writeFile(outfile, file.contents);
    return {
      exports: (await import(pathToFileURL(outfile).href)) as Record<string, unknown>,
      text: file.text,
    };
  }

  it("behave as the same program written in UTF-8", async () => {
    const plain = await bundle("plain", program);
    const ascii = await bundle("ascii", program, { plugins: [asciiOutput] });
    expect(plain.text).toMatch(/\P{ASCII}/u);
    expect(ascii.text).not.toMatch(/\P{ASCII}/u);
    const { embedded, ...same } = ascii.exports;
    const { embedded: written, ...expected } = plain.exports;
    expect(Object.keys(same)).toContain("ключ");
    expect(same.measured).toMatch(/Größe$/u);
    expect({ ...same, Größe: null }).toEqual({ ...expected, Größe: null });
    // The samples tell the patterns apart, so equal results mean equal patterns.
    const matches = Object.values(expected.matches as Record<string, unknown[]>);
    expect(new Set(matches.map((found) => JSON.stringify(found))).size).toBe(matches.length);
    // A function read as text is written differently and says the same.
    expect(embedded).not.toBe(written);
    const run = (source: unknown) => (0, eval)(`(${String(source)})()`) as string;
    expect(run(embedded)).toBe(run(written));
    // The licence comment is still there to be read.
    expect(ascii.text).toContain("\\u00a9 Zo\\u00eb, a licence kept in the bundle");
  });

  it("stop at a template whose tag may read it as written", async () => {
    const stopped = (source: string) =>
      expect(bundle("tagged", source, { plugins: [asciiOutput] })).rejects;
    await stopped("export const text = String.raw`a – b`;").toThrow(
      /a template of String\.raw holds "–"\. Write \\u2013 in its source instead\./u,
    );
    await stopped("export const text = globalThis.tag`${1} – b`;").toThrow(/of globalThis\.tag/u);
  });

  it("read a template whole although one of its lines looks like a module's path", async () => {
    const text = [
      "// src/first.js",
      "var sentence = (parts) => parts.join();",
      "var said = sentence`one –",
      "// src/second.js",
      "two –`;",
      "// src/third.js",
      "var third = /–/; // –",
      "export { said, third };",
    ].join("\n");
    const escaped = await asciiSource(text);
    expect(escaped).toBe(text.replaceAll("–", "\\u2013"));
    await expect(asciiSource(text.replaceAll("sentence", "written"))).rejects.toThrow(
      /a template of written holds/u,
    );
  });

  it("are what every Node app builds", () => {
    expect(nodeApp({ entry: ["src/main.ts"] }).esbuildPlugins).toContain(asciiOutput);
  });
});
