import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PagesPart } from "../plugins/parts/pages-part.js";
import { UiBuildService } from "./ui-build-service.js";

vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  return { ...real, readFile: vi.fn(real.readFile), stat: vi.fn(real.stat) };
});

/*
 * A build's row names each file by the checksum of its bytes. Any other string is ignored.
 */

const checksum = "ab".repeat(32);
const others = [
  "../beside",
  `../ui-builds/${checksum}`,
  "sub/file",
  "",
  ".",
  checksum.toUpperCase(),
  `${checksum}\n`,
  checksum.slice(1),
];
const buildId = "uib_11111111-1111-4111-8111-111111111111";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true });
});

async function folder() {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-ui-files-"));
  directories.push(directory);
  return directory;
}

/** The service over a database that answers with these rows. */
async function service(rows: readonly unknown[] = []) {
  const query: Record<string, unknown> = { execute: async () => rows };
  for (const step of ["select", "where", "orderBy"]) query[step] = () => query;
  const dataDirectory = await folder();
  const ui = new UiBuildService({
    database: { selectFrom: () => query } as never,
    dataDirectory,
    files: {} as never,
    pages: {} as never,
    ownerTools: {} as never,
    release: {
      hostApiVersion: 78,
      minimumHostApiVersion: 1,
      interfaceEpoch: 1,
      sourceRevision: null,
    },
  });
  return { ui, dataDirectory };
}
const row = (sha256: string, id = buildId) => ({
  buildId: id,
  activations: 1,
  epoch: 1,
  hostApiVersion: 78,
  platform: "web",
  layout: null,
  active: true,
  files: [{ path: "index.html", sha256, sizeBytes: 1, contentType: "text/html" }],
});

it("keeps a file only under a checksum", async () => {
  const { dataDirectory, ui } = await service();
  expect(ui.blobPath(checksum)).toBe(join(dataDirectory, "ui-builds", checksum));
  for (const other of others)
    expect(() => ui.blobPath(other), JSON.stringify(other)).toThrow("That item is unavailable.");
});

it("serves only builds whose row names itself and its files as this Home does", async () => {
  const good = row(checksum);
  for (const bad of [
    ...others.map((other) => row(other)),
    row(checksum, "not-a-build-id"),
    { ...good, files: null },
  ]) {
    const { ui } = await service([bad]);
    expect(await ui.web(), JSON.stringify(bad)).toEqual({ active: null, kept: [] });
  }
  // One such row keeps no other from being served.
  const { ui } = await service([row("../beside"), good]);
  const web = await ui.web();
  expect(web.active?.key).toBe(`${buildId}.1`);
  expect(web.kept).toHaveLength(1);
});

it("opens nothing for a plugin's page that is not named by a checksum", async () => {
  const dataDirectory = await folder();
  const beside = join(dataDirectory, "beside");
  await writeFile(beside, "x");
  const pages = new PagesPart({ dataDirectory, files: {} as never });
  const request = { method: "GET", path: "/", headers: {}, theme: "light" } as never;
  const contentType = "text/html; charset=utf-8";
  for (const stored of [
    { sha256: "../beside", sizeBytes: 1 },
    {
      bundle: { "index.html": { sha256: "../../beside", sizeBytes: 1, contentType } },
      sizeBytes: 1,
    },
  ]) {
    vi.mocked(stat).mockClear();
    vi.mocked(readFile).mockClear();
    await expect(pages.response(request, stored)).rejects.toThrow("App content is unavailable");
    await expect(pages.entries(stored)).rejects.toThrow("App content is unavailable");
    expect(stat).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  }
});
