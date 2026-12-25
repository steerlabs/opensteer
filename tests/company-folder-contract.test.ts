import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SystemFolder } from "@opensteer/shared/systemFolder";
import { expect, it } from "vitest";
import { parseCompanyFolder } from "../packages/core/src/index.js";
import shared from "../packages/core/src/fixtures/company-home-contract.json" with { type: "json" };
import { systemFolderAt } from "../packages/shared/src/systemFolder.test-support.js";

/** The shared cases of the System folder, as IT installs them: on a disk, through the one reader. */
const cases = (
  shared.cases as unknown as readonly {
    readonly name: string;
    readonly home: string;
    readonly source?: string;
    readonly files: Readonly<Record<string, string>>;
    readonly means?: { readonly lock?: string; readonly given?: Readonly<Record<string, string>> };
  }[]
).filter(({ source }) => source === "folder");

it.skipIf(process.platform === "win32").each(cases.map((entry) => [entry.name, entry] as const))(
  "%s",
  async (_name, entry) => {
    const product = await mkdtemp(join(tmpdir(), "company-folder-"));
    try {
      const directory = join(product, "system");
      for (const [path, text] of Object.entries(entry.files)) {
        await mkdir(dirname(join(directory, path)), { recursive: true, mode: 0o755 });
        await writeFile(join(directory, path), text, { mode: 0o644 });
      }
      const content = await new SystemFolder(systemFolderAt(directory)).read();
      if (content.kind !== "files") throw new Error(`Not read: ${JSON.stringify(content)}`);
      const parsed = parseCompanyFolder(content);
      expect(parsed.ok).toBe(entry.home === "accept");
      if (entry.means?.lock) expect(parsed).toEqual({ ok: true, lock: entry.means.lock });
      if (entry.means?.given && "secrets" in parsed)
        expect(Object.fromEntries(parsed.secrets)).toEqual(entry.means.given);
    } finally {
      await rm(product, { recursive: true, force: true });
    }
  },
);
